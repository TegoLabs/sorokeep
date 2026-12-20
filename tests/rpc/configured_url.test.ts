import { afterEach, describe, expect, it, vi } from "vitest";
import { StellarRpcClient } from "../../src/rpc/client.js";
import { loadConfig } from "../../src/utils/config.js";

vi.mock("../../src/utils/config.js", () => ({ loadConfig: vi.fn() }));

const urls = (network: string, customUrl?: string) =>
    new StellarRpcClient(network, customUrl)["endpoints"].map((endpoint) => endpoint.url);

describe("rpcUrl in the config file", () => {
    afterEach(() => { vi.resetAllMocks(); });

    it("is used for its own network, unless a URL is given", () => {
        vi.mocked(loadConfig).mockReturnValue({ network: "mainnet", rpcUrl: "https://a.example, https://b.example", pollingIntervalSeconds: 300 });
        expect(urls("mainnet")).toEqual(["https://a.example", "https://b.example"]);
        expect(urls("mainnet", "https://c.example")).toEqual(["https://c.example"]);
    });

    it("is never used for another network", () => {
        vi.mocked(loadConfig).mockReturnValue({ network: "mainnet", rpcUrl: "https://a.example", pollingIntervalSeconds: 300 });
        expect(urls("testnet")).toEqual(["https://soroban-testnet.stellar.org"]);
    });
});
