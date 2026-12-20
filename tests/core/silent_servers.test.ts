import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { RpcUnreachableError, StellarRpcClient } from "../../src/rpc/client.js";
import { deliverSingleAlert } from "../../src/alerts/dispatcher.js";
import type { AlertEvent } from "../../src/alerts/types.js";

// Real servers that accept every request and never answer. Before there were
// timeouts, one of these stopped the daemon for good.
describe("servers that never answer", () => {
    let server: Server;
    let url: string;
    let requested: Promise<void>;

    beforeEach(async () => {
        let onRequest: () => void;
        requested = new Promise((resolve) => { onRequest = resolve; });
        server = createServer(() => onRequest());
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    });

    afterEach(() => {
        vi.useRealTimers();
        server.closeAllConnections();
        server.close();
    });

    it("gives up on a silent RPC endpoint, without repeating the wait", async () => {
        const outcome = new StellarRpcClient("testnet", url).getCurrentLedger().catch((error: unknown) => error);
        await requested;
        await vi.advanceTimersByTimeAsync(20_000);
        expect(await outcome).toBeInstanceOf(RpcUnreachableError);
    });

    it("gives up on a silent alert channel, so the next one is still tried", async () => {
        const silent = { webhook: { send: () => new Promise<void>(() => {}) } };
        const outcome = deliverSingleAlert("webhook", url, {} as AlertEvent, null, silent);
        await vi.advanceTimersByTimeAsync(30_000);
        expect(await outcome).toBe(false);
    });
});
