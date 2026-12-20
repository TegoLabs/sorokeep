/**
 * End-to-end checks on what auto-extension spends, with a real database and only
 * the RPC client stubbed.
 */
import { Keypair } from "@stellar/stellar-sdk";
import type Database from "better-sqlite3";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { getMonthlySpendProgress, setContractBudget, trackSpend } from "../../src/core/budget.js";
import { clearSimulationCache, isRateLimited, restoreEntries, runAutoExtensions, simulateExtension } from "../../src/core/extension.js";
import { applyGuardPolicyByTag } from "../../src/core/fleet.js";
import { getDatabaseForTesting } from "../../src/db/database.js";
import {
    getContractCostSummary,
    getExtensionPolicy,
    insertContract,
    setContractActiveStatus,
    upsertEntry,
    upsertExtensionPolicy,
} from "../../src/db/repositories.js";

const rpc = vi.hoisted(() => ({
    getCurrentLedger: vi.fn(),
    getEntryTTLs: vi.fn(),
    simulateExtension: vi.fn(),
    submitExtension: vi.fn(),
    submitRestore: vi.fn(),
}));
vi.mock("../../src/rpc/client.js", () => ({ StellarRpcClient: vi.fn(() => rpc) }));

const LEDGER = 1_000_000;
const TARGET = 100_000;
const XLM = 10_000_000;
const charged = (feeCharged: number) => ({ success: true, txHash: `tx-${Math.random()}`, ledger: LEDGER, feeCharged });

let db: Database.Database;

function seed(entries = 1, policy: { max_fee_stroops?: number } = {}): void {
    insertContract(db, { id: "C1", network: "testnet", tags: "prod" });
    for (let i = 0; i < entries; i++) {
        upsertEntry(db, { contract_id: "C1", entry_key_xdr: `key-${i}`, entry_type: "persistent", live_until_ledger: LEDGER + 10 });
    }
    upsertExtensionPolicy(db, {
        contract_id: "C1", target_ttl_ledgers: TARGET, extend_when_below_ledgers: 20_000,
        keypair_source: "env:SOROKEEP_TEST_KEY", ...policy,
    });
}

beforeEach(() => {
    vi.clearAllMocks();
    clearSimulationCache();
    process.env.SOROKEEP_TEST_KEY = Keypair.random().secret();
    db = getDatabaseForTesting();
    rpc.getCurrentLedger.mockResolvedValue(LEDGER);
    rpc.simulateExtension.mockResolvedValue({ success: true, minResourceFee: 0.5 * XLM });
    rpc.submitExtension.mockImplementation(async () => charged(0.3 * XLM));
    rpc.getEntryTTLs.mockImplementation(async (keys: string[]) => ({
        latestLedger: LEDGER,
        entries: keys.map((entryKeyXdr) => ({
            entryKeyXdr, liveUntilLedgerSeq: LEDGER + TARGET, lastModifiedLedgerSeq: LEDGER, remainingTTL: TARGET,
        })),
    }));
});

describe("recorded cost", () => {
    it("matches the fee charged once, however many entries the transaction covers", async () => {
        seed(3);
        await runAutoExtensions(db, "testnet");
        expect(getContractCostSummary(db, "C1", 30).total_cost_xlm).toBeCloseTo(0.3, 7);
    });

    it("survives an RPC failure straight after the transaction", async () => {
        seed();
        rpc.getEntryTTLs.mockRejectedValue(new Error("RPC down"));
        const result = await runAutoExtensions(db, "testnet");
        expect(result.contractsExtended).toBe(1);
        expect(getContractCostSummary(db, "C1", 30).total_cost_xlm).toBeCloseTo(0.3, 7);
    });
});

