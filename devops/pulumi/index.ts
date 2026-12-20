import * as pulumi from "@pulumi/pulumi";
import * as aws from "@pulumi/aws";

export interface SorokeepDaemonArgs {
    amiId: pulumi.Input<string>;
    instanceType?: pulumi.Input<string>;
    network?: pulumi.Input<string>;
    rpcUrl?: pulumi.Input<string>;
    pollInterval?: pulumi.Input<number>;
    secretKeyEnv?: pulumi.Input<string>;
    awsSecretsManagerArn?: pulumi.Input<string>;
    /** Commit of TegoLabs/sorokeep to build. Use a full SHA: tags and branches can be moved. */
    sorokeepRef?: pulumi.Input<string>;
    /** Zone for the server and its data disk (default: zone "a" of the provider's region). */
    availabilityZone?: pulumi.Input<string>;
    /** Size of the disk that holds the database, in GiB. */
    dataVolumeSize?: pulumi.Input<number>;
    /** CIDR blocks allowed to reach SSH. Empty (the default) leaves port 22 closed. */
    sshCidrBlocks?: string[];
}

/** The first commit with protocol 30 support. Keep in step with `sorokeep_ref` in devops/terraform/variables.tf. */
const DEFAULT_SOROKEEP_REF = "8a0ed00852d9406f532335069e08ea676dd2a2e2";

export class SorokeepDaemon extends pulumi.ComponentResource {
    public readonly instanceId: pulumi.Output<string>;
    public readonly publicIp: pulumi.Output<string>;
    /** The disk that holds the database. */
    public readonly dataVolumeId: pulumi.Output<string>;

    constructor(name: string, args: SorokeepDaemonArgs, opts?: pulumi.ComponentResourceOptions) {
        super("pkg:index:SorokeepDaemon", name, {}, opts);

        const instanceType = args.instanceType || "t3.micro";
        const network = args.network || "testnet";
        const pollInterval = args.pollInterval || 300000;
        const secretKeyEnv = args.secretKeyEnv || "STELLAR_SECRET_KEY";
        const sshCidrBlocks = args.sshCidrBlocks ?? [];

        // Security Group
        const sg = new aws.ec2.SecurityGroup(`${name}-sg`, {
            description: "Security group for Sorokeep daemon",
            egress: [{ protocol: "-1", fromPort: 0, toPort: 0, cidrBlocks: ["0.0.0.0/0"] }],
            ingress: sshCidrBlocks.length > 0
                ? [{ protocol: "tcp", fromPort: 22, toPort: 22, cidrBlocks: sshCidrBlocks }]
                : [],
        }, { parent: this });

        const role = new aws.iam.Role(`${name}-role`, {
            assumeRolePolicy: JSON.stringify({
                Version: "2012-10-17",
                Statement: [{
                    Action: "sts:AssumeRole",
                    Effect: "Allow",
                    Principal: { Service: "ec2.amazonaws.com" },
                }],
            }),
        }, { parent: this });

        // Lets you open a shell with `aws ssm start-session`, without SSH.
        new aws.iam.RolePolicyAttachment(`${name}-ssm`, {
            role: role.name,
            policyArn: "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore",
        }, { parent: this });

        if (args.awsSecretsManagerArn) {
            new aws.iam.RolePolicy(`${name}-policy`, {
                role: role.id,
                policy: pulumi.all([args.awsSecretsManagerArn]).apply(([arn]) => JSON.stringify({
                    Version: "2012-10-17",
                    Statement: [{
                        Effect: "Allow",
                        Action: "secretsmanager:GetSecretValue",
                        Resource: arn,
                    }],
                })),
            }, { parent: this });
        }

        const profile = new aws.iam.InstanceProfile(`${name}-profile`, { role: role.name }, { parent: this });

        const availabilityZone = args.availabilityZone
            ?? aws.getRegionOutput({}, { parent: this }).name.apply((region) => `${region}a`);
        const dataVolume = new aws.ebs.Volume(`${name}-data`, {
            availabilityZone,
            size: args.dataVolumeSize ?? 2,
            type: "gp3",
            encrypted: true,
            tags: { Name: "sorokeep-data" },
        }, { parent: this });

        // User data script template matching Terraform module shape
        const userData = pulumi.all([
            network,
            args.rpcUrl || "",
            pollInterval,
            secretKeyEnv,
            args.awsSecretsManagerArn || "",
            args.sorokeepRef || DEFAULT_SOROKEEP_REF,
            dataVolume.id,
        ]).apply(([net, rpc, interval, secEnv, smArn, ref, volumeId]) => `#!/bin/bash
set -euo pipefail

apt-get update -y
apt-get install -y docker.io git

# The database lives on its own disk, so replacing this server keeps it. On
# servers with NVMe storage the disk's name contains its volume ID.
VOLUME_ID="${volumeId}"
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
git checkout --detach "${ref}"
docker build -t sorokeep-daemon .

# Root-only, and outside the source tree and Docker build context.
install -d -m 700 /etc/sorokeep
install -m 600 /dev/null /etc/sorokeep/env

SECRET_ARN="${smArn}"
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
  echo "${secEnv}=$SECRET_VALUE" > /etc/sorokeep/env
fi

set -- daemon --network "${net}" --interval "${interval}"
RPC_URL="${rpc}"
if [ -n "$RPC_URL" ]; then
  set -- "$@" --rpc-url "$RPC_URL"
fi

docker run -d --name sorokeep --restart unless-stopped --env-file /etc/sorokeep/env -v sorokeep-data:/home/sorokeep/.sorokeep sorokeep-daemon "$@"
`);

        const instance = new aws.ec2.Instance(`${name}-instance`, {
            ami: args.amiId,
            instanceType: instanceType,
            vpcSecurityGroupIds: [sg.id],
            iamInstanceProfile: profile.name,
            availabilityZone,
            userData: userData,
            // The script runs on first boot only, so a new version needs a new server.
            userDataReplaceOnChange: true,
            tags: { Name: "sorokeep-daemon-pulumi" },
            // Never two daemons at once: both would spend.
        }, { parent: this, deleteBeforeReplace: true });

        new aws.ec2.VolumeAttachment(`${name}-data-attachment`, {
            deviceName: "/dev/sdf",
            volumeId: dataVolume.id,
            instanceId: instance.id,
            stopInstanceBeforeDetaching: true,
        }, { parent: this, deleteBeforeReplace: true });

        this.instanceId = instance.id;
        this.publicIp = instance.publicIp;
        this.dataVolumeId = dataVolume.id;

        this.registerOutputs({
            instanceId: this.instanceId,
            publicIp: this.publicIp,
            dataVolumeId: this.dataVolumeId,
        });
    }
}
