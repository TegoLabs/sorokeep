import { formatTimeToCloseLedger } from "../utils/formatting.js";

export type AlertSeverity = "critical" | "warning" | "info";
export type AlertEventType = "threshold_crossed" | "alert_resolved" | "resource_alert" | "state_changed" | "budget_exhausted";

/**
 * Why a TTL alert fired:
 * - `low_ttl`   remaining TTL is below the configured threshold
 * - `expired`   TTL ran out; the entry is archived, or deleted if temporary
 * - `missing`   the network does not return the entry although its TTL should still be running
 * - `unchecked` the entry could not be checked, so its state is unknown
 */
export type TTLAlertReason = "low_ttl" | "expired" | "missing" | "unchecked";

export interface TTLAlertEvent {
    type: "threshold_crossed" | "alert_resolved";
    /** Why it fired. On a resolution, what has been resolved. */
    reason: TTLAlertReason;
    severity: AlertSeverity;
    contractId: string;
    contractName: string | null;
    network: string;
    entry: {
        keyXdr: string;
        type: string;
        label: string | null;
    };
    threshold: {
        /** The ledger count configured in the alert_config. */
        configuredLedgers: number;
        /** Remaining TTL at the moment the alert fired. */
        currentRemainingLedgers: number;
        /** Human-readable time estimate, e.g. "~6h 25m". */
        approximateTimeRemaining: string;
    };
    /** Ledger sequence number at the time of detection. */
    firedAtLedger: number;
    /** ISO 8601 timestamp. */
    timestamp: string;
}

export interface ResourceAlertEvent {
    type: "resource_alert";
    severity: AlertSeverity;
    contractId: string;
    contractName: string | null;
    network: string;
    resource: {
        type: "cpu" | "memory";
        /** Current usage (in instructions or bytes). */
        currentUsage: number;
        /** Configured limit (in instructions or bytes). */
        limit: number;
        /** Usage as a percentage of limit. */
        usagePercent: number;
    };
    /** Human-readable message about the resource usage. */
    message: string;
    /** Ledger sequence number at the time of detection (if available). */
    firedAtLedger?: number;
    /** ISO 8601 timestamp. */
    timestamp: string;
}

export interface StateChangeAlertEvent {
    type: "state_changed";
    severity: AlertSeverity;
    contractId: string;
    contractName: string | null;
    network: string;
    entry: {
        keyXdr: string;
        type: string;
        label: string | null;
    };
    diff: {
        diffType: "created" | "updated" | "deleted";
        oldValueXdr: string | null;
        newValueXdr: string | null;
    };
    /** Ledger sequence number at the time of detection. */
    detectedAtLedger: number;
    /** ISO 8601 timestamp. */
    timestamp: string;
}

export interface BudgetExhaustedAlertEvent {
    type: "budget_exhausted";
    severity: "critical";
    contractId: string;
    contractName: string | null;
    network: string;
    budget: {
        /** Billing cycle in YYYY-MM format. */
        billingCycle: string;
        /** Configured monthly limit in XLM. */
        limitXlm: number;
        /** Amount already spent this cycle in XLM. */
        spentXlm: number;
        /** Estimated fee of the blocked extension in XLM. */
        estimatedFeeXlm: number;
    };
    /** Human-readable summary of why the extension was blocked. */
    message: string;
    /** ISO 8601 timestamp. */
    timestamp: string;
}

export type AlertEvent = TTLAlertEvent | ResourceAlertEvent | StateChangeAlertEvent | BudgetExhaustedAlertEvent;

export interface AlertChannel {
    send(target: string, event: AlertEvent, secret?: string | null): Promise<void>;
}

export function computeSeverity(remainingTTL: number, thresholdLedgers: number, isResolution: boolean): AlertSeverity {
    if (isResolution) return "info";
    if (remainingTTL <= 0) return "critical";
    if (remainingTTL < thresholdLedgers * 0.25) return "critical";
    return "warning";
}

