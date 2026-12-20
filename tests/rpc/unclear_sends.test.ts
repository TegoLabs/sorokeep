import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Account, Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { StellarRpcClient } from "../../src/rpc/client.js";

// Real HTTP servers: what matters is whether a server may have accepted a
// transaction, which depends on how each kind of failure really looks.
const servers: Server[] = [];

type Reply = { status?: number; result?: unknown; error?: unknown } | "drop";

async function rpcServer(reply: (method: string) => Reply): Promise<{ url: string; calls: string[] }> {
    const calls: string[] = [];
    const server = createServer((req, res) => {
        let body = "";
        req.on("data", (chunk) => { body += chunk; });
        req.on("end", () => {
            const { method } = JSON.parse(body) as { method: string };
            calls.push(method);
            const answer = reply(method);
            if (answer === "drop") return void req.socket.destroy();
            const { status = 200, ...rest } = answer;
            res.writeHead(status, { "content-type": "application/json" });
            res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, ...rest }));
        });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls };
}

function signedTx(timeoutSeconds = 30) {
    const keypair = Keypair.random();
    const tx = new TransactionBuilder(new Account(keypair.publicKey(), "1"), { fee: "700", networkPassphrase: Networks.TESTNET })
        .addOperation(Operation.bumpSequence({ bumpTo: "5" }))
        .setTimeout(timeoutSeconds)
        .build();
    tx.sign(keypair);
    return tx;
}

afterEach(() => {
    for (const server of servers.splice(0)) {
        server.closeAllConnections();
        server.close();
    }
    vi.restoreAllMocks();
});

const accepted = { result: { status: "PENDING", hash: "ab", latestLedger: 1, latestLedgerCloseTime: "1" } };

describe("a server that may have accepted the transaction", () => {
    it.each<[string, Reply]>([
        ["drops the connection", "drop"],
        ["answers with a gateway error", { status: 504 }],
        ["reports an internal error", { error: { code: -32603, message: "internal error" } }],
    ])("%s: it is looked up, never sent elsewhere", async (_name, reply) => {
        const first = await rpcServer(() => reply);
        const second = await rpcServer(() => accepted);
        const client = new StellarRpcClient("testnet", [first.url, second.url]);
        const tx = signedTx();

        expect(await client["sendSigned"](tx)).toEqual({ status: "PENDING", hash: tx.hash().toString("hex") });
        expect(second.calls).toEqual([]);
    });
});

describe("a server that certainly refused the transaction", () => {
    it.each<[string, Reply]>([
        ["forbids it", { status: 403 }],
        ["limits the rate", { status: 429 }],
        ["finds the request invalid", { error: { code: -32602, message: "invalid params" } }],
    ])("%s: it is an error, not a possible charge", async (_name, reply) => {
        const only = await rpcServer(() => reply);
        const result = await new StellarRpcClient("testnet", only.url)["sendSigned"](signedTx());
        expect(result.status).toBe("ERROR");
    });

    it("limits the rate: the next server is used", async () => {
        const first = await rpcServer(() => ({ status: 429 }));
        const second = await rpcServer(() => accepted);
        const result = await new StellarRpcClient("testnet", [first.url, second.url])["sendSigned"](signedTx());
        expect(result.status).toBe("PENDING");
        expect(second.calls).toEqual(["sendTransaction"]);
    });
});

describe("waiting for a result", () => {
    const now = Math.floor(Date.now() / 1000);
    const notFound = (latestLedgerCloseTime: number) => ({ status: "NOT_FOUND", latestLedgerCloseTime }) as never;

    it("knows nothing was charged once the network has passed the time limit", async () => {
        const client = new StellarRpcClient("testnet", "http://unused");
        vi.spyOn(client["server"], "getTransaction").mockResolvedValue(notFound(now + 60));
        const result = await client["pollTransaction"]("ab", 5, 1, signedTx());
        expect(result).toMatchObject({ success: false, error: expect.stringContaining("nothing was charged") });
        expect(result.outcomeUnknown).toBeUndefined();
    });

    it("does not conclude that from a network view older than the time limit", async () => {
        const client = new StellarRpcClient("testnet", "http://unused");
        vi.spyOn(client["server"], "getTransaction").mockResolvedValue(notFound(now - 60));
        expect(await client["pollTransaction"]("ab", 3, 1, signedTx())).toMatchObject({ outcomeUnknown: true, estimatedFee: 700 });
    });
});
