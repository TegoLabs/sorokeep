#!/bin/bash
set -euo pipefail

apt-get update -y
apt-get install -y docker.io git awscli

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
    SECRET_VALUE=$(aws secretsmanager get-secret-value --region "$SECRET_REGION" --secret-id "$SECRET_ARN" --query SecretString --output text) && break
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