export function computeResourceSeverity(usagePercent: number): AlertSeverity {
    if (usagePercent >= 95) return "critical";
    if (usagePercent >= 80) return "warning";
    return "info";
}

/** Short title for a TTL alert, shared by every channel. */
export function ttlAlertTitle(event: { severity: AlertSeverity; reason?: TTLAlertReason }): string {
    switch (event.reason) {
        case "expired": return "TTL EXPIRED";
        case "missing": return "Entry NOT FOUND";
        case "unchecked": return "TTL NOT CHECKED";
        default: return `TTL ${event.severity === "critical" ? "CRITICAL" : "Warning"}`;
    }
}

/** One-sentence description of a TTL alert, for channels that show only a summary. */
export function ttlAlertSummary(event: TTLAlertEvent): string {
    const contract = event.contractName ?? event.contractId;
    const entry = event.entry.label ?? event.entry.type;
    if (event.type === "alert_resolved") {
        return event.reason === "unchecked"
            ? `Sorokeep alert resolved: ${contract} is being checked again.`
            : `Sorokeep alert resolved: ${contract} has recovered above threshold.`;
    }
    switch (event.reason) {
        case "expired": return `Sorokeep alert: ${contract} entry "${entry}" has expired.`;
        case "missing": return `Sorokeep alert: ${contract} entry "${entry}" was not found on the network.`;
        case "unchecked": return `Sorokeep alert: ${contract} could not be checked, so its TTLs are unknown.`;
        default: return `Sorokeep alert: ${contract} has crossed the TTL threshold (${event.threshold.currentRemainingLedgers} ledgers remaining).`;
    }
}

/** The reasons whose alerts share one incident, and so one ttlAlertDedupKey. */
export function reasonsSharingIncident(reason: TTLAlertReason): TTLAlertReason[] {
    return reason === "unchecked" ? ["unchecked"] : ["low_ttl", "expired", "missing"];
}

/**
 * Identity of a TTL alert, so an incident tool updates one incident. Monitoring
 * outages get their own: they recover independently of the TTL.
 */
export function ttlAlertDedupKey(event: TTLAlertEvent): string {
    const entryKey = event.entry.keyXdr || event.entry.type;
    const suffix = event.reason === "unchecked" ? ":unchecked" : "";
    return `sorokeep:${event.network}:${event.contractId}:${entryKey}:${event.threshold.configuredLedgers}${suffix}`;
}

function describeTimeRemaining(reason: TTLAlertReason, entryType: string, remainingTTL: number): string {
    switch (reason) {
        case "expired": return entryType === "temporary" ? "Expired and deleted" : "Expired, restore needed";
        case "missing": return "Not found on the network";
        case "unchecked": return "Unknown, the last check failed";
        default: return formatTimeToCloseLedger(remainingTTL);
    }
}

export function buildAlertEvent(opts: {
    type: "threshold_crossed" | "alert_resolved";
    /** Defaults to `low_ttl`. */
    reason?: TTLAlertReason;
    contractId: string;
    contractName: string | null;
    network: string;
    entryKeyXdr: string;
    entryType: string;
    entryLabel: string | null;
    configuredLedgers: number;
    remainingTTL: number;
    firedAtLedger: number;
}): TTLAlertEvent {
    const reason = opts.reason ?? "low_ttl";
    const isResolution = opts.type === "alert_resolved";
    return {
        type: opts.type,
        reason,
        severity: reason === "low_ttl" || isResolution
            ? computeSeverity(opts.remainingTTL, opts.configuredLedgers, isResolution)
            : "critical",
        contractId: opts.contractId,
        contractName: opts.contractName,
        network: opts.network,
        entry: {
            keyXdr: opts.entryKeyXdr,
            type: opts.entryType,
            label: opts.entryLabel,
        },
        threshold: {
            configuredLedgers: opts.configuredLedgers,
            currentRemainingLedgers: opts.remainingTTL,
            approximateTimeRemaining: isResolution
                ? formatTimeToCloseLedger(opts.remainingTTL)
                : describeTimeRemaining(reason, opts.entryType, opts.remainingTTL),
        },
        firedAtLedger: opts.firedAtLedger,
        timestamp: new Date().toISOString(),
    };
}

