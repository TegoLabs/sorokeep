import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../../src/mcp/server.js";
import { getDatabaseForTesting } from "../../src/db/database.js";
import { insertContract, markEntryMissing, upsertEntry } from "../../src/db/repositories.js";
import type { SorokeepConfig } from "../../src/utils/config.js";

const ID = "CBEOJUP5FU6KKOEZ7RMTSKZ7YLBS5D6LVATIGCESOGXSZEQ2UWQFKZW6";

async function connect(config: Partial<SorokeepConfig>) {
    const db = getDatabaseForTesting();
    insertContract(db, { id: ID, network: "testnet" });
    const server = createMcpServer(() => db, config as SorokeepConfig);
    const client = new Client({ name: "test", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    return { client, db, clientTransport: b };
}

const textOf = (result: unknown) => JSON.stringify(result);

// Uses the real server: testing the wrapper alone hid that tools registered
// with registerTool() never went through it.
describe("checks on every MCP tool", () => {
    it("rate-limits every tool", async () => {
        const { client } = await connect({ requestsPerMinute: 1 } as Partial<SorokeepConfig>);
        const { tools } = await client.listTools();
        expect(tools.length).toBeGreaterThanOrEqual(3);

        for (const { name } of tools) {
            const call = () => client.callTool({ name, arguments: { contractId: ID, contract_id: ID } });
            expect(textOf(await call()), name).not.toContain("Rate limit exceeded");
            expect(textOf(await call()), name).toContain("Rate limit exceeded");
        }
    });

    it("does not report a contract with a missing entry as healthy", async () => {
        const { client, db } = await connect({});
        upsertEntry(db, { contract_id: ID, entry_key_xdr: "k", entry_type: "instance" });
        markEntryMissing(db, 1, 5);
        expect(textOf(await client.callTool({ name: "list_watched_contracts", arguments: {} }))).toContain("missing");
    });
});
