import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import type Database from "better-sqlite3";
import { getDatabaseForTesting } from "../../src/db/database.js";
import { insertContract, upsertEntry } from "../../src/db/repositories.js";
import { registerCheckCommand } from "../../src/commands/check.js";

const { rpc, state } = vi.hoisted(() => ({
    rpc: { getContractInstanceEntry: vi.fn(), getWasmCodeEntry: vi.fn(), getEntryTTLs: vi.fn(), connectedTo: vi.fn() },
    state: {} as { db: unknown },
}));

vi.mock("../../src/rpc/client.js", () => ({
    StellarRpcClient: class {
        constructor(...args: unknown[]) { rpc.connectedTo(...args); }
        getContractInstanceEntry = rpc.getContractInstanceEntry;
        getWasmCodeEntry = rpc.getWasmCodeEntry;
        getEntryTTLs = rpc.getEntryTTLs;
    },
    handleRpcUnreachableError: () => false,
}));
vi.mock("../../src/db/database.js", async (importOriginal) => ({
    ...(await importOriginal<object>()),
    getDatabase: () => state.db,
}));

const ID = "CBEOJUP5FU6KKOEZ7RMTSKZ7YLBS5D6LVATIGCESOGXSZEQ2UWQFKZW6";
const entry = (entryKeyXdr: string, remainingTTL: number, wasmHash: string | null = null) =>
    ({ entryKeyXdr, remainingTTL, liveUntilLedgerSeq: 1000 + remainingTTL, latestLedger: 1000, wasmHash });

describe("check command", () => {
    let db: Database.Database;
    let output: string[];

    beforeEach(() => {
        vi.resetAllMocks();
        db = getDatabaseForTesting();
        state.db = db;
        output = [];
        for (const method of ["log", "error"] as const) {
            vi.spyOn(console, method).mockImplementation((line) => { output.push(String(line)); });
        }
        rpc.getContractInstanceEntry.mockResolvedValue(entry("i", 5000, "hash"));
        rpc.getWasmCodeEntry.mockResolvedValue(entry("w", 800));
    });

    afterEach(() => {
        process.exitCode = undefined;
    });

    const check = async (...args: string[]) => {
        process.exitCode = undefined;
        const program = new Command();
        registerCheckCommand(program);
        await program.parseAsync(["check", ID, ...args], { from: "user" });
        return process.exitCode ?? 0;
    };

    it("checks the network, without the contract having been watched first", async () => {
        expect(await check("--fail-under", "800")).toBe(0);
        expect(rpc.connectedTo).toHaveBeenCalledWith("testnet", undefined);
        expect(output.join("\n")).toMatch(/Instance.*PASS[\s\S]*WASM Code.*PASS/);
    });

    it("fails when any entry is below the limit", async () => {
        expect(await check("--fail-under", "801")).toBe(1);
        expect(output.join("\n")).toMatch(/WASM Code.*FAIL/);
    });

    it.each(["abc", "-5", "1.5", "500x"])("refuses --fail-under %s instead of passing", async (value) => {
        expect(await check(`--fail-under=${value}`)).toBe(1);
        expect(rpc.getContractInstanceEntry).not.toHaveBeenCalled();
    });

    it("fails when it cannot check", async () => {
        rpc.getContractInstanceEntry.mockRejectedValue(new Error("rpc down"));
        expect(await check("--fail-under", "1", "--json")).toBe(1);
        expect(JSON.parse(output[0]!)).toMatchObject({ passed: false, minimumTTL: 0, error: "rpc down" });

        rpc.getContractInstanceEntry.mockResolvedValue(null);
        expect(await check("--fail-under", "1")).toBe(1);
    });

    it("includes watched storage entries, on the network they are watched on", async () => {
        insertContract(db, { id: ID, network: "mainnet" });
        upsertEntry(db, { contract_id: ID, entry_key_xdr: "s", entry_type: "persistent", label: "Balance" });
        rpc.getEntryTTLs.mockResolvedValue({ latestLedger: 1000, entries: [entry("s", 10)] });

        expect(await check("--fail-under", "100")).toBe(1);
        expect(rpc.connectedTo).toHaveBeenCalledWith("mainnet", undefined);
        expect(output.join("\n")).toMatch(/Balance.*FAIL/);

        rpc.getEntryTTLs.mockResolvedValue({ latestLedger: 1000, entries: [] });
        expect(await check("--fail-under", "1")).toBe(1);

        expect(await check("--fail-under", "1", "--network", "testnet")).toBe(0);
    });

    it("reports but does not fail with --force", async () => {
        expect(await check("--fail-under", "99999", "--force")).toBe(0);
        expect(output.join("\n")).toMatch(/FAIL[\s\S]*bypassed with --force/);
    });
});
