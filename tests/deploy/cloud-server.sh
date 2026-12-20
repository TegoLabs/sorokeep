#!/usr/bin/env bash
# Runs the setup script that Terraform and Pulumi give a new server, on clean
# Ubuntu with the memory of the default server type. Then replaces that server
# and checks that the database, on its own disk, is still there. Needs Docker.
set -euo pipefail
cd "$(dirname "$0")/../.."

work=$(mktemp -d)
cleanup() {
    docker rm -fv deploy-server deploy-aws >/dev/null 2>&1 || true
    docker network rm deploy-test >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker network create deploy-test >/dev/null
docker run -d --name deploy-aws --network deploy-test motoserver/moto:5.1.4 >/dev/null
aws_ip=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' deploy-aws)
aws_env=(-e "AWS_ENDPOINT_URL=http://$aws_ip:5000" -e AWS_ACCESS_KEY_ID=x -e AWS_SECRET_ACCESS_KEY=x)
sleep 5
arn=$(docker run --rm --network deploy-test "${aws_env[@]}" amazon/aws-cli:2.27.0 secretsmanager create-secret \
    --region us-east-1 --name signing-key --secret-string not-a-real-key --query ARN --output text)

sed -e "s|\${sorokeep_ref}|$(git rev-parse HEAD)|; s|\${data_volume_id}|vol-0abc|; s|\${aws_secrets_manager_arn}|$arn|" \
    -e 's|${network}|testnet|; s|${poll_interval}|60000|; s|${rpc_url}||; s|${secret_key_env}|STELLAR_SECRET_KEY|' \
    devops/terraform/user_data.sh.tpl > "$work/setup.sh"

# What a real server has that a container lacks: the attached disk, a running
# Docker service, and credentials from the server's role.
cat > "$work/boot.sh" <<'BOOT'
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq && apt-get install -y -qq docker.io e2fsprogs git >/dev/null
[ -f /disk/data.img ] || truncate -s 2G /disk/data.img
mkdir -p /dev/disk/by-id
disk=$(losetup -f --show /disk/data.img)
ln -sf "$disk" /dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_vol0abc
dockerd >/var/log/dockerd.log 2>&1 &
until docker info >/dev/null 2>&1; do sleep 1; done
cat > /usr/local/bin/docker <<WRAP
#!/bin/bash
if [[ "\$*" == *amazon/aws-cli* ]]; then
    shift; exec /usr/bin/docker run -e AWS_ENDPOINT_URL=$AWS_ENDPOINT_URL -e AWS_ACCESS_KEY_ID=x -e AWS_SECRET_ACCESS_KEY=x "\$@"
fi
exec /usr/bin/docker "\$@"
WRAP
chmod +x /usr/local/bin/docker
# The commit under test may not be on GitHub's main repository.
git config --global url.file:///repo/.git.insteadOf https://github.com/TegoLabs/sorokeep.git
git config --global --add safe.directory '*'
bash /setup.sh
BOOT

server() {
    docker run -d --privileged --name deploy-server --network deploy-test --memory 1g --memory-swap 1g \
        "${aws_env[@]}" -v "$work:/disk" -v "$work/setup.sh:/setup.sh:ro" -v "$work/boot.sh:/boot.sh:ro" \
        -v "$PWD:/repo:ro" -v /var/lib/docker ubuntu:24.04 sleep infinity >/dev/null
    docker exec deploy-server bash /boot.sh > "$work/log" 2>&1 || { tail -60 "$work/log"; echo "FAILED: setup"; exit 1; }
    sleep 10
}
sorokeep() { docker exec deploy-server docker exec sorokeep node /app/dist/index.js "$@"; }

echo "== first server"
server
sorokeep watch CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC --network testnet --name native-xlm
[ "$(docker exec deploy-server docker exec sorokeep printenv STELLAR_SECRET_KEY)" = not-a-real-key ]
echo "ok: installed within 1 GB of memory, with the signing key"
disk=$(docker exec deploy-server losetup -j /disk/data.img -O NAME -n)
docker exec deploy-server bash -c "docker stop sorokeep >/dev/null && umount /var/lib/sorokeep"

# The daemon must not start on an empty directory when its disk is missing.
if docker exec deploy-server docker start sorokeep 2>/dev/null; then echo "FAILED: started without its disk"; exit 1; fi
echo "ok: refuses to start without its disk"
docker exec deploy-server losetup -d "$disk"
docker rm -fv deploy-server >/dev/null

echo "== replacement server"
server
sorokeep contracts | grep native-xlm
echo "ok: the database survived"
docker exec deploy-server bash -c "docker stop sorokeep >/dev/null && umount /var/lib/sorokeep && losetup -d $disk" || true
