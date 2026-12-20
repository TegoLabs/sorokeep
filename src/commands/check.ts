import { Command } from "commander";
import chalk from "chalk";
import ora from "ora";
import { getDatabase } from "../db/database.js";
import { getContract, getEntriesForContract } from "../db/repositories.js";
import { checkContractTTL } from "../core/check.js";
import {
    classifyTTL,
    statusIndicator,
    formatTimeToCloseLedger,
    formatContractID,
    printOutput,
    validateContractId,
} from "../utils/formatting.js";

interface CheckOptions {
    failUnder: string;
    force?: boolean;
    network?: string;
    rpcUrl?: string;
    json?: boolean;
}

export function registerCheckCommand(program: Command): void {
    program
        .command("check <contractId>")
        .description("Check a contract's TTLs on the network now, and fail if any is too low (for CI)")
        .requiredOption("--fail-under <ledgers>", "Exit with code 1 if any entry TTL is below this many ledgers")
        .option("--network <network>", "Network to check (default: the watched contract's network, or testnet)")
        .option("-r, --rpc-url <url>", "Custom RPC URL")
        .option("--force", "Report the result but always exit 0")
        .option("--json", "Output machine-readable JSON")
        .action(async (contractId: string, options: CheckOptions) => {
            // Anything that stops the check from happening is a failure: a CI
            // gate that passes when it could not look is worse than none.
            const refuse = (message: string): void => {
                if (options.json) {
                    printOutput({ contractId, passed: false, minimumTTL: 0, entries: [], error: message }, true);
                } else {
                    console.error(chalk.red(message));
                }
                process.exitCode = 1;
            };

            const validation = validateContractId(contractId);
            if (!validation.valid) return refuse(`Invalid contract ID: ${validation.reason}`);

            const failUnder = Number(options.failUnder);
            if (!/^\d+$/.test(options.failUnder) || !Number.isSafeInteger(failUnder)) {
                return refuse(`--fail-under must be a whole number of ledgers, got "${options.failUnder}"`);
            }

            const db = getDatabase();
            const contract = getContract(db, contractId);
            const network = options.network ?? contract?.network ?? "testnet";
            // Storage entries are only known if the contract is watched on this network.
            const storageKeys = contract?.network === network
                ? getEntriesForContract(db, contractId)
                    .filter((entry) => entry.entry_type !== "instance" && entry.entry_type !== "wasm")
                : [];
            const labels = new Map(storageKeys.map((entry) => [entry.entry_key_xdr, entry.label]));

            const displayName = contract?.name ?? formatContractID(contractId);
            const spinner = options.json ? undefined : ora(`Checking ${displayName} on ${network}...`).start();
            const result = await checkContractTTL(contractId, network, failUnder, options.rpcUrl, [...labels.keys()]);

            if (options.json) {
                printOutput(result, true);
            } else {
                if (result.passed) spinner?.succeed(chalk.green("All TTLs are safe."));
                else spinner?.fail(chalk.red(result.error ? `TTL check failed: ${result.error}` : "TTL health check failed"));

                for (const entry of result.entries) {
                    const label =
                        entry.entryType === "instance" ? "Instance"
                        : entry.entryType === "wasm" ? "WASM Code"
                        : labels.get(entry.entryKeyXdr) ?? "Storage entry";
                    const verdict = entry.remainingTTL < failUnder ? chalk.red("FAIL") : chalk.green("PASS");
                    console.log(
                        `${chalk.bold(label)}  TTL: ${entry.remainingTTL.toLocaleString().padStart(9)} ledgers ` +
                        `(${formatTimeToCloseLedger(entry.remainingTTL)})  ${statusIndicator(classifyTTL(entry.remainingTTL))}  ${verdict}`,
                    );
                }
            }

            if (result.passed) return;
            if (options.force) {
                console.error("WARNING: CI checks bypassed with --force");
                return;
            }
            process.exitCode = 1;
        });
}
