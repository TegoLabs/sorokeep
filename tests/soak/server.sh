#!/bin/bash
# Runs the long test as a service on a fresh Ubuntu 24.04 server, without a break.
# Needs root. Progress: journalctl -u soak    Result: /var/lib/soak/report.md
set -euo pipefail
HOURS="${HOURS:-168}"
REF="${REF:-main}"

export DEBIAN_FRONTEND=noninteractive HOME=/root
apt-get update -qq
apt-get install -y -qq git curl xz-utils build-essential python3 >/dev/null

# Node.js from nodejs.org, checked against its published checksum.
mkdir -p /opt/node && cd /tmp
base=https://nodejs.org/dist/latest-v22.x
line=$(curl -fsSL "$base/SHASUMS256.txt" | grep 'linux-x64.tar.xz$')
file=${line##* }
curl -fsSLO "$base/$file"
echo "$line" | sha256sum -c -
tar -xJf "$file" -C /opt/node --strip-components=1
export PATH="/opt/node/bin:$PATH"

rm -rf /opt/sorokeep && git init -q /opt/sorokeep && cd /opt/sorokeep
git fetch -q --depth 1 https://github.com/TegoLabs/sorokeep.git "$REF"
git checkout -q FETCH_HEAD
npm ci --no-audit --no-fund
npm run build
chmod -R go-w /opt/sorokeep

id soak >/dev/null 2>&1 || useradd --system --home-dir /var/lib/soak soak
install -d -o soak -g soak -m 750 /var/lib/soak
cat > /etc/systemd/system/soak.service <<UNIT
[Unit]
Description=Long run of sorokeep on testnet
After=network-online.target
Wants=network-online.target

[Service]
User=soak
WorkingDirectory=/opt/sorokeep
Environment=PATH=/opt/node/bin:/usr/bin:/bin
Environment=HOME=/var/lib/soak
ExecStart=/opt/sorokeep/node_modules/.bin/tsx tests/soak/run.ts --data /var/lib/soak --hours $HOURS
UNIT
systemctl daemon-reload
systemctl restart soak
sleep 90 # long enough to set up a contract on testnet
systemctl is-active --quiet soak || { journalctl -u soak -n 30 --no-pager; echo "The test did not start."; exit 1; }
echo "The test is running. It ends in $HOURS hours."
