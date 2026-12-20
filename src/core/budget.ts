import Database from "better-sqlite3";
import { addBudgetSpent, getBudget, upsertBudget, type Budget } from "../db/budget.js";

export interface SpendProgress {
    limit: number;
    spend: number;
    percentage: number;
}

/** Budgets run per calendar month (UTC), e.g. "2026-12". */
export function currentBillingCycle(): string {
    return new Date().toISOString().slice(0, 7);
}

export function setContractBudget(db: Database.Database, contractId: string, limit: number): void {
    db.prepare(`
        INSERT INTO contract_budgets (contract_id, monthly_limit_xlm, updated_at)
        VALUES (?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(contract_id) DO UPDATE SET
            monthly_limit_xlm = excluded.monthly_limit_xlm,
            updated_at = CURRENT_TIMESTAMP
    `).run(contractId, limit);
}

export function getContractBudget(db: Database.Database, contractId: string): number | null {
    const row = db.prepare(`
        SELECT monthly_limit_xlm FROM contract_budgets WHERE contract_id = ?
    `).get(contractId) as { monthly_limit_xlm: number } | undefined;

    return row ? row.monthly_limit_xlm : null;
}

/**
 * The budget that applies to a contract this month, or undefined without one.
 *
 * `contract_budgets` holds the recurring limit (`budget set`) and `budgets` the
 * spend per month. This is the single place that joins them, so enforcement,
 * `budget status` and the metrics cannot disagree. The month's row is created on
 * first use, counting extensions already recorded this month.
 */
export function getCycleBudget(db: Database.Database, contractId: string): Budget | undefined {
    const billingCycle = currentBillingCycle();

    return db.transaction(() => {
        const limit = getContractBudget(db, contractId);
        const current = getBudget(db, contractId, billingCycle);
        if (limit === null || current?.limit_xlm === limit) return current;

        let spent: number | undefined;
        if (!current) {
            const row = db.prepare(`
                SELECT COALESCE(SUM(cost_xlm), 0) AS spent FROM extension_history
                WHERE contract_id = ? AND executed_at >= ?
            `).get(contractId, `${billingCycle}-01`) as { spent: number };
            spent = row.spent;
        }
        upsertBudget(db, { contract_id: contractId, billing_cycle: billingCycle, limit_xlm: limit, spent_xlm: spent });
        return getBudget(db, contractId, billingCycle);
    })();
}

/**
 * Run an operation that pays a fee outside the daemon (a manual extension or
 * restore) and count that fee against whatever budget covers the contract: its
 * shared pool, or else its own. When the result was never seen, count the most it
 * can have cost rather than under-count spending.
 */
export async function trackSpend<T extends { feeCharged?: number; outcomeUnknown?: boolean; estimatedFee?: number }>(
    db: Database.Database,
    contractId: string,
    operation: () => Promise<T>,
): Promise<T> {
    // Open this month's row first: it is seeded from extension history, which
    // must not already contain the operation being counted.
    getCycleBudget(db, contractId);

    const result = await operation();
    const fee = result.feeCharged ?? (result.outcomeUnknown ? result.estimatedFee : undefined);
    if (fee) {
        const billingCycle = currentBillingCycle();
        const xlm = fee / 10_000_000;

        const pooled = db.prepare(`
            UPDATE shared_budget_pools
            SET spent_xlm = CASE WHEN billing_cycle = @billingCycle THEN spent_xlm + @xlm ELSE @xlm END,
                billing_cycle = @billingCycle,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = (SELECT pool_id FROM shared_budget_pool_contracts WHERE contract_id = @contractId)
        `).run({ billingCycle, xlm, contractId });

        if (pooled.changes === 0) addBudgetSpent(db, contractId, billingCycle, xlm);
    }
    return result;
}

export function getMonthlySpendProgress(db: Database.Database, contractId: string): SpendProgress | null {
    const budget = getCycleBudget(db, contractId);
    if (!budget) return null;

    const { limit_xlm: limit, spent_xlm: spend } = budget;
    return {
        limit,
        spend,
        percentage: limit > 0 ? (spend / limit) * 100 : 0,
    };
}
