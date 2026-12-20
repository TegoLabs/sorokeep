import { beforeEach, describe, expect, it, vi } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import type Database from "better-sqlite3";
import { getDatabaseForTesting } from "../../src/db/database.js";
import { insertContract, upsertEntry, upsertExtensionPolicy } from "../../src/db/repositories.js";
import { ledgersPerInterval, predictiveLeadLedgers, projectCrossingLedger } from "../../src/core/predictive.js";
import { runAutoExtensions } from "../../src/core/extension.js";
import { getContractStatus } from "../../src/core/status.js";

const { simulate } = vi.hoisted(() => ({ simulate: vi.fn() }));
vi.mock("../../src/rpc/client.js", () => ({
    StellarRpcClient: class {
        getCurrentLedger = async () => 1_000_000;
        simulateExtension = simulate;
    },
}));

const ID = "CBEOJUP5FU6KKOEZ7RMTSKZ7YLBS5D6LVATIGCESOGXSZEQ2UWQFKZW6";
const LEDGER = 1_000_000;
const policy = { target_ttl_ledgers: 100_000, extend_when_below_ledgers: 10_000 };

describe("predictive calculations", () => {
    it("knows the crossing ledger exactly", () => {
        expect(projectCrossingLedger(LEDGER + 50_000, 10_000)).toBe(LEDGER + 40_000);
    });

    it("converts the daemon interval to ledgers", () => {
        expect(ledgersPerInterval(300_000)).toBe(55);
        expect(ledgersPerInterval(3_600_000)).toBe(655);
    });

    it("never looks so far ahead that an extension would trigger the next one", () => {
        expect(predictiveLeadLedgers(3, 60, policy)).toBe(180);
        expect(predictiveLeadLedgers(100_000, 60, policy)).toBe(45_000);
        expect(predictiveLeadLedgers(3, 60, { ...policy, target_ttl_ledgers: 10_000 })).toBe(0);
        expect(predictiveLeadLedgers(0, 60, policy)).toBe(0);
    });
});

describe("predictive extension", () => {
    let db: Database.Database;

    beforeEach(() => {
        db = getDatabaseForTesting();
        vi.stubEnv("PREDICTIVE_KEY", Keypair.random().secret());
        // Reaching the network is enough to show that an extension was attempted.
        simulate.mockReset().mockRejectedValue(new Error("stop here"));
    });

    const attempted = async (remaining: number, predictiveCycles: number, ledgersPerCycle = 100) => {
        insertContract(db, { id: ID, network: "testnet" });
        upsertEntry(db, { contract_id: ID, entry_key_xdr: "k", entry_type: "instance", live_until_ledger: LEDGER + remaining });
        db.prepare("UPDATE contracts SET last_checked_ledger = ?").run(LEDGER);
        upsertExtensionPolicy(db, {
            contract_id: ID, enabled: true, ...policy, keypair_source: "env:PREDICTIVE_KEY", predictive_cycles: predictiveCycles,
        });
        return (await runAutoExtensions(db, "testnet", undefined, undefined, { ledgersPerCycle })).errors.length > 0;
    };

    it("extends within the configured number of cycles before the threshold", async () => {
        expect(await attempted(10_299, 3)).toBe(true);
    });

    it.each([
        ["further away than that", 10_300, 3],
        ["predictive mode is off", 10_001, 0],
    ])("waits when %s", async (_name, remaining, cycles) => {
        expect(await attempted(remaining, cycles)).toBe(false);
    });

    it("shows the predicted crossing in the status, until it is crossed", async () => {
        await attempted(50_000, 3);
        expect(getContractStatus(db, ID).entries[0]).toMatchObject({ projectedCrossingLedger: LEDGER + 40_000 });
        upsertEntry(db, { contract_id: ID, entry_key_xdr: "k", entry_type: "instance", live_until_ledger: LEDGER + 5_000 });
        expect(getContractStatus(db, ID).entries[0]).toMatchObject({ projectedCrossingLedger: null });
    });
});
