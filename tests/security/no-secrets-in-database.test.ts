import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Keypair } from "@stellar/stellar-sdk";
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { exportDatabase, importDatabase } from "../../src/db/backup.js";
import { closeDatabase, getDatabase, getDatabaseForTesting } from "../../src/db/database.js";
import { getExtensionPolicy, insertContract, upsertChannelAccount, upsertExtensionPolicy } from "../../src/db/repositories.js";
import { describeKeySource } from "../../src/utils/keySource.js";

const keypair = Keypair.random();
const SECRET = keypair.secret();
const policy = { contract_id: "C1", target_ttl_ledgers: 100000, extend_when_below_ledgers: 20000 };

/** Reproduce rows as written by versions that stored the key verbatim. */
function seedLegacySecret(db: Database.Database): void {
    insertContract(db, { id: "C1", network: "testnet" });
    upsertExtensionPolicy(db, { ...policy, keypair_source: "env:KEY" });
    upsertChannelAccount(db, { public_key: "GCHANNEL", keypair_source: "env:KEY", network: "testnet" });
    for (const table of ["extension_policies", "guard_policy_history", "channel_accounts"]) {
        db.prepare(`UPDATE ${table} SET keypair_source = ?`).run(SECRET);
    }
}

describe("raw secrets never reach the database", () => {
    it.each([SECRET, `env:${SECRET}`, "not-a-reference", "env:"])("rejects an unsafe key source (case %#)", (source) => {
        const db = getDatabaseForTesting();
        insertContract(db, { id: "C1", network: "testnet" });

        for (const write of [
            () => upsertExtensionPolicy(db, { ...policy, keypair_source: source }),
            () => upsertChannelAccount(db, { public_key: "G1", keypair_source: source, network: "testnet" }),
        ]) {
            expect(write).toThrow(/Refusing to store keypair_source/);
            expect(write).not.toThrow(SECRET);
        }
        expect(getExtensionPolicy(db, "C1")).toBeUndefined();
    });

    it("never echoes key material when describing a source", () => {
        expect(describeKeySource(SECRET)).not.toContain(SECRET);
        expect(describeKeySource(`env:${SECRET}`)).not.toContain(SECRET);
        expect(describeKeySource("env:KEY")).toBe("env:KEY");
    });
});

describe("secrets stored by earlier versions", () => {
    let dir: string;
    let stderr: ReturnType<typeof vi.spyOn>;
    const output = () => stderr.mock.calls.flat().join("\n");

    beforeEach(() => {
        closeDatabase();
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "sorokeep-secrets-"));
        stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    });

    afterEach(() => {
        closeDatabase();
        vi.restoreAllMocks();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it("are erased from the database files on open, and the operator is told once", () => {
        const file = path.join(dir, "sorokeep.db");
        const onDisk = () => fs.readdirSync(dir).some((f) => fs.readFileSync(path.join(dir, f)).includes(SECRET));

        seedLegacySecret(getDatabase(file));
        expect(onDisk()).toBe(true);
        closeDatabase();

        const db = getDatabase(file);
        expect(onDisk()).toBe(false);
        expect(getExtensionPolicy(db, "C1")).toMatchObject({
            enabled: 1,
            keypair_source: null,
            keypair_public: keypair.publicKey(),
        });
        expect(output()).toContain("removed a raw Stellar secret key from 3 row(s)");
        expect(output()).toContain(keypair.publicKey());
        expect(output()).not.toContain(SECRET);

        closeDatabase();
        stderr.mockClear();
        getDatabase(file);
        expect(stderr).not.toHaveBeenCalled();
    });

    it("are removed when restoring an old backup", () => {
        const source = getDatabaseForTesting();
        seedLegacySecret(source);
        const target = getDatabaseForTesting();

        importDatabase(target, exportDatabase(source));

        expect(JSON.stringify(exportDatabase(target))).not.toContain(SECRET);
        expect(output()).toContain("SECURITY");
    });
});
