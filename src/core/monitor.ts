import type Database from "better-sqlite3";
import {
    getAllContracts,
    getEntriesForContract,
    upsertEntry,
    markEntryMissing,
    followContractWasm,
    updateLastCheckedLedger,
    getAlertConfigsForContract,
    hasUnresolvedAlert,
    recordAlertFired,
    resolveAlerts,
    getAlertConfigTargets,
    getExtensionPolicy,
    type AlertConfig,
    type Contract,
    type ContractEntry,
} from "../db/repositories.js";
import { StellarRpcClient } from "../rpc/client.js";
import { deliverSingleAlert } from "../alerts/dispatcher.js";
import { buildAlertEvent, reasonsSharingIncident, type TTLAlertReason } from "../alerts/types.js";
import { runAutoExtensions, type PredictiveOptions } from "./extension.js";
import { projectCrossingLedger } from "./predictive.js";
import { getLogger } from "../logging/index.js";
import { getTracer, endSpan } from "../observability/tracing.js";
import type { Span } from "@opentelemetry/api";
import { wasmCodeKeyXdr } from "../utils/ledgerKeys.js";
import { ledgersToMilliseconds } from "../utils/ledger.js";

const logger = getLogger().child({ component: "MonitorCycle" });

/**
 * How long a contract may go without a successful check before its alert
 * channels are told that its TTLs are unknown.
 */
export const UNCHECKED_ALERT_AFTER_MS = 60 * 60 * 1000;

// ─── Public contract ──────────────────────────────────────────────────────────

export interface ProjectedCrossing {
    contractId: string;
    entryKeyXdr: string;
    /** Projected ledger at which remainingTTL will fall below threshold. Null when insufficient samples. */
    projectedCrossingLedger: number | null;
    /** ISO-8601 string derived from the ledger projection. Null when projection is unavailable. */
    projectedCrossingAt: string | null;
}

export interface MonitorCycleResult {
    /** Number of contracts belonging to the target network that were processed. */
    contractsChecked: number;
    /** Number of individual ledger entries whose TTL was refreshed in the DB. */
    entriesUpdated: number;
    /** Number of alert threshold crossings detected (new, not previously fired). */
    thresholdsCrossed: number;
    /** Entries whose TTL has run out: archived, or deleted if temporary. */
    entriesExpired: number;
    /** Entries the network no longer returns although their TTL should still be running. */
    entriesMissing: number;
    /** Contracts found running different code than last time. */
    contractsUpgraded: number;
    /** Number of previously-open alerts that were resolved because TTL recovered. */
    alertsResolved: number;
    /** Total ledger entries extended by the auto-extension phase this cycle. */
    extensionsTriggered: number;
    /** Non-fatal errors from the auto-extension phase. */
    extensionErrors: string[];
    /** Per-contract error messages for any contract that failed during the cycle. */
    errors: string[];
    /** Timestamp when this cycle started. */
    cycleStartedAt: Date;
    /** Timestamp when this cycle completed. */
    cycleFinishedAt: Date;
    /** Projected TTL crossing ledgers for entries with enough historical samples. */
    projectedCrossings: ProjectedCrossing[];
}

// ─── Core implementation ──────────────────────────────────────────────────────

/**
 * One complete monitoring polling cycle.
 *
 * Responsibilities:
 *  1. Load all contracts for the given network from the DB.
 *  2. For each contract, fetch fresh TTLs from the RPC in a single batched call.
 *  3. Persist updated TTL values back to the DB.
 *  4. Detect low, expired and missing entries, and contracts that cannot be
 *     checked, and record alerts for them (deduplication aware).
 *  5. Auto-resolve open alerts whose TTL has recovered above the threshold.
 *
 * Contract: pure logic — no timers, no CLI concerns, no side-effects beyond the
 * provided `db` handle.  Errors from individual contracts are collected and
 * returned rather than propagated so that one bad contract cannot abort the
 * entire cycle.
 *
 * @param db               - An open better-sqlite3 Database handle.
 * @param network          - The Stellar network to monitor ("testnet" | "mainnet" | …).
 * @param rpcUrl           - Optional override for the RPC endpoint URL.
 * @param feeSponsorSecret - Optional fee sponsor secret key source string.
 * @param predictiveOpts   - Optional predictive scheduling options (issue #492).
 */