export function buildResourceAlertEvent(opts: {
    contractId: string;
    contractName: string | null;
    network: string;
    resourceType: "cpu" | "memory";
    currentUsage: number;
    limit: number;
    usagePercent: number;
    firedAtLedger?: number;
}): ResourceAlertEvent {
    const resourceLabel = opts.resourceType === "cpu" ? "CPU" : "Memory";
    const usageUnit = opts.resourceType === "cpu" ? "instructions" : "bytes";
    
    let message = `${resourceLabel} usage is at ${opts.usagePercent}% of limit`;
    if (opts.usagePercent > 100) {
        message = `${resourceLabel} usage exceeds limit: ${opts.currentUsage} ${usageUnit} / ${opts.limit} ${usageUnit}`;
    }

    return {
        type: "resource_alert",
        severity: computeResourceSeverity(opts.usagePercent),
        contractId: opts.contractId,
        contractName: opts.contractName,
        network: opts.network,
        resource: {
            type: opts.resourceType,
            currentUsage: opts.currentUsage,
            limit: opts.limit,
            usagePercent: opts.usagePercent,
        },
        message,
        firedAtLedger: opts.firedAtLedger,
        timestamp: new Date().toISOString(),
    };
}

/**
 * Build a state-change AlertEvent from raw data.
 */
export function buildStateChangeAlertEvent(opts: {
    contractId: string;
    contractName: string | null;
    network: string;
    entryKeyXdr: string;
    entryType: string;
    entryLabel: string | null;
    diffType: "created" | "updated" | "deleted";
    oldValueXdr: string | null;
    newValueXdr: string | null;
    detectedAtLedger: number;
}): StateChangeAlertEvent {
    return {
        type: "state_changed",
        severity: "info",
        contractId: opts.contractId,
        contractName: opts.contractName,
        network: opts.network,
        entry: {
            keyXdr: opts.entryKeyXdr,
            type: opts.entryType,
            label: opts.entryLabel,
        },
        diff: {
            diffType: opts.diffType,
            oldValueXdr: opts.oldValueXdr,
            newValueXdr: opts.newValueXdr,
        },
        detectedAtLedger: opts.detectedAtLedger,
        timestamp: new Date().toISOString(),
    };
}

/**
 * Build a budget-exhausted AlertEvent from raw data.
 * Fired when a contract's projected spend would exceed its configured monthly limit,
 * blocking an auto-extension transaction.
 */
export function buildBudgetExhaustedAlertEvent(opts: {
    contractId: string;
    contractName: string | null;
    network: string;
    billingCycle: string;
    limitXlm: number;
    spentXlm: number;
    estimatedFeeXlm: number;
}): BudgetExhaustedAlertEvent {
    const remaining = opts.limitXlm - opts.spentXlm;
    return {
        type: "budget_exhausted",
        severity: "critical",
        contractId: opts.contractId,
        contractName: opts.contractName,
        network: opts.network,
        budget: {
            billingCycle: opts.billingCycle,
            limitXlm: opts.limitXlm,
            spentXlm: opts.spentXlm,
            estimatedFeeXlm: opts.estimatedFeeXlm,
        },
        message:
            `Auto-extension blocked: estimated fee ${opts.estimatedFeeXlm.toFixed(7)} XLM ` +
            `exceeds remaining budget ${remaining.toFixed(7)} XLM ` +
            `(limit: ${opts.limitXlm.toFixed(7)} XLM, spent: ${opts.spentXlm.toFixed(7)} XLM).`,
        timestamp: new Date().toISOString(),
    };
}
