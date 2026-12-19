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
    /** CIDR blocks allowed to reach SSH. Empty (the default) leaves port 22 closed. */
    sshCidrBlocks?: string[];
}

/** v1.1.0. Keep in step with `sorokeep_ref` in devops/terraform/variables.tf. */
const DEFAULT_SOROKEEP_REF = "cc8dfaaa758365a701370397d963301194c2e0ea";

export class SorokeepDaemon extends pulumi.ComponentResource {
    public readonly instanceId: pulumi.Output<string>;
    public readonly publicIp: pulumi.Output<string>;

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

        let instanceProfileName: pulumi.Output<string> | undefined = undefined;

        if (args.awsSecretsManagerArn) {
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

            const profile = new aws.iam.InstanceProfile(`${name}-profile`, { role: role.name }, { parent: this });
            instanceProfileName = profile.name;
        }

        // User data script template matching Terraform module shape
        const userData = pulumi.all([
            network,
            args.rpcUrl || "",
            pollInterval,
            secretKeyEnv,
            args.awsSecretsManagerArn || "",
            args.sorokeepRef || DEFAULT_SOROKEEP_REF,
        ]).apply(([net, rpc, interval, secEnv, smArn, ref]) => `#!/bin/bash
set -euo pipefail

apt-get update -y
apt-get install -y docker.io git awscli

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
    SECRET_VALUE=$(aws secretsmanager get-secret-value --region "$SECRET_REGION" --secret-id "$SECRET_ARN" --query SecretString --output text) && break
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
            iamInstanceProfile: instanceProfileName,
            userData: userData,
            tags: { Name: "sorokeep-daemon-pulumi" },
        }, { parent: this });

        this.instanceId = instance.id;
        this.publicIp = instance.publicIp;

        this.registerOutputs({
            instanceId: this.instanceId,
            publicIp: this.publicIp,
        });
    }
}