export async function runMonitorCycle(
    db: Database.Database,
    network: string,
    rpcUrl?: string,
    feeSponsorSecret?: string,
    predictiveOpts?: PredictiveOptions,
): Promise<MonitorCycleResult> {
    const cycleStartedAt = new Date();

    const result: MonitorCycleResult = {
        contractsChecked: 0,
        entriesUpdated: 0,
        thresholdsCrossed: 0,
        entriesExpired: 0,
        entriesMissing: 0,
        contractsUpgraded: 0,
        alertsResolved: 0,
        extensionsTriggered: 0,
        extensionErrors: [],
        errors: [],
        cycleStartedAt,
        cycleFinishedAt: cycleStartedAt,   // will be overwritten at the end
        projectedCrossings: [],
    };

    // One RPC client shared across the cycle for the target network.
    const client = new StellarRpcClient(network, rpcUrl);

    // 1. Load all contracts and filter to the target network and active status.
    const contracts = getAllContracts(db).filter(c => c.network === network && c.active === 1);

    logger.debug(`Monitor cycle started — ${contracts.length} contract(s) on ${network}`);

    const tracer = getTracer();

    for (const contract of contracts) {
        const contractSpan: Span = tracer.startSpan("process-contract", {
            attributes: { "contract.id": contract.id },
        });
        result.contractsChecked++;

        try {
            await processContract(db, client, contract, network, result);
            endSpan(contractSpan);
        } catch (error: unknown) {
            // Fault isolation: record the failure, move to next contract.
            const message = error instanceof Error ? error.message : String(error);
            const errorEntry = `Error processing contract ${contract.id}: ${message}`;
            result.errors.push(errorEntry);
            logger.error(errorEntry, error);
            alertIfUnchecked(db, contract, result);
            endSpan(contractSpan, error);
        }
    }

    // Auto-extension phase: check extension_policies and submit transactions for
    // entries whose TTL fell below the configured threshold.
    try {
        const ext = await runAutoExtensions(db, network, rpcUrl, feeSponsorSecret, predictiveOpts);
        result.extensionsTriggered = ext.entriesExtended;
        result.extensionErrors = ext.errors;
        if (ext.entriesExtended > 0) {
            logger.info(
                `Auto-extensions — contracts: ${ext.contractsExtended}, ` +
                `entries: ${ext.entriesExtended}`,
            );
        }
        for (const e of ext.extensions) {
            if (e.isAnomaly) {
                logger.warn(`Cost anomaly — contract: ${e.contractId}: ${e.anomalyDetails}`);
            }
        }
    } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        result.extensionErrors = [msg];
        logger.error("runAutoExtensions threw unexpectedly", err);
    }

    result.cycleFinishedAt = new Date();

    logger.debug(
        `Monitor cycle finished — checked: ${result.contractsChecked}, ` +
        `updated: ${result.entriesUpdated}, ` +
        `crossed: ${result.thresholdsCrossed}, ` +
        `expired: ${result.entriesExpired}, ` +
        `missing: ${result.entriesMissing}, ` +
        `resolved: ${result.alertsResolved}, ` +
        `extended: ${result.extensionsTriggered}, ` +
        `errors: ${result.errors.length}`,
    );

    return result;
}

// ─── Private helpers ──────────────────────────────────────────────────────────

/**
 * Process a single contract within a cycle.
 * Throws on RPC failure — caller handles fault isolation.
 */
