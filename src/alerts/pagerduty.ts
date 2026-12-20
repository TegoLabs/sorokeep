/* eslint-disable @typescript-eslint/no-unused-vars */
import { ttlAlertDedupKey, ttlAlertSummary } from "./types.js";
import type { AlertEvent } from "./types.js";
import { getLogger } from "../logging/index.js";
import { renderAlertTemplate } from "./templates.js";
import { getStellarExpertContractUrl } from "./links.js";

const logger = getLogger().child({ component: "PagerDutyHandler" });
const PAGERDUTY_EVENTS_URL = "https://events.pagerduty.com/v2/enqueue";
const TIMEOUT_MS = 10_000;

type PagerDutySeverity = "critical" | "error" | "warning" | "info";

function mapSeverity(event: AlertEvent): PagerDutySeverity {
    if (event.type === "alert_resolved") return "info";
    return event.severity === "critical" ? "critical" : "warning";
}

function buildDedupKey(event: AlertEvent): string {
    if (event.type === "resource_alert") {
        return `sorokeep:${event.network}:${event.contractId}:resource:${event.resource.type}`;
    }
    if (event.type === "state_changed") {
        return `sorokeep:${event.network}:${event.contractId}:state:${event.entry.keyXdr}:${event.diff.diffType}`;
    }
    if (event.type === "budget_exhausted") {
        return `sorokeep:${event.network}:${event.contractId}:budget:${event.budget.billingCycle}`;
    }
    return ttlAlertDedupKey(event);
}

function buildSummary(event: AlertEvent): string {
    const contractDisplay = event.contractName ?? event.contractId;

    if (event.type === "resource_alert") {
        const resourceLabel = event.resource.type === "cpu" ? "CPU" : "Memory";
        return `Sorokeep alert: ${contractDisplay} is consuming too much ${resourceLabel} (${event.resource.usagePercent}% used).`;
    }

    if (event.type === "threshold_crossed") {
        return ttlAlertSummary(event);
    }

    if (event.type === "state_changed") {
        const diffLabel = event.diff.diffType.charAt(0).toUpperCase() + event.diff.diffType.slice(1);
        return `Sorokeep alert: ${contractDisplay} state ${event.diff.diffType} detected for entry ${event.entry.label ?? event.entry.type}.`;
    }

    if (event.type === "budget_exhausted") {
        return event.message;
    }

    return ttlAlertSummary(event);
}

function buildCustomDetails(event: AlertEvent): Record<string, unknown> {
    if (event.type === "resource_alert") {
        return {
            contractId: event.contractId,
            contractName: event.contractName,
            network: event.network,
            resourceType: event.resource.type,
            usagePercent: event.resource.usagePercent,
            currentUsage: event.resource.currentUsage,
            limit: event.resource.limit,
            firedAtLedger: event.firedAtLedger,
            timestamp: event.timestamp,
        };
    }
    if (event.type === "state_changed") {
        return {
            contractId: event.contractId,
            contractName: event.contractName,
            network: event.network,
            entryKeyXdr: event.entry.keyXdr,
            entryType: event.entry.type,
            entryLabel: event.entry.label,
            diffType: event.diff.diffType,
            oldValueXdr: event.diff.oldValueXdr,
            newValueXdr: event.diff.newValueXdr,
            detectedAtLedger: event.detectedAtLedger,
            timestamp: event.timestamp,
        };
    }
    if (event.type === "budget_exhausted") {
        return {
            contractId: event.contractId,
            contractName: event.contractName,
            network: event.network,
            billingCycle: event.budget.billingCycle,
            limitXlm: event.budget.limitXlm,
            spentXlm: event.budget.spentXlm,
            estimatedFeeXlm: event.budget.estimatedFeeXlm,
            timestamp: event.timestamp,
        };
    }
    return {
        contractId: event.contractId,
        contractName: event.contractName,
        network: event.network,
        entryKeyXdr: event.entry.keyXdr,
        entryType: event.entry.type,
        entryLabel: event.entry.label,
        currentRemainingLedgers: event.threshold.currentRemainingLedgers,
        configuredLedgers: event.threshold.configuredLedgers,
        approximateTimeRemaining: event.threshold.approximateTimeRemaining,
        reason: event.reason,
        firedAtLedger: event.firedAtLedger,
        timestamp: event.timestamp,
    };
}

