import { xdr } from "@stellar/stellar-sdk";

/** Ledger key (base64 XDR) of a contract's WASM code, or null for a malformed hash. */
export function wasmCodeKeyXdr(wasmHashHex: string): string | null {
    if (!/^[0-9a-f]{64}$/i.test(wasmHashHex)) return null;
    return xdr.LedgerKey.contractCode(
        new xdr.LedgerKeyContractCode({ hash: Buffer.from(wasmHashHex, "hex") }),
    ).toXDR("base64");
}