async function processContract(
    db: Database.Database,
    client: StellarRpcClient,
    contract: Contract,
    network: string,
    result: MonitorCycleResult,
): Promise<void> {
    const contractId = contract.id;
    let entries = getEntriesForContract(db, contractId);

    // If this contract has no tracked entries there is nothing to do.
    // We skip the RPC call entirely to avoid unnecessary network traffic.
    if (entries.length === 0) {
        logger.debug(`Contract ${contractId} has no tracked entries — skipping RPC call`);
        return;
    }

    // 2. One batched RPC call for all entry keys of this contract.
    let rpcResult = await client.getEntryTTLs(entries.map(e => e.entry_key_xdr));

    // Follow a contract upgrade before judging any entry.
    const instanceKey = entries.find(e => e.entry_type === "instance")?.entry_key_xdr;
    const wasmHash = rpcResult.entries.find(e => e.entryKeyXdr === instanceKey)?.wasmHash;
    const wasmKey = wasmHash ? wasmCodeKeyXdr(wasmHash) : null;
    const upgrade = wasmHash && wasmKey ? followUpgrade(db, contract, wasmHash, wasmKey, rpcResult.latestLedger) : undefined;
    if (upgrade?.changed) {
        logger.warn(`Contract ${contractId} now runs WASM ${wasmHash}; watching that instead of its previous code`);
        result.contractsUpgraded++;
        entries = getEntriesForContract(db, contractId);
        rpcResult = await client.getEntryTTLs(entries.map(e => e.entry_key_xdr));
    }

    // 3. Update last_checked_ledger with the ledger that backed this RPC response.
    updateLastCheckedLedger(db, contractId, rpcResult.latestLedger);

    // Build a lookup map: entryKeyXdr → RPC data.
    const rpcMap = new Map(
        rpcResult.entries.map(e => [e.entryKeyXdr, e]),
    );

    // Load alert configurations once per contract.
    const alertConfigs = getAlertConfigsForContract(db, contractId);

    // Load extension policy once — needed for predictive threshold projection.
    const policy = getExtensionPolicy(db, contractId);

    for (const entry of entries) {
        const rpcEntry = rpcMap.get(entry.entry_key_xdr);

        // An archived entry is either absent or returned without a live TTL.
        if (!rpcEntry || rpcEntry.liveUntilLedgerSeq <= 0) {
            // Keep the last known TTL: it tells an expiry from a disappearance.
            markEntryMissing(db, entry.id, rpcResult.latestLedger);
            const lastKnownTTL = entry.live_until_ledger ? entry.live_until_ledger - rpcResult.latestLedger : 0;
            const reason: TTLAlertReason = lastKnownTTL < 0 ? "expired" : "missing";
            if (reason === "expired") result.entriesExpired++;
            else result.entriesMissing++;

            logger.warn(`Contract ${contractId}: entry ${entry.entry_key_xdr} is ${reason}`);
            for (const alertConfig of alertConfigs) {
                if (!alertConfig.enabled) continue;
                void resolveAndNotify({
                    db, alertConfig, contract, entry, remainingTTL: Math.min(0, lastKnownTTL),
                    ledger: rpcResult.latestLedger, result, reasons: ["unchecked"],
                });
                fireAlert(db, alertConfig, entry, reason, Math.min(0, lastKnownTTL), rpcResult.latestLedger, result);
            }
            continue;
        }

        // 3a. Persist fresh TTL data.
        upsertEntry(db, {
            contract_id:          contractId,
            entry_key_xdr:        entry.entry_key_xdr,
            entry_type:           entry.entry_type,
            label:                entry.label ?? undefined,
            live_until_ledger:    rpcEntry.liveUntilLedgerSeq,
            last_modified_ledger: rpcEntry.lastModifiedLedgerSeq,
            discovery_source:     entry.discovery_source,
        });

        result.entriesUpdated++;

        // 3b. Project when this entry reaches the extension threshold, if a policy exists.
        const thresholdLedgers = policy?.extend_when_below_ledgers ?? null;
        if (thresholdLedgers !== null) {
            const projectedLedger = projectCrossingLedger(rpcEntry.liveUntilLedgerSeq, thresholdLedgers);
            result.projectedCrossings.push({
                contractId,
                entryKeyXdr: entry.entry_key_xdr,
                projectedCrossingLedger: projectedLedger,
                projectedCrossingAt: approximateLedgerTimestamp(projectedLedger, rpcResult.latestLedger),
            });
        }

        // 4 & 5. Threshold detection and resolution.
        const remainingTTL = rpcEntry.remainingTTL;
        const isExpired = remainingTTL < 0;
        if (isExpired) {
            result.entriesExpired++;
            logger.warn(`Contract ${contractId}: entry ${entry.entry_key_xdr} is expired`);
        }

        for (const alertConfig of alertConfigs) {
            if (!alertConfig.enabled) continue; // disabled configs never fire

            const resolve = (reasons?: TTLAlertReason[]) => void resolveAndNotify({
                db, alertConfig, contract, entry, remainingTTL, ledger: rpcResult.latestLedger, result, reasons,
            });

            // The check itself worked, whatever it found.
            resolve(["unchecked"]);

            if (isExpired) {
                fireAlert(db, alertConfig, entry, "expired", remainingTTL, rpcResult.latestLedger, result);
            } else if (remainingTTL < alertConfig.threshold_ledgers) {
                // Back, but not for long. Closing these lets a second expiry alert
                // again. The incident stays open, so no recovery notice is due.
                resolveAlerts(db, entry.id, alertConfig.id, ["expired", "missing"]);
                fireAlert(db, alertConfig, entry, "low_ttl", remainingTTL, rpcResult.latestLedger, result);
            } else {
                resolve();
            }
        }
    }
}

/**
 * Record an alert for delivery to every target of a config, unless one that is
 * at least as serious is already open. An entry that expires after a low-TTL
 * warning therefore alerts again.
 */
function fireAlert(
    db: Database.Database,
    alertConfig: AlertConfig,
    entry: ContractEntry,
    reason: TTLAlertReason,
    remainingTTL: number,
    ledger: number,
    result: MonitorCycleResult,
): void {
    if (!alertConfig.enabled) return;

    const coveredBy: TTLAlertReason[] =
        reason === "expired" || reason === "missing" ? ["expired", "missing"] : reasonsSharingIncident(reason);
    if (hasUnresolvedAlert(db, alertConfig.id, entry.id, coveredBy)) return;

    for (const target of alertTargets(db, alertConfig)) {
        recordAlertFired(db, {
            alert_config_id:   alertConfig.id,
            contract_entry_id: entry.id,
            fired_at_ledger:   ledger,
            ttl_at_fire:       remainingTTL,
            channel_type:      target.channel_type,
            channel_target:    target.channel_target,
            reason,
        });
    }
    result.thresholdsCrossed++;

    logger.warn(
        `Alert fired (${reason}) — contract: ${entry.contract_id}, ` +
        `entry: ${entry.entry_key_xdr}, ` +
        `remainingTTL: ${remainingTTL}, ` +
        `threshold: ${alertConfig.threshold_ledgers}`,
    );
}