function buildLinks(event: AlertEvent): Array<{ href: string; text: string }> | undefined {
    const url = getStellarExpertContractUrl(event);
    return url ? [{ href: url, text: "View on Stellar.expert" }] : undefined;
}

function buildPayload(event: AlertEvent): unknown {
    return {
        routing_key: "",
        event_action: event.type === "threshold_crossed" || event.type === "resource_alert" || event.type === "state_changed" || event.type === "budget_exhausted" ? "trigger" : "resolve",
        dedup_key: buildDedupKey(event),
        links: buildLinks(event),
        payload: {
            summary: buildSummary(event),
            source: event.contractId,
            severity: mapSeverity(event),
            component: event.type === "resource_alert" ? "resource_monitor" : event.type === "state_changed" ? "state_monitor" : event.type === "budget_exhausted" ? "budget_monitor" : (event.entry.label ?? event.entry.type),
            group: event.network,
            class: event.type === "resource_alert" ? `resource:${event.resource.type}` : event.type === "state_changed" ? `state:${event.diff.diffType}` : event.type === "budget_exhausted" ? `budget:${event.budget.billingCycle}` : `threshold:${event.threshold.configuredLedgers}`,
            custom_details: buildCustomDetails(event),
        },
    };
}

export class PagerDutyChannel {
    #routingKey: string;

    constructor(routingKey: string) {
        if (!routingKey || routingKey.trim() === "") {
            throw new Error("PagerDuty routing key is required.");
        }
        this.#routingKey = routingKey;
    }

    public async send(event: AlertEvent): Promise<void> {
        logger.debug(`Sending PagerDuty event: ${event.type}`, { contractId: event.contractId });

        const customMessage = renderAlertTemplate("pagerduty", event);
        const payload = buildPayload(event) as Record<string, unknown>;
        payload.routing_key = this.#routingKey;

        if (customMessage !== null) {
            try {
                const parsed = JSON.parse(customMessage);
                if (parsed && typeof parsed === "object") {
                    if (parsed.payload && typeof parsed.payload === "object") {
                        payload.payload = {
                            ...(payload.payload as Record<string, unknown>),
                            ...parsed.payload,
                        };
                    }
                    if (parsed.routing_key) payload.routing_key = parsed.routing_key;
                    if (parsed.event_action) payload.event_action = parsed.event_action;
                    if (parsed.dedup_key) payload.dedup_key = parsed.dedup_key;

                    for (const key of Object.keys(parsed)) {
                        if (key !== "payload" && key !== "routing_key" && key !== "event_action" && key !== "dedup_key") {
                            payload[key] = parsed[key];
                        }
                    }
                } else {
                    const innerPayload = payload.payload as Record<string, unknown>;
                    innerPayload.summary = customMessage;
                }
            } catch {
                const innerPayload = payload.payload as Record<string, unknown>;
                innerPayload.summary = customMessage;
            }
        }

        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);

        let response: Response;
        try {
            response = await fetch(PAGERDUTY_EVENTS_URL, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                },
                body: JSON.stringify(payload),
                signal: controller.signal,
            });
        } finally {
            clearTimeout(timeout);
        }

        if (!response.ok) {
            throw new Error(`PagerDuty API request failed: HTTP ${response.status}`);
        }

        logger.debug(`PagerDuty event delivered successfully: ${event.type}`);
    }
}

export async function sendPagerDutyAlert(routingKey: string, event: AlertEvent): Promise<void> {
    const channel = new PagerDutyChannel(routingKey);
    await channel.send(event);
}
