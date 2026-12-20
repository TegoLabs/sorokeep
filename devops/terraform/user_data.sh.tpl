#!/bin/bash
set -euo pipefail

apt-get update -y
apt-get install -y docker.io git

# The database lives on its own disk, so replacing this server keeps it. On
# servers with NVMe storage the disk's name contains its volume ID.
VOLUME_ID="${data_volume_id}"
DISK=""
for attempt in $(seq 1 60); do
  for candidate in "/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_$(echo "$VOLUME_ID" | tr -d -)" /dev/xvdf /dev/sdf; do
    if [ -b "$candidate" ]; then DISK="$candidate"; break 2; fi
  done
  sleep 5
done
[ -n "$DISK" ] || { echo "The data disk was never attached"; exit 1; }
# Format it only when it is new.
[ -n "$(blkid -o value -s TYPE "$DISK")" ] || mkfs.ext4 -q "$DISK"
mkdir -p /var/lib/sorokeep
echo "UUID=$(blkid -o value -s UUID "$DISK") /var/lib/sorokeep ext4 defaults,nofail,x-systemd.before=docker.service 0 2" >> /etc/fstab
mount /var/lib/sorokeep
# Exists on that disk only: if it is ever not mounted, the daemon fails to
# start instead of starting empty and watching nothing.
mkdir -p /var/lib/sorokeep/data
docker volume create --driver local --opt type=none --opt o=bind --opt device=/var/lib/sorokeep/data sorokeep-data

# Build only the pinned commit of the official repository. This host receives
# the Stellar signing key, so whatever is built here must be reviewed code.
git clone https://github.com/TegoLabs/sorokeep.git /opt/sorokeep
cd /opt/sorokeep
git checkout --detach "${sorokeep_ref}"
docker build -t sorokeep-daemon .

# Root-only, and outside the source tree and Docker build context.
install -d -m 700 /etc/sorokeep
install -m 600 /dev/null /etc/sorokeep/env

SECRET_ARN="${aws_secrets_manager_arn}"
if [ -n "$SECRET_ARN" ]; then
  # Field 4 of an ARN is its region.
  SECRET_REGION=$(echo "$SECRET_ARN" | cut -d: -f4)
  # The instance profile can take a few seconds to become usable.
  for attempt in 1 2 3 4 5 6; do
    # Ubuntu 24.04 has no awscli package. The host network reaches the role.
    SECRET_VALUE=$(docker run --rm --network host amazon/aws-cli:2.27.0 secretsmanager get-secret-value --region "$SECRET_REGION" --secret-id "$SECRET_ARN" --query SecretString --output text) && break
    [ "$attempt" -lt 6 ] || exit 1
    sleep 10
  done
  echo "${secret_key_env}=$SECRET_VALUE" > /etc/sorokeep/env
fi

set -- daemon --network "${network}" --interval "${poll_interval}"
RPC_URL="${rpc_url}"
if [ -n "$RPC_URL" ]; then
  set -- "$@" --rpc-url "$RPC_URL"
fi

docker run -d --name sorokeep --restart unless-stopped --env-file /etc/sorokeep/env -v sorokeep-data:/home/sorokeep/.sorokeep sorokeep-daemon "$@"