/**
 * Watch the code a contract runs now. Open alerts about its earlier code are
 * closed first: an incident tool knows them by that code's key.
 */
export function followUpgrade(
    db: Database.Database,
    contract: Contract,
    wasmHash: string,
    wasmKeyXdr: string,
    ledger: number,
): { changed: boolean; notified: Promise<unknown> } {
    const stale = getEntriesForContract(db, contract.id)
        .filter(e => e.entry_type === "wasm" && e.entry_key_xdr !== wasmKeyXdr);
    const notices = stale.flatMap(entry => getAlertConfigsForContract(db, contract.id).map(alertConfig => resolveAndNotify({
        db, alertConfig, contract, entry, ledger,
        remainingTTL: entry.live_until_ledger ? entry.live_until_ledger - ledger : 0,
    })));
    return { changed: followContractWasm(db, contract.id, wasmHash, wasmKeyXdr), notified: Promise.all(notices) };
}

/**
 * Close a config's open alerts for an entry and tell each of its targets once.
 * The returned promise settles when the targets have been tried.
 */
async function resolveAndNotify(opts: {
    db: Database.Database;
    alertConfig: AlertConfig;
    contract: Contract;
    entry: ContractEntry;
    remainingTTL: number;
    ledger: number;
    result?: MonitorCycleResult;
    reasons?: TTLAlertReason[];
}): Promise<void> {
    const { db, alertConfig, contract, entry, remainingTTL, ledger, result, reasons } = opts;
    if (resolveAlerts(db, entry.id, alertConfig.id, reasons) === 0) return;

    if (result) result.alertsResolved++;
    logger.info(
        `Alert resolved — contract: ${contract.id}, ` +
        `entry: ${entry.entry_key_xdr}, ` +
        `remainingTTL: ${remainingTTL}, ` +
        `threshold: ${alertConfig.threshold_ledgers}`,
    );

    const event = buildAlertEvent({
        type: "alert_resolved",
        reason: reasons?.[0],
        contractId: contract.id,
        contractName: contract.name,
        network: contract.network,
        entryKeyXdr: entry.entry_key_xdr,
        entryType: entry.entry_type,
        entryLabel: entry.label,
        configuredLedgers: alertConfig.threshold_ledgers,
        remainingTTL,
        firedAtLedger: ledger,
    });

    await Promise.all(alertTargets(db, alertConfig).map(target =>
        // Best-effort — log failures so they're visible, but don't block.
        deliverSingleAlert(
            target.channel_type,
            target.channel_target,
            event,
            alertConfig.webhook_secret,
        ).catch((err: unknown) => {
            logger.warn(
                `Resolution notification failed for config ${alertConfig.id} target ${target.channel_type}:${target.channel_target}: ${err instanceof Error ? err.message : String(err)}`,
            );
        }),
    ));
}

/**
 * Alert when a contract has gone too long without a successful check. Uses one
 * entry to stand for the contract, so an outage sends one alert per config.
 */
function alertIfUnchecked(db: Database.Database, contract: Contract, result: MonitorCycleResult): void {
    const entries = getEntriesForContract(db, contract.id);
    const entry = entries.find(e => e.entry_type === "instance") ?? entries[0];
    if (!entry) return;

    // SQLite stores these as UTC without a zone.
    const lastCheckedAt = new Date(`${entry.last_checked_at ?? entry.first_seen_at}Z`).getTime();
    if (Date.now() - lastCheckedAt < UNCHECKED_ALERT_AFTER_MS) return;

    const ledger = contract.last_checked_ledger ?? 0;
    const lastKnownTTL = entry.live_until_ledger ? entry.live_until_ledger - ledger : 0;
    for (const alertConfig of getAlertConfigsForContract(db, contract.id)) {
        fireAlert(db, alertConfig, entry, "unchecked", lastKnownTTL, ledger, result);
    }
}

function alertTargets(
    db: Database.Database,
    config: AlertConfig,
): { channel_type: string; channel_target: string }[] {
    return [
        { channel_type: config.channel_type, channel_target: config.channel_target },
        ...getAlertConfigTargets(db, config.id),
    ];
}

/**
 * Approximate a wall-clock ISO-8601 timestamp for a future ledger.
 */
function approximateLedgerTimestamp(targetLedger: number, currentLedger: number): string {
    return new Date(Date.now() + ledgersToMilliseconds(targetLedger - currentLedger)).toISOString();
}
