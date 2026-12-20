/** Matches a Stellar secret seed (StrKey "S..." form) anywhere in a string. */
const RAW_SECRET_PATTERN = /S[A-Z2-7]{55}/;

export function containsRawSecret(value: string | null | undefined): boolean {
    return !!value && RAW_SECRET_PATTERN.test(value);
}

/**
 * Guard every write of a `keypair_source` column: only references to a key
 * (`env:NAME`, `vault:path`) may be persisted, never key material.
 *
 * The rejected value is deliberately left out of the error message, since it
 * may be the secret itself.
 */
export function assertStorableKeySource(source: string | null | undefined): void {
    if (source === null || source === undefined) return;

    if (!/^(env|vault):./.test(source) || containsRawSecret(source)) {
        throw new Error(
            "Refusing to store keypair_source: it must be an env: or vault: reference, not a raw secret key",
        );
    }
}

/** Render a key source for messages and logs without ever echoing key material. */
export function describeKeySource(source: string): string {
    return /^(env|vault):/.test(source) && !containsRawSecret(source) ? source : "the supplied key (hidden)";
}
