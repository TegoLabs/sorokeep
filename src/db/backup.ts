import type Database from "better-sqlite3";
import { removeStoredSecrets, reportStoredSecretCleanup } from "./storedSecrets.js";

/** Number of rows read per page for large tables, to avoid materializing an entire table in memory. */
const PAGE_SIZE = 1000;

/** Tables whose row counts can grow large enough to warrant paged reads. */
const PAGED_TABLES = new Set(["state_snapshots", "state_changes", "resource_usage_logs"]);

/**
 * Every table worth restoring, parents before the tables that reference them.
 * Columns are never listed: a hand-kept list silently dropped fee ceilings and
 * alert targets when those were added. tests/db/backup.test.ts fails if a table
 * in the schema is neither here nor in NOT_BACKED_UP.
 */
const EXPORT_TABLES = [
    "contracts",
    "channel_accounts",
    "contract_groups",
    "contract_entries",
    "extension_policies",
    "entry_type_policies",
    "guard_policy_history",
    "alert_configs",
    "alert_config_targets",
    "digest_configs",
    "resource_alert_configs",
    "cost_daily_snapshots",
    "budgets",
    "contract_budgets",
    "shared_budget_pools",
    "shared_budget_pool_contracts",
    "resource_usage_logs",
    "contract_group_members",
    "alerts_fired",
    "extension_history",
    "state_snapshots",
    "state_changes",
    "resource_alerts_fired",
] as const;

/** Bookkeeping, and TTL readings that nothing uses any more. */
export const NOT_BACKED_UP = ["schema_migrations", "ttl_samples"];

/** Absent from backups written before they were added to the export. */
const OPTIONAL_TABLES = new Set<string>([
    "entry_type_policies",
    "guard_policy_history",
    "alert_config_targets",
    "digest_configs",
    "shared_budget_pools",
    "shared_budget_pool_contracts",
]);

/**
 * Settings that belong to no contract. A backup that predates them says nothing
 * about them, so restoring it leaves the current ones alone.
 */
const KEPT_WHEN_ABSENT = new Set<string>(["digest_configs", "shared_budget_pools"]);

type Row = Record<string, unknown>;

export type DatabaseBackup = { schema_version?: number } & Record<(typeof EXPORT_TABLES)[number], Row[]>;

function getCurrentSchemaVersion(db: Database.Database): number {
    try {
        const row = db.prepare("SELECT MAX(version) as max_version FROM schema_migrations").get() as { max_version: number | null } | undefined;
        return row?.max_version ?? 0;
    } catch {
        return 0;
    }
}

export function exportDatabase(db: Database.Database): DatabaseBackup {
    const backup = { schema_version: getCurrentSchemaVersion(db) } as DatabaseBackup;
    for (const table of EXPORT_TABLES) {
        backup[table] = selectTable(db, table);
    }
    return backup;
}

export function isDatabaseEmpty(db: Database.Database): boolean {
    for (const table of EXPORT_TABLES) {
        try {
            const row = db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get();
            if (row) return false;
        } catch {
            // Table doesn't exist yet
        }
    }
    return true;
}

/** Restore a backup. Returns the non-empty tables it left alone because the backup predates them. */
export function importDatabase(db: Database.Database, backup: DatabaseBackup, options?: { mode?: "replace" | "merge" }): string[] {
    validateBackup(backup);
    const currentVersion = getCurrentSchemaVersion(db);

    if (backup.schema_version === undefined) {
        throw new Error("Invalid database backup: unknown schema version");
    }
    // Migrations only ever add, so an older backup restores with defaults for
    // whatever it predates. A newer one may hold settings this version would drop.
    if (backup.schema_version > currentVersion) {
        throw new Error(`Invalid database backup: schema version ${backup.schema_version} is newer than this version of sorokeep supports (${currentVersion}). Upgrade sorokeep first.`);
    }

    const transaction = db.transaction((payload: DatabaseBackup) => {
        if (options?.mode !== "merge") {
            for (const table of [...EXPORT_TABLES].reverse()) {
                if (payload[table] === undefined && KEPT_WHEN_ABSENT.has(table)) continue;
                db.prepare(`DELETE FROM ${table}`).run();
            }
        }

        for (const table of EXPORT_TABLES) {
            const known = (db.pragma(`table_info(${table})`) as { name: string }[]).map((column) => column.name);
            const insertCommand = options?.mode === "merge" ? "INSERT OR IGNORE" : "INSERT";

            for (const row of payload[table] ?? []) {
                // Columns the backup lacks are left out, so they take their defaults.
                const columns = known.filter((column) => Object.hasOwn(row, column));
                db.prepare(
                    `${insertCommand} INTO ${table} (${columns.map((column) => `"${column}"`).join(", ")}) ` +
                    `VALUES (${columns.map((column) => `@${column}`).join(", ")})`,
                ).run(row);
            }
        }
    });

    transaction(backup);

    // Backups taken by earlier versions can carry raw keys.
    reportStoredSecretCleanup(removeStoredSecrets(db));

    return [...KEPT_WHEN_ABSENT].filter((table) =>
        !Object.hasOwn(backup, table) && db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get() !== undefined);
}

function selectTable(db: Database.Database, table: (typeof EXPORT_TABLES)[number]): Record<string, unknown>[] {
    if (!PAGED_TABLES.has(table)) {
        return db.prepare(`SELECT * FROM ${table} ORDER BY rowid ASC`).all() as Record<string, unknown>[];
    }

    const rows: Record<string, unknown>[] = [];
    const statement = db.prepare(`SELECT * FROM ${table} ORDER BY rowid ASC LIMIT @limit OFFSET @offset`);
    for (let offset = 0; ; offset += PAGE_SIZE) {
        const page = statement.all({ limit: PAGE_SIZE, offset }) as Record<string, unknown>[];
        if (page.length === 0) break;
        rows.push(...page);
        if (page.length < PAGE_SIZE) break;
    }
    return rows;
}

function validateBackup(value: unknown): asserts value is DatabaseBackup {
    if (!value || typeof value !== "object") {
        throw new Error("Invalid database backup: expected an object");
    }

    for (const table of EXPORT_TABLES) {
        const rows = (value as Record<string, unknown>)[table];
        if (rows === undefined && OPTIONAL_TABLES.has(table)) continue;
        if (!Array.isArray(rows)) {
            throw new Error(`Invalid database backup: missing table '${table}'`);
        }
    }
}
