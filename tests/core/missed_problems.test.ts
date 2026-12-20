import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { getDatabaseForTesting } from "../../src/db/database.js";
import {
    getAlertConfigsForContract,
    getAlertHistory,
    getEntriesForContract,
    getUndeliveredAlerts,
    insertAlertConfig,
    insertContract,
    recordExtension,
    upsertEntry,
} from "../../src/db/repositories.js";
import { runMonitorCycle } from "../../src/core/monitor.js";
import { getContractStatus } from "../../src/core/status.js";
import { wasmCodeKeyXdr } from "../../src/utils/ledgerKeys.js";
import { buildAlertEvent, ttlAlertSummary, ttlAlertTitle } from "../../src/alerts/types.js";

const { getEntryTTLs, deliverSingleAlert } = vi.hoisted(() => ({
    getEntryTTLs: vi.fn(),
    deliverSingleAlert: vi.fn(),
}));

vi.mock("../../src/rpc/client.js", () => ({
    StellarRpcClient: class {
        getEntryTTLs = getEntryTTLs;
        getCurrentLedger = async () => 1000;
    },
}));
vi.mock("../../src/alerts/dispatcher.js", () => ({ deliverSingleAlert }));

const ID = "C1";
const LEDGER = 1_000_000;
const live = (remainingTTL: number, key = "k") => ({
    entryKeyXdr: key, latestLedger: LEDGER, lastModifiedLedgerSeq: 1,
    liveUntilLedgerSeq: LEDGER + remainingTTL, remainingTTL,
});

