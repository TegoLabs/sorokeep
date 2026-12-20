/**
 * TDD integration tests for issue #492 — predictive scheduling integration
 * with monitor cycle and auto-extension.
 *
 * Covers the projected crossing in the cycle result and the options passed on
 * to auto-extension. Early extension itself is tested in predictive.test.ts.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import type Database from "better-sqlite3";
import { getDatabaseForTesting } from "../../src/db/database.js";
import {
    insertContract,
    upsertEntry,
    upsertExtensionPolicy,
} from "../../src/db/repositories.js";

// ─── Shared mocks ─────────────────────────────────────────────────────────────

const mockGetEntryTTLs = vi.fn();
const mockGetCurrentLedger = vi.fn();

vi.mock("../../src/rpc/client.js", () => {
    class MockStellarRpcClient {
        getEntryTTLs = mockGetEntryTTLs;
        getCurrentLedger = mockGetCurrentLedger;
        getNetwork = vi.fn().mockReturnValue("testnet");
    }
    return { StellarRpcClient: MockStellarRpcClient };
});

const mockRunAutoExtensions = vi.fn();
vi.mock("../../src/core/extension.js", () => ({
    runAutoExtensions: (...args: unknown[]) => mockRunAutoExtensions(...args),
}));

const { mockDeliverSingleAlert, mockLoggerFns } = vi.hoisted(() => {
    const mockDeliverSingleAlert = vi.fn();
    const mockLoggerFns = {
        debug: vi.fn(), info: vi.fn(), warn: vi.fn(),
        error: vi.fn(), fatal: vi.fn(),
        child: vi.fn(),
    };
    mockLoggerFns.child.mockReturnValue(mockLoggerFns);
    return { mockDeliverSingleAlert, mockLoggerFns };
});

vi.mock("../../src/alerts/dispatcher.js", () => ({
    deliverSingleAlert: (...args: unknown[]) => mockDeliverSingleAlert(...args),
}));

vi.mock("../../src/logging/index.js", () => ({
    getLogger: () => mockLoggerFns,
}));

import { runMonitorCycle } from "../../src/core/monitor.js";

// ─── Helpers ──────────────────────────────────────────────────────────────────

function seedContract(
    db: Database.Database,
    contractId: string,
    entries: Array<{ keyXdr: string; liveUntil: number }>,
) {
    insertContract(db, { id: contractId, network: "testnet" });
    for (const e of entries) {
        upsertEntry(db, {
            contract_id: contractId,
            entry_key_xdr: e.keyXdr,
            entry_type: "instance",
            live_until_ledger: e.liveUntil,
            discovery_source: "deterministic",
        });
    }
}

// ─── 3. Projected crossing in MonitorCycleResult ──────────────────────────────

describe("Monitor cycle — projected crossing in result", () => {
    let db: Database.Database;
    const LEDGER = 2_500_000;

    beforeEach(() => {
        db = getDatabaseForTesting();
        vi.clearAllMocks();
        mockGetCurrentLedger.mockResolvedValue(LEDGER);
        mockRunAutoExtensions.mockResolvedValue({
            contractsChecked: 0, contractsExtended: 0,
            entriesExtended: 0, errors: [], extensions: [],
        });
        mockDeliverSingleAlert.mockResolvedValue(undefined);
    });

    it("MonitorCycleResult has a projectedCrossings field", async () => {
        const result = await runMonitorCycle(db, "testnet");
        expect(result).toHaveProperty("projectedCrossings");
        expect(Array.isArray(result.projectedCrossings)).toBe(true);
    });

    it("projects the crossing from the first cycle on", async () => {
        seedContract(db, "CONTRACT_PROJ", [{ keyXdr: "proj-key", liveUntil: LEDGER + 50000 }]);
        upsertExtensionPolicy(db, {
            contract_id: "CONTRACT_PROJ",
            enabled: true,
            target_ttl_ledgers: 100000,
            extend_when_below_ledgers: 10000,
            keypair_source: "env:TEST_KEY",
        });
        mockGetEntryTTLs.mockResolvedValue({
            latestLedger: LEDGER,
            entries: [
                { entryKeyXdr: "proj-key", liveUntilLedgerSeq: LEDGER + 50000, lastModifiedLedgerSeq: LEDGER, remainingTTL: 50000 },
            ],
        });

        const result = await runMonitorCycle(db, "testnet");

        expect(result.projectedCrossings).toMatchObject([
            { contractId: "CONTRACT_PROJ", entryKeyXdr: "proj-key", projectedCrossingLedger: LEDGER + 40000 },
        ]);
    });

    it("passes the predictive option through to runAutoExtensions", async () => {
        seedContract(db, "CONTRACT_PRED_PASS", [
            { keyXdr: "pp-key", liveUntil: LEDGER + 50000 },
        ]);
        mockGetEntryTTLs.mockResolvedValue({ latestLedger: LEDGER, entries: [] });

        await runMonitorCycle(db, "testnet", undefined, undefined, { predictiveCycles: 3 });

        expect(mockRunAutoExtensions).toHaveBeenCalledWith(
            db, "testnet", undefined, undefined,
            expect.objectContaining({ predictiveCycles: 3 }),
        );
    });
});
