import { describe, it, expect, beforeAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";

const ROOT = path.resolve(import.meta.dirname, "../..");
const COMPOSE_FILE = path.join(ROOT, "docker-compose.yaml");
const OBSERVABILITY_COMPOSE_FILE = path.join(ROOT, "docker-compose.observability.yml");
const PROMETHEUS_CONFIG_FILE = path.join(ROOT, "devops/prometheus/prometheus.yml");
const GRAFANA_DASHBOARD_PROVIDER_FILE = path.join(
    ROOT,
    "devops/grafana/provisioning/dashboards/dashboard.yml",
);
const GRAFANA_DASHBOARD_FILE = path.join(ROOT, "devops/grafana/provisioning/dashboards/sorokeep-overview.json");

type ComposeScalar = string | number | boolean;
type ComposeList = ComposeScalar[];
type ComposeEnvironment = Record<string, ComposeScalar> | string[];

interface ComposeService {
    image?: string;
    command?: string | ComposeList;
    ports?: ComposeList;
    volumes?: ComposeList;
    healthcheck?: {
        test?: string | ComposeList;
    };
    build?: string | {
        context?: string;
        dockerfile?: string;
    };
    depends_on?: string[] | Record<string, {
        condition?: string;
    }>;
    environment?: ComposeEnvironment;
    env_file?: unknown;
    profiles?: string[];
}

interface DockerComposeConfig {
    services: Record<string, ComposeService>;
    volumes?: Record<string, unknown>;
    networks?: Record<string, unknown>;
}

let composeConfig: DockerComposeConfig;
let observabilityComposeConfig: DockerComposeConfig;

beforeAll(() => {
    if (fs.existsSync(COMPOSE_FILE)) {
        const raw = fs.readFileSync(COMPOSE_FILE, "utf8");
        composeConfig = YAML.parse(raw) as DockerComposeConfig;
    }
    if (fs.existsSync(OBSERVABILITY_COMPOSE_FILE)) {
        observabilityComposeConfig = YAML.parse(fs.readFileSync(OBSERVABILITY_COMPOSE_FILE, "utf8")) as DockerComposeConfig;
    }
});

describe("docker-compose.yaml configuration", () => {
    it("exists at the root directory", () => {
        expect(fs.existsSync(COMPOSE_FILE)).toBe(true);
    });

    it("is valid YAML", () => {
        expect(composeConfig).toBeDefined();
        expect(typeof composeConfig).toBe("object");
        expect(composeConfig.services).toBeDefined();
    });

    it("does not start a private network unless asked to", () => {
        expect(Object.keys(composeConfig.services)).toEqual(["sorokeep"]);
    });

    describe("sorokeep service", () => {
        it("exists in services", () => {
            expect(composeConfig.services.sorokeep).toBeDefined();
        });

        it("builds from the local project context", () => {
            const build = composeConfig.services.sorokeep.build;
            expect(build).toBeDefined();
            if (typeof build === "object") {
                expect(build.context).toBe(".");
                expect(build.dockerfile).toBe("Dockerfile");
            } else {
                expect(build).toBe(".");
            }
        });

        it("watches testnet unless told otherwise", () => {
            expect(composeConfig.services.sorokeep.command).toContain("${SOROKEEP_NETWORK:-testnet}");
        });

        it("has no default RPC URL, which would be wrong for the other network", () => {
            expect(composeConfig.services.sorokeep.command).toContain("${SOROKEEP_RPC_URL:-}");
        });

        it("receives keys and alert tokens from .env, if there is one", () => {
            expect(composeConfig.services.sorokeep.env_file).toEqual([{ path: ".env", required: false }]);
        });

        it("serves metrics to the other containers only", () => {
            const command = composeConfig.services.sorokeep.command as string[];
            expect(command[command.indexOf("--metrics-host") + 1]).toBe("0.0.0.0");
            expect(command[command.indexOf("--metrics-port") + 1]).toBe("9464");
            expect(composeConfig.services.sorokeep.ports).toBeUndefined();
        });

        it("runs the daemon command with correct arguments", () => {
            const command = composeConfig.services.sorokeep.command;
            expect(command).toBeDefined();
            const cmdStr = Array.isArray(command) ? command.join(" ") : String(command);
            expect(cmdStr).toMatch(/daemon/);
            expect(cmdStr).toMatch(/--network/);
            expect(cmdStr).toMatch(/--rpc-url/);
            expect(cmdStr).toMatch(/--interval/);
        });

        it("declares a persistence volume mapping to /home/sorokeep/.sorokeep", () => {
            const volumes = composeConfig.services.sorokeep.volumes;
            expect(volumes).toBeDefined();
            expect(Array.isArray(volumes)).toBe(true);
            const volList = volumes.map(String);
            expect(volList.some((v: string) => v.includes("/home/sorokeep/.sorokeep"))).toBe(true);
        });
    });

    describe("volumes and networks", () => {
        it("declares a named volume for sorokeep", () => {
            expect(composeConfig.volumes).toBeDefined();
            const volumes = Object.keys(composeConfig.volumes);
            expect(volumes.some((v: string) => v.includes("sorokeep"))).toBe(true);
        });

        it("declares a shared network", () => {
            expect(composeConfig.networks).toBeDefined();
            const networks = Object.keys(composeConfig.networks);
            expect(networks.length).toBeGreaterThanOrEqual(1);
        });
    });
});

describe("observability compose overlay", () => {
    it("defines profiled Prometheus and Grafana services", () => {
        expect(fs.existsSync(OBSERVABILITY_COMPOSE_FILE)).toBe(true);
        expect(observabilityComposeConfig.services.prometheus.profiles).toContain("observability");
        expect(observabilityComposeConfig.services.grafana.profiles).toContain("observability");
    });

    it("wires Prometheus to Sorokeep's metrics endpoint", () => {
        expect(fs.existsSync(PROMETHEUS_CONFIG_FILE)).toBe(true);
        const prometheusConfig = YAML.parse(fs.readFileSync(PROMETHEUS_CONFIG_FILE, "utf8"));
        const targets = prometheusConfig.scrape_configs.flatMap((job: any) =>
            job.static_configs.flatMap((config: any) => config.targets),
        );
        expect(targets).toContain("sorokeep:9464");
    });

    it("provisions the Sorokeep Grafana dashboard", () => {
        expect(fs.existsSync(GRAFANA_DASHBOARD_PROVIDER_FILE)).toBe(true);
        expect(fs.existsSync(GRAFANA_DASHBOARD_FILE)).toBe(true);
        const dashboard = JSON.parse(fs.readFileSync(GRAFANA_DASHBOARD_FILE, "utf8"));
        expect(dashboard.title).toBe("Sorokeep Overview");
        expect(dashboard.panels.length).toBeGreaterThan(0);
    });
});