describe("budget set", () => {
    it("blocks an extension that would exceed it", async () => {
        seed();
        setContractBudget(db, "C1", 0.01);
        const result = await runAutoExtensions(db, "testnet");
        expect(result.errors[0]).toContain("budget limit exceeded");
        expect(rpc.submitExtension).not.toHaveBeenCalled();
    });

    it("counts the charged fee and passes what is left as the hard limit", async () => {
        seed();
        setContractBudget(db, "C1", 1);
        await runAutoExtensions(db, "testnet");
        expect(rpc.submitExtension.mock.calls[0]![3]).toBe(1 * XLM);
        expect(getMonthlySpendProgress(db, "C1")).toMatchObject({ limit: 1, spend: 0.3 });
    });

    it("counts extensions made earlier this month, before the budget existed", async () => {
        seed();
        await runAutoExtensions(db, "testnet");
        setContractBudget(db, "C1", 1);
        expect(getMonthlySpendProgress(db, "C1")!.spend).toBeCloseTo(0.3, 7);
        setContractBudget(db, "C1", 2);
        expect(getMonthlySpendProgress(db, "C1")).toMatchObject({ limit: 2 });
        expect(getMonthlySpendProgress(db, "C1")!.spend).toBeCloseTo(0.3, 7);
    });

    it.each([
        ["charges a failed transaction", { success: false, txHash: "t", ledger: LEDGER, error: "failed", feeCharged: 0.2 * XLM }, 0.2],
        ["assumes the estimate when the outcome is unknown", { success: false, txHash: "t", ledger: 0, error: "timeout", outcomeUnknown: true }, 0.5],
        ["charges nothing when the network rejected it", { success: false, txHash: "t", ledger: 0, error: "rejected" }, 0],
    ])("%s", async (_name, submitted, spend) => {
        seed();
        setContractBudget(db, "C1", 1);
        rpc.submitExtension.mockResolvedValue(submitted);
        await runAutoExtensions(db, "testnet");
        expect(getMonthlySpendProgress(db, "C1")!.spend).toBeCloseTo(spend, 7);
    });

    it("counts a manual operation once, even as the first spend of the month", async () => {
        seed();
        setContractBudget(db, "C1", 1);
        await trackSpend(db, "C1", async () => ({ feeCharged: 0.4 * XLM }));
        expect(getMonthlySpendProgress(db, "C1")!.spend).toBeCloseTo(0.4, 7);
    });

    it("counts the estimate when a manual operation's result was never seen", async () => {
        seed();
        setContractBudget(db, "C1", 1);
        await trackSpend(db, "C1", async () => ({ outcomeUnknown: true, estimatedFee: 0.4 * XLM }));
        expect(getMonthlySpendProgress(db, "C1")!.spend).toBeCloseTo(0.4, 7);
    });

    it.each([
        ["the follow-up read fails", charged(0.2 * XLM), { success: true, entriesRestored: 1 }, 0.2],
        ["its result was never seen", { success: false, txHash: "t", ledger: 0, outcomeUnknown: true, estimatedFee: 0.5 * XLM }, { success: false }, 0.5],
    ])("counts a restore when %s", async (_name, submitted, expected, spend) => {
        seed();
        setContractBudget(db, "C1", 1);
        rpc.submitRestore.mockResolvedValue(submitted);
        rpc.getEntryTTLs.mockRejectedValue(new Error("RPC down"));
        expect(await trackSpend(db, "C1", () => restoreEntries(db, "C1", ["key-0"], "S"))).toMatchObject(expected);
        expect(getMonthlySpendProgress(db, "C1")!.spend).toBeCloseTo(spend, 7);
    });

    it("counts a manual operation against the shared pool when there is one", async () => {
        seed();
        setContractBudget(db, "C1", 1);
        const pool = db.prepare("INSERT INTO shared_budget_pools (name, monthly_limit_xlm, billing_cycle, spent_xlm) VALUES ('p', 5, '2000-01', 4)").run();
        db.prepare("INSERT INTO shared_budget_pool_contracts (pool_id, contract_id) VALUES (?, 'C1')").run(pool.lastInsertRowid);
        await trackSpend(db, "C1", async () => ({ feeCharged: 0.4 * XLM }));
        expect(db.prepare("SELECT spent_xlm FROM shared_budget_pools").get()).toEqual({ spent_xlm: 0.4 });
        expect(getMonthlySpendProgress(db, "C1")!.spend).toBe(0);
    });
});

describe("spending controls", () => {
    it("does not extend a paused contract until it is resumed", async () => {
        seed();
        setContractActiveStatus(db, "C1", false);
        await runAutoExtensions(db, "testnet");
        expect(rpc.submitExtension).not.toHaveBeenCalled();
        setContractActiveStatus(db, "C1", true);
        await runAutoExtensions(db, "testnet");
        expect(rpc.submitExtension).toHaveBeenCalledTimes(1);
    });

    it("keeps the fee ceiling through unrelated edits, and removes it only on request", () => {
        seed(1, { max_fee_stroops: 5000 });
        const edit = { target_ttl_ledgers: 90_000, extend_when_below_ledgers: 10_000 };
        upsertExtensionPolicy(db, { contract_id: "C1", ...edit });
        expect(getExtensionPolicy(db, "C1")!.max_fee_stroops).toBe(5000);
        applyGuardPolicyByTag(db, "prod", edit);
        expect(getExtensionPolicy(db, "C1")!.max_fee_stroops).toBe(5000);
        upsertExtensionPolicy(db, { contract_id: "C1", ...edit, max_fee_stroops: null });
        expect(getExtensionPolicy(db, "C1")!.max_fee_stroops).toBeNull();
    });

    it("treats a failed simulation as a failure, blocks the transaction and does not cache it", async () => {
        seed(1, { max_fee_stroops: XLM });
        rpc.simulateExtension.mockResolvedValueOnce({ success: false, minResourceFee: 0, error: "entry archived" });
        const result = await runAutoExtensions(db, "testnet");
        expect(result.errors[0]).toContain("Simulation failed: entry archived");
        expect(rpc.submitExtension).not.toHaveBeenCalled();
        expect(await simulateExtension(db, "C1", ["key-0"], TARGET, "G")).toMatchObject({ success: true, estimatedFee: 0.5 * XLM });
    });

    it("estimates each target TTL separately", async () => {
        seed();
        rpc.simulateExtension.mockImplementation(async (_keys, target: number) => ({ success: true, minResourceFee: target }));
        expect((await simulateExtension(db, "C1", ["key-0"], 100, "G")).estimatedFee).toBe(100);
        expect((await simulateExtension(db, "C1", ["key-0"], 900, "G")).estimatedFee).toBe(900);
    });

    it("rate-limits by transaction, not by entry", async () => {
        seed(6);
        await runAutoExtensions(db, "testnet");
        expect(isRateLimited(db, "C1")).toBe(false);
    });
});
