#!/usr/bin/env bash
# Starts the docker compose setups as a user would and checks that they work.
# Needs Docker and Stellar testnet.
set -euo pipefail
cd "$(dirname "$0")/../.."

XLM_CONTRACT=CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC
compose=(docker compose -f docker-compose.yaml -f docker-compose.observability.yml --profile observability)
cleanup() { "${compose[@]}" logs --tail 40 || true; "${compose[@]}" down -v || true; }
trap cleanup EXIT

# retry <seconds> <what> <command...>
retry() {
    local deadline=$((SECONDS + $1)) what=$2; shift 2
    until "$@" >/dev/null 2>&1; do
        [ $SECONDS -lt $deadline ] || { echo "FAILED: $what"; return 1; }
        sleep 3
    done
    echo "ok: $what"
}
sorokeep() { "${compose[@]}" exec -T sorokeep node /app/dist/index.js "$@"; }
watched() { sorokeep contracts | grep -q native-xlm; }
scraped() { curl -sf 'http://localhost:9090/api/v1/query?query=sorokeep_contracts_tracked' | jq -e '.data.result[0].value[1] == "1"'; }
dashboard() { curl -sf -u admin:admin 'http://localhost:3000/api/search?query=Sorokeep' | jq -e 'length > 0'; }
ready() { "${compose[@]}" exec -T sorokeep node -e 'fetch("http://127.0.0.1:9464/readyz").then(r => process.exit(r.ok ? 0 : 1))'; }

echo "== testnet daemon, Prometheus and Grafana"
"${compose[@]}" up -d --build
retry 60 "the daemon reaches the database and testnet" ready
sorokeep watch "$XLM_CONTRACT" --network testnet --name native-xlm
retry 90 "Prometheus has the daemon's numbers" scraped
retry 90 "Grafana has the dashboard" dashboard
"${compose[@]}" up -d --force-recreate sorokeep
retry 60 "the contract is still watched in a new container" watched
"${compose[@]}" down -v

echo "== private network"
compose=(docker compose -f docker-compose.yaml -f docker-compose.devnet.yaml)
"${compose[@]}" up -d --build
retry 60 "the daemon reaches the private network" ready
