import type Database from "better-sqlite3";
import { Keypair } from "@stellar/stellar-sdk";
import { containsRawSecret } from "../utils/keySource.js";

/** Every table with a `keypair_source` column. Keep in step with schema.sql. */
const KEY_SOURCE_TABLES = ["extension_policies", "guard_policy_history", "channel_accounts"] as const;

/** Columns that identify the signing account, where the table lets us backfill it. */
const PUBLIC_KEY_COLUMN: Partial<Record<(typeof KEY_SOURCE_TABLES)[number], string>> = {
    extension_policies: "keypair_public",
    guard_policy_history: "keypair_public",
};

export interface StoredSecretCleanup {
    /** Number of rows a raw secret was removed from. */
    rowsCleaned: number;
    /** Public keys of the exposed accounts, so the operator knows what to rotate. */
    publicKeys: string[];
    /** False when old copies may remain in the database file's free pages or WAL. */
    fileCompacted: boolean;
}

function derivePublicKey(source: string): string | null {
    try {
        const secret = source.match(/S[A-Z2-7]{55}/)?.[0] ?? "";
        return Keypair.fromSecret(secret).publicKey();
    } catch {
        return null;
    }
}

/**
 * Remove raw secret keys that earlier versions wrote to `keypair_source`
 * (`guard --tag --keypair S...` stored the key verbatim).
 *
 * Policies stay enabled: the daemon then reports an unresolvable key on every
 * cycle, which is louder than silently switching extension off.
 */
export function removeStoredSecrets(db: Database.Database): StoredSecretCleanup {
    const exposed = KEY_SOURCE_TABLES.flatMap((table) =>
        (db.prepare(`SELECT id, keypair_source FROM ${table} WHERE keypair_source IS NOT NULL`).all() as {
            id: number;
            keypair_source: string;
        }[])
            .filter((row) => containsRawSecret(row.keypair_source))
            .map((row) => ({ table, id: row.id, publicKey: derivePublicKey(row.keypair_source) })),
    );

    if (exposed.length === 0) {
        return { rowsCleaned: 0, publicKeys: [], fileCompacted: true };
    }

    // Overwrite the freed bytes with zeros instead of only unlinking them.
    db.pragma("secure_delete = ON");

    db.transaction(() => {
        for (const { table, id, publicKey } of exposed) {
            const column = PUBLIC_KEY_COLUMN[table];
            if (column) {
                db.prepare(
                    `UPDATE ${table} SET keypair_source = NULL, ${column} = COALESCE(${column}, ?) WHERE id = ?`,
                ).run(publicKey, id);
            } else {
                db.prepare(`UPDATE ${table} SET keypair_source = NULL WHERE id = ?`).run(id);
            }
        }
    })();

    return {
        rowsCleaned: exposed.length,
        publicKeys: [...new Set(exposed.map((e) => e.publicKey).filter((k): k is string => k !== null))],
        fileCompacted: compact(db),
    };
}

/** Rewrite the file and truncate the WAL, so no earlier copy of a key survives on disk. */
function compact(db: Database.Database): boolean {
    try {
        db.exec("VACUUM");
        const [checkpoint] = db.pragma("wal_checkpoint(TRUNCATE)") as { busy: number }[];
        return checkpoint?.busy === 0;
    } catch {
        // Another process holds the database open. The rows themselves are clean.
        return false;
    }
}

/** Printed to stderr: the logger writes to stdout, which would corrupt --json and MCP output. */
export function reportStoredSecretCleanup(result: StoredSecretCleanup): void {
    if (result.rowsCleaned === 0) return;

    const accounts = result.publicKeys.length > 0 ? result.publicKeys.join(", ") : "unknown";
    console.error(
        `SECURITY: removed a raw Stellar secret key from ${result.rowsCleaned} row(s) in the sorokeep database.\n` +
        `  Affected account(s): ${accounts}\n` +
        "  Treat these keys as exposed, including in any copy or backup of the database: move the funds and rotate them.\n" +
        "  Auto-extension cannot sign for the affected contracts until you re-run\n" +
        "  'sorokeep guard <contractId> --auto-extend --keypair-env <VAR>' (or --keypair-vault).",
    );
    if (!result.fileCompacted) {
        console.error(
            "  Old copies may remain in the database file because another process is using it.\n" +
            "  Stop every sorokeep process, then run 'sorokeep db vacuum'.",
        );
    }
}