describe("problems that must never pass silently", () => {
    let db: Database.Database;
    const cycle = (...entries: ReturnType<typeof live>[]) => {
        getEntryTTLs.mockResolvedValueOnce({ latestLedger: LEDGER, entries });
        return runMonitorCycle(db, "testnet");
    };
    const reasons = () => getUndeliveredAlerts(db, "testnet").map(a => a.reason);
    const openReasons = () => getUndeliveredAlerts(db, "testnet").filter(a => !a.resolved).map(a => a.reason);
    const seed = (liveUntil: number | undefined) =>
        upsertEntry(db, { contract_id: ID, entry_key_xdr: "k", entry_type: "instance", live_until_ledger: liveUntil });
    const checkedHoursAgo = (hours: number) =>
        db.prepare("UPDATE contract_entries SET last_checked_at = datetime('now', ?)").run(`-${hours} hours`);

    let deliverPendingAlerts: typeof import("../../src/alerts/dispatcher.js").deliverPendingAlerts;
    beforeAll(async () => {
        ({ deliverPendingAlerts } = await vi.importActual("../../src/alerts/dispatcher.js"));
    }, 60_000);

    beforeEach(() => {
        vi.resetAllMocks();
        deliverSingleAlert.mockResolvedValue(true);
        db = getDatabaseForTesting();
        insertContract(db, { id: ID, network: "testnet", name: "vault" });
        insertAlertConfig(db, { contract_id: ID, channel_type: "webhook", channel_target: "https://a.example", threshold_ledgers: 500 });
    });

    it("alerts again when an entry that already had a low-TTL alert expires", async () => {
        seed(LEDGER + 100);
        await cycle(live(100));
        await cycle(live(-1));
        await cycle(live(-2));
        expect(reasons()).toEqual(["low_ttl", "expired"]);
    });

    it.each([
        ["expired", LEDGER - 10, []],
        ["missing", LEDGER + 9000, []],
        ["missing", undefined, []],
        // Archived entries can also come back without a live TTL.
        ["expired", LEDGER - 10, [{ ...live(0), liveUntilLedgerSeq: 0, remainingTTL: -LEDGER }]],
    ])("alerts once that an absent entry is %s", async (reason, liveUntil, returned) => {
        seed(liveUntil as number | undefined);
        const result = await cycle(...(returned as ReturnType<typeof live>[]));
        await cycle();
        expect(reasons()).toEqual([reason]);
        expect(result.entriesExpired + result.entriesMissing).toBe(1);

        const [entry] = getEntriesForContract(db, ID);
        expect(entry!.live_until_ledger).toBe(liveUntil ?? null);
        expect(getContractStatus(db, ID).entries[0]!.status).toBe(reason);
    });

    it("resolves and clears the missing state once the entry is back", async () => {
        seed(LEDGER + 9000);
        await cycle();
        const result = await cycle(live(9000));
        expect(result.alertsResolved).toBe(1);
        expect(getEntriesForContract(db, ID)[0]!.missing_since_ledger).toBeNull();
        expect(getContractStatus(db, ID).entries[0]!.status).toBe("warning");
    });

    it("alerts again when an entry that was restored only for a short time expires again", async () => {
        seed(LEDGER - 10);
        await cycle();
        await cycle(live(100));
        expect(openReasons()).toEqual(["low_ttl"]);
        // Nothing has recovered yet, so nobody is told that it has.
        expect(deliverSingleAlert).not.toHaveBeenCalled();

        await cycle(live(-1));
        expect(reasons()).toEqual(["expired", "low_ttl", "expired"]);
    });

    it("closes a late outage alert even while the TTL is low", async () => {
        seed(LEDGER + 100);
        getEntryTTLs.mockRejectedValueOnce(new Error("rpc down"));
        checkedHoursAgo(2);
        await runMonitorCycle(db, "testnet");
        await cycle(live(100));

        const send = vi.fn().mockResolvedValue(undefined);
        await deliverPendingAlerts(db, "testnet", { webhook: { send } });
        expect(send.mock.calls.map(call => [call[1].type, call[1].reason])).toEqual([
            ["threshold_crossed", "unchecked"], ["alert_resolved", "unchecked"], ["threshold_crossed", "low_ttl"],
        ]);
    });

    it("alerts once when a contract cannot be checked for over an hour, and again in the next outage", async () => {
        seed(LEDGER + 100);
        getEntryTTLs.mockRejectedValue(new Error("rpc down"));

        await runMonitorCycle(db, "testnet");
        expect(reasons()).toEqual([]);

        checkedHoursAgo(2);
        await runMonitorCycle(db, "testnet");
        await runMonitorCycle(db, "testnet");
        expect(reasons()).toEqual(["unchecked"]);

        // Back, but with a low TTL: the outage ends, the TTL problem starts.
        await cycle(live(100));
        expect(openReasons()).toEqual(["low_ttl"]);
        expect(deliverSingleAlert).toHaveBeenCalledTimes(1);

        checkedHoursAgo(2);
        await runMonitorCycle(db, "testnet");
        expect(openReasons()).toEqual(["low_ttl", "unchecked"]);
    });

    it("sends one recovery notice per target", async () => {
        const [config] = getAlertConfigsForContract(db, ID);
        for (const target of ["https://b.example", "https://c.example"]) {
            db.prepare("INSERT INTO alert_config_targets (alert_config_id, channel_type, channel_target) VALUES (?, 'webhook', ?)")
                .run(config!.id, target);
        }
        seed(LEDGER + 100);
        await cycle(live(100));
        expect(getAlertHistory(db, ID)).toHaveLength(3);

        await cycle(live(9000));
        expect(deliverSingleAlert.mock.calls.map(call => call[1]).sort())
            .toEqual(["https://a.example", "https://b.example", "https://c.example"]);
        expect(deliverSingleAlert.mock.calls[0]![2]).toMatchObject({ type: "alert_resolved", contractName: "vault" });
    });

    it("follows an alert delivered after recovery with its recovery notice", async () => {
        seed(LEDGER + 100);
        await cycle(live(100));
        await cycle(live(9000));

        const send = vi.fn().mockResolvedValue(undefined);
        await deliverPendingAlerts(db, "testnet", { webhook: { send } });
        expect(send.mock.calls.map(call => call[1].type)).toEqual(["threshold_crossed", "alert_resolved"]);
    });

    it("does not close a newer incident when an old alert is finally delivered", async () => {
        seed(LEDGER + 100);
        await cycle(live(100));
        await cycle(live(9000));
        await cycle(live(50));

        const send = vi.fn().mockResolvedValue(undefined);
        await deliverPendingAlerts(db, "testnet", { webhook: { send } });
        expect(send.mock.calls.map(call => call[1].type)).toEqual(["threshold_crossed", "threshold_crossed"]);
    });

    it("keeps retrying an undeliverable alert hourly while the problem lasts", async () => {
        seed(LEDGER + 100);
        await cycle(live(100));

        const send = vi.fn().mockRejectedValue(new Error("channel down"));
        for (let i = 0; i < 8; i++) await deliverPendingAlerts(db, "testnet", { webhook: { send } });
        expect(send).toHaveBeenCalledTimes(5);

        const hourPasses = () => db.prepare("UPDATE alerts_fired SET last_attempt_at = datetime('now', '-61 minutes')").run();
        hourPasses();
        await deliverPendingAlerts(db, "testnet", { webhook: { send } });
        await deliverPendingAlerts(db, "testnet", { webhook: { send } });
        expect(send).toHaveBeenCalledTimes(6);

        hourPasses();
        send.mockResolvedValue(undefined);
        await deliverPendingAlerts(db, "testnet", { webhook: { send } });
        await deliverPendingAlerts(db, "testnet", { webhook: { send } });
        expect(send).toHaveBeenCalledTimes(7);
    });

    it("watches the new code after a contract is upgraded, keeping the history", async () => {
        const [oldHash, newHash] = ["aa".repeat(32), "bb".repeat(32)];
        const [oldKey, newKey] = [wasmCodeKeyXdr(oldHash)!, wasmCodeKeyXdr(newHash)!];
        seed(LEDGER + 9000);
        const addWasm = (key: string) => {
            upsertEntry(db, { contract_id: ID, entry_key_xdr: key, entry_type: "wasm", live_until_ledger: LEDGER - 5 });
            const id = getEntriesForContract(db, ID).find(e => e.entry_key_xdr === key)!.id;
            recordExtension(db, {
                contract_id: ID, contract_entry_id: id, old_ttl_ledgers: 1, new_ttl_ledgers: 2,
                tx_hash: key, cost_xlm: 1, executed_at_ledger: 1,
            });
        };
        // Two stale rows: earlier versions added one per watch of an upgraded contract.
        addWasm(oldKey);
        addWasm(wasmCodeKeyXdr("cc".repeat(32))!);

        const instance = { ...live(9000), wasmHash: newHash };
        getEntryTTLs.mockResolvedValueOnce({ latestLedger: LEDGER, entries: [instance] });
        const result = await cycle(instance, live(100, newKey));

        expect(result.contractsUpgraded).toBe(1);
        expect(getEntryTTLs).toHaveBeenLastCalledWith(expect.arrayContaining(["k", newKey]));
        expect(getEntriesForContract(db, ID).filter(e => e.entry_type === "wasm"))
            .toMatchObject([{ entry_key_xdr: newKey, live_until_ledger: LEDGER + 100 }]);
        expect(reasons()).toEqual(["low_ttl"]);
        expect(db.prepare("SELECT SUM(cost_xlm) FROM extension_history").pluck().get()).toBe(2);

        expect((await cycle(instance, live(99, newKey))).contractsUpgraded).toBe(0);
    });

    it("closes the old code's incident when a contract is upgraded", async () => {
        const [oldHash, newHash] = ["aa".repeat(32), "bb".repeat(32)];
        const [oldKey, newKey] = [wasmCodeKeyXdr(oldHash)!, wasmCodeKeyXdr(newHash)!];
        seed(LEDGER + 9000);
        upsertEntry(db, { contract_id: ID, entry_key_xdr: oldKey, entry_type: "wasm", live_until_ledger: LEDGER + 100 });
        await cycle({ ...live(9000), wasmHash: oldHash }, live(100, oldKey));
        expect(openReasons()).toEqual(["low_ttl"]);

        const instance = { ...live(9000), wasmHash: newHash };
        getEntryTTLs.mockResolvedValueOnce({ latestLedger: LEDGER, entries: [instance, live(100, oldKey)] });
        await cycle(instance, live(9000, newKey));
        expect(openReasons()).toEqual([]);
        expect(deliverSingleAlert).toHaveBeenCalledTimes(1);
        expect(deliverSingleAlert.mock.calls[0]![2]).toMatchObject({ type: "alert_resolved", entry: { keyXdr: oldKey } });
    });

    it("says what is wrong in the alert text", () => {
        const event = (reason: "expired" | "missing" | "unchecked") => buildAlertEvent({
            type: "threshold_crossed", reason, contractId: ID, contractName: "vault", network: "testnet",
            entryKeyXdr: "k", entryType: "persistent", entryLabel: "Balance", configuredLedgers: 500, remainingTTL: 0, firedAtLedger: 1,
        });
        expect(ttlAlertTitle(event("expired"))).toBe("TTL EXPIRED");
        expect(event("expired").threshold.approximateTimeRemaining).toBe("Expired, restore needed");
        expect(ttlAlertSummary(event("missing"))).toContain("was not found on the network");
        expect(event("unchecked").severity).toBe("critical");
    });
});
