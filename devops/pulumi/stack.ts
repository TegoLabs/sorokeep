import * as pulumi from "@pulumi/pulumi";
import { SorokeepDaemon } from "./index";

// Set these with `pulumi config set <name> <value>`. Only amiId is required.
const config = new pulumi.Config();

const daemon = new SorokeepDaemon("sorokeep", {
    amiId: config.require("amiId"),
    instanceType: config.get("instanceType"),
    network: config.get("network"),
    rpcUrl: config.get("rpcUrl"),
    pollInterval: config.getNumber("pollInterval"),
    awsSecretsManagerArn: config.get("awsSecretsManagerArn"),
    sorokeepRef: config.get("sorokeepRef"),
    availabilityZone: config.get("availabilityZone"),
    sshCidrBlocks: config.getObject<string[]>("sshCidrBlocks"),
});

export const instanceId = daemon.instanceId;
export const publicIp = daemon.publicIp;
export const dataVolumeId = daemon.dataVolumeId;
