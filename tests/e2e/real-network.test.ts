import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Address, nativeToScVal, xdr, type Keypair } from "@stellar/stellar-sdk";
import type Database from "better-sqlite3";
import { getDatabaseForTesting } from "../../src/db/database.js";
import {
    getEntriesForContract,
    getExtensionHistory,
    insertAlertConfig,
    upsertExtensionPolicy,
} from "../../src/db/repositories.js";
import { watchContract } from "../../src/core/watch.js";
import { deliverPendingAlerts } from "../../src/alerts/dispatcher.js";
import { runMonitorCycle } from "../../src/core/monitor.js";
import { checkContractTTL } from "../../src/core/check.js";
import { restoreEntries } from "../../src/core/extension.js";
import { wasmCodeKeyXdr } from "../../src/utils/ledgerKeys.js";
import { LocalNetwork, testContractWasm } from "./helpers/local-network.js";

const NETWORK = "local";
const THRESHOLD = 50;
const TARGET = 90;

/**
 * The whole life of a contract against the real protocol: nothing is mocked,
 * and entries really expire. Needs Docker, takes a few minutes, so it only
 * runs through `npm run test:e2e:network`.
 */
describe.skipIf(!process.env.SOROKEEP_E2E_NETWORK)("a contract's life on a real network", () => {
    let network: LocalNetwork;
    let payer: Keypair;
    let db: Database.Database;
    let contractId: string;
    let storageKey: string;
    let hook: Server;
    const alerts: Array<{ type: string; reason: string; key: string }> = [];

    const key = nativeToScVal("balance", { type: "symbol" });
    /** What the daemon does each time. */
    const cycle = async () => {
        alerts.length = 0;
        const result = await runMonitorCycle(db, NETWORK, network.rpcUrl);
        expect(result.errors).toEqual([]);
        expect(result.extensionErrors).toEqual([]);
        await deliverPendingAlerts(db, NETWORK);
        return result;
    };
    const entryKeys = () => getEntriesForContract(db, contractId).map((entry) => entry.entry_key_xdr);
    const onChain = async () => {
        const { latestLedger, entries } = await network.server.getLedgerEntries(
            ...entryKeys().map((entryKey) => xdr.LedgerKey.fromXDR(entryKey, "base64")),
        );
        return entries.map((entry) => entry.liveUntilLedgerSeq! - latestLedger);
    };
    /** Exactly these alerts, one per entry. Recovery notices are sent in the background. */
    const expectAlerts = (...expected: string[]) => vi.waitFor(() => {
        const sent = alerts.map(({ type, reason, key: entry }) => `${type}/${reason}/${entry}`);
        expect(sent.sort()).toEqual(expected.flatMap((kind) => entryKeys().map((entry) => `${kind}/${entry}`)).sort());
    }, 5000);

    beforeAll(async () => {
        network = await LocalNetwork.start();
        payer = network.createAccount();
        vi.stubEnv("E2E_KEY", payer.secret());

        hook = createServer((request, response) => {
            let body = "";
            request.on("data", (chunk) => { body += chunk; });
            request.on("end", () => {
                const event = JSON.parse(body);
                alerts.push({ type: event.type, reason: event.reason, key: event.entry.keyXdr });
                response.end();
            });
        });
        await new Promise<void>((resolve) => hook.listen(0, "127.0.0.1", resolve));
    }, 600_000);

    afterAll(() => {
        vi.unstubAllEnvs();
        hook?.close();
        network?.stop();
    });

    it("watches, alerts, extends, follows an upgrade, notices expiry and restores", async () => {
        // ── Watch ────────────────────────────────────────────────────────
        contractId = await network.deploy(await network.upload(testContractWasm(1)));
        await network.invoke(contractId, "set", key, nativeToScVal(1, { type: "u32" }));
        storageKey = xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
            contract: new Address(contractId).toScAddress(),
            key,
            durability: xdr.ContractDataDurability.persistent(),
        })).toXDR("base64");

        db = getDatabaseForTesting();
        const watched = await watchContract(db, {
            contractId, network: NETWORK, rpcUrl: network.rpcUrl, storageKeys: [storageKey],
        });
        expect(watched).toMatchObject({ success: true });
        expect(entryKeys()).toHaveLength(3);

        insertAlertConfig(db, {
            contract_id: contractId,
            channel_type: "webhook",
            channel_target: `http://127.0.0.1:${(hook.address() as AddressInfo).port}`,
            threshold_ledgers: THRESHOLD,
        });
        const setPolicy = (enabled: boolean) => upsertExtensionPolicy(db, {
            contract_id: contractId, enabled, target_ttl_ledgers: TARGET, extend_when_below_ledgers: THRESHOLD,
            keypair_public: payer.publicKey(), keypair_source: "env:E2E_KEY",
        });
        setPolicy(true);

        // ── Alert and extend ─────────────────────────────────────────────
        await network.waitFor("every TTL to drop below the threshold", async () =>
            (await onChain()).every((ttl) => ttl < THRESHOLD - 1));
        const before = await network.balanceStroops(payer.publicKey());
        expect((await cycle()).extensionsTriggered).toBe(3);
        await expectAlerts("threshold_crossed/low_ttl");
        for (const ttl of await onChain()) expect(ttl).toBeGreaterThan(THRESHOLD);

        // What we say it cost is what the account paid.
        const recorded = getExtensionHistory(db, contractId).reduce((sum, row) => sum + (row.cost_xlm ?? 0), 0);
        const paid = before - await network.balanceStroops(payer.publicKey());
        expect(paid).toBeGreaterThan(0);
        expect(Math.round(recorded * 1e7)).toBe(paid);

        await cycle();
        await expectAlerts("alert_resolved/low_ttl");

        // ── Upgrade ──────────────────────────────────────────────────────
        setPolicy(false);
        const newHash = await network.upload(testContractWasm(2));
        await network.invoke(contractId, "upgrade", nativeToScVal(newHash));
        expect((await cycle()).contractsUpgraded).toBe(1);
        expect(entryKeys()).toContain(wasmCodeKeyXdr(newHash.toString("hex")));
        expect(entryKeys()).toHaveLength(3);

        // ── Expire ───────────────────────────────────────────────────────
        await network.waitFor("every entry to expire", async () => (await onChain()).every((ttl) => ttl < 0));
        const expired = await cycle();
        expect(expired.entriesExpired + expired.entriesMissing).toBe(3);
        await expectAlerts("threshold_crossed/expired");
        expect(await checkContractTTL(contractId, NETWORK, 1, network.rpcUrl)).toMatchObject({ passed: false });

        // Extending cannot help any more, so nothing is spent trying.
        setPolicy(true);
        expect((await cycle()).extensionsTriggered).toBe(0);
        await expectAlerts();
        setPolicy(false);

        // ── Restore ──────────────────────────────────────────────────────
        const restored = await restoreEntries(db, contractId, entryKeys(), payer.secret(), network.rpcUrl);
        expect(restored).toMatchObject({ success: true, entriesRestored: 3 });
        for (const ttl of await onChain()) expect(ttl).toBeGreaterThan(0);

        await cycle();
        // Low and expired are one incident per entry, closed by one recovery notice.
        await expectAlerts("alert_resolved/low_ttl");
        expect(await checkContractTTL(contractId, NETWORK, 1, network.rpcUrl, [storageKey])).toMatchObject({ passed: true });
        await network.invoke(contractId, "set", key, nativeToScVal(2, { type: "u32" }));
    }, 600_000);
});
