import { AVG_LEDGER_CLOSE_SECONDS } from "../utils/ledger.js";

/**
 * Predictive TTL extension scheduling (issue #492).
 *
 * An entry's live-until ledger only moves when it is extended, so the moment
 * its TTL reaches a threshold is known exactly and needs no history.
 */

/** The ledger at which an entry's remaining TTL reaches the threshold. */
export function projectCrossingLedger(liveUntilLedger: number, thresholdLedgers: number): number {
    return Math.max(0, liveUntilLedger - thresholdLedgers);
}

/** How many ledgers close between two daemon cycles. */
export function ledgersPerInterval(intervalMs: number): number {
    return Math.ceil(intervalMs / (AVG_LEDGER_CLOSE_SECONDS * 1000));
}

/**
 * How many ledgers before the threshold an entry is extended.
 *
 * Capped at half of what an extension adds above the threshold. Without the
 * cap, looking far ahead would extend an entry again straight after extending
 * it, paying a fee each time for almost nothing.
 */
export function predictiveLeadLedgers(
    cycles: number,
    ledgersPerCycle: number,
    policy: { target_ttl_ledgers: number; extend_when_below_ledgers: number },
): number {
    const gain = policy.target_ttl_ledgers - policy.extend_when_below_ledgers;
    return Math.max(0, Math.min(cycles * ledgersPerCycle, Math.floor(gain / 2)));
}
