import { Command } from "commander";
import chalk from "chalk";
import ora from "ora";
import { getDatabase } from "../db/database.js";
import { deleteContract, getContract } from "../db/repositories.js";
import { getLogger } from "../logging/index.js";
import {
  classifyTTL,
  formatContractID,
  formatTimeToCloseLedger,
  printOutput,
  statusIndicator,
  validateContractId,
} from "../utils/formatting.js";
import { watchContract, type WatchResult } from "../core/watch.js";
import { loadWatchContractsFile } from "../utils/watch-config.js";
import { handleRpcUnreachableError } from "../rpc/client.js";
import { confirmPrompt } from "../utils/prompt.js";

const logger = getLogger().child({ component: "WatchCommand" });

export const registerWatchCommand = (program: Command): void => {
  program
    .command("watch [contract-id]")
    .description("Register and start watching a contract")
    .option("-n, --name <name>", "A human-readable name for the contract")
    .option(
      "--network <network>",
      "The stellar network to use (testnet, mainnet)",
      "testnet",
    )
    .option("-r, --rpc-url <url>", "Custom RPC URL")
    .option(
      "--storage-keys <keys>",
      "Comma-separated base64 XDR storage keys to watch",
      (value: string) => value.split(",").map(key => key.trim()).filter(Boolean),
    )
    .option(
      "--no-introspection",
      "Skip automatic contract introspection (WASM code fetching)",
    )
    .option(
      "--from-file <path>",
      "Load multiple contract registrations from a YAML or JSON file",
    )
    .option("--json", "Output machine-readable JSON")
    .action(async (contractId, options) => {
      try {
        const db = getDatabase();

        if (options.fromFile) {
          const configs = loadWatchContractsFile(options.fromFile);
          const results = [] as Array<
            WatchResult & {
              name?: string;
              network: string;
              status: "SUCCESS" | "FAILED";
              message: string;
            }
          >;

          for (const config of configs) {
            const watchResult = await watchContract(db, {
              contractId: config.contractId,
              network: config.network,
              name: config.name,
              rpcUrl: config.rpcUrl,
              storageKeys: config.storageKeys,
              noIntrospection: config.noIntrospection,
              // Asking to watch must always reach the network, never the 24 h cache.
              forceRefresh: true,
            });

            results.push({
              ...watchResult,
              contractId: config.contractId,
              name: config.name,
              network: config.network,
              status: watchResult.success ? "SUCCESS" : "FAILED",
              message: watchResult.success
                ? `Registered ${config.name ?? formatContractID(config.contractId)}`
                : watchResult.error,
            });
          }

          if (results.length === 0) {
            const errorMessage = "No contracts found in the watch config file.";
            if (options.json) {
              printOutput({ success: false, error: errorMessage }, true);
              process.exitCode = 1;
              return;
            }
            console.error(chalk.red(errorMessage));
            process.exit(1);
            return;
          }

          if (options.json) {
            printOutput({
              success: results.every((result) => result.status === "SUCCESS"),
              results,
            }, true);
            if (results.some((result) => result.status === "FAILED")) {
              process.exitCode = 1;
            }
            return;
          }

          printBatchSummary(results);

          if (results.some((result) => result.status === "FAILED")) {
            for (const result of results) {
              if (result.status === "FAILED" && handleRpcUnreachableError(result.message)) {
                break;
              }
            }
            process.exit(1);
          }
          return;
        }

        if (!contractId) {
          if (options.json) {
            printOutput({
              success: false,
              error: "contract_id_required",
              message: "A contract ID is required unless --from-file is provided.",
            }, true);
            process.exitCode = 1;
            return;
          }

          console.log(
            chalk.red(
              "A contract ID is required unless --from-file is provided.",
            ),
          );
          process.exit(1);
          return;
        }

        const contractIdValidation = validateContractId(contractId);
        if (!contractIdValidation.valid) {
          if (options.json) {
            printOutput({ success: false, error: "invalid_contract_id", contractId, message: contractIdValidation.reason }, true);
            process.exitCode = 1;
            return;
          }
          console.log(chalk.red(`Invalid contract ID: ${contractIdValidation.reason}`));
          process.exit(1);
          return;
        }

        const displayId = formatContractID(contractId);
        const spinner = !options.json
          ? ora(
              `Registering contract ${formatContractID(contractId)} and discovering entries...`,
            ).start()
          : undefined;
        const watchResult = await watchContract(db, {
          contractId,
          network: options.network,
          name: options.name,
          rpcUrl: options.rpcUrl,
          storageKeys: options.storageKeys,
          // Commander stores --no-introspection as `introspection: false`.
          noIntrospection: options.introspection === false,
          forceRefresh: true,
        });
        if (!watchResult.success) {
          if (options.json) {
            printOutput({ success: false, error: watchResult.error, contractId, network: options.network }, true);
            process.exitCode = 1;
            return;
          }

          spinner?.fail(chalk.red(watchResult.error));
          handleRpcUnreachableError(watchResult.error);
          process.exit(1);
          return;
        }
        if (options.json) {
          printOutput({
            ...watchResult,
            contractId,
            network: options.network,
            name: options.name,
          }, true);
          return;
        }
        spinner?.succeed(
          chalk.green(
            `Contract ${options.name || displayId} registered successfully.`,
          ),
        );
        const entryCount =
          1 +
          (watchResult.wasm ? 1 : 0) +
          (options.storageKeys?.length ?? 0) -
          (watchResult.missingStorageKeys?.length ?? 0);

        console.log(
          `\n  Contract: ${chalk.cyan(options.name ?? displayId)} (${chalk.dim(displayId)})`,
        );
        console.log(`  Network:  ${chalk.cyan(options.network)}`);
        console.log(`  Entries:  ${chalk.cyan(entryCount)} discovered`);

        const instanceTTL = watchResult.instance.remainingTTL;
        const instanceStatus = classifyTTL(instanceTTL);
        console.log(
          `  Instance TTL: ${instanceTTL.toLocaleString()} ledgers (${formatTimeToCloseLedger(instanceTTL)})  ${statusIndicator(instanceStatus)}`,
        );

        if (watchResult.wasm) {
          const wasmTTL = watchResult.wasm.remainingTTL;
          const wasmStatus = classifyTTL(wasmTTL);
          console.log(
            `  WASM Code TTL: ${wasmTTL.toLocaleString()} ledgers (${formatTimeToCloseLedger(wasmTTL)})  ${statusIndicator(wasmStatus)}`,
          );
        }

        if (watchResult.wasmWarning) {
          console.warn(chalk.yellow(`\n  ⚠ ${watchResult.wasmWarning}`));
        }

        for (const key of watchResult.missingStorageKeys ?? []) {
          console.warn(chalk.yellow(`\n  ⚠ Storage key not found on ${options.network}, still watching it: ${key}`));
        }

        console.log(
          chalk.dim(
            "\n  Run 'sorokeep status " +
              formatContractID(contractId) +
              "' to check TTLs anytime.",
          ),
        );
        console.log(
          chalk.dim(
            "  Run 'sorokeep guard " +
              formatContractID(contractId) +
              "' to enable auto-extension.",
          ),
        );
      } catch (error: unknown) {
        const errorMessage =
          error instanceof Error ? error.message : String(error);
        if (options.json) {
          printOutput({ success: false, error: errorMessage, message: "Failed to watch contract" }, true);
          process.exitCode = 1;
          return;
        }
        logger.error("Watch command failed", { error: errorMessage });
        if (!handleRpcUnreachableError(error)) {
          console.log(chalk.red(`Failed to watch contract: ${errorMessage}`));
        }
        process.exit(1);
      }
    });

  program
    .command("unwatch <contract-id>")
    .description("Remove a registered contract and clean up associated logs")
    .action(async (contractId: string) => {
      try {
        const unwatchValidation = validateContractId(contractId);
        if (!unwatchValidation.valid) {
          console.log(chalk.red(`Invalid contract ID: ${unwatchValidation.reason}`));
          process.exit(1);
          return;
        }

        const db = getDatabase();
        const contract = getContract(db, contractId);

        if (!contract) {
          console.log(chalk.red(`Contract ${formatContractID(contractId)} is not being watched.`));
          process.exit(1);
          return;
        }

        const proceedWithDeletion = async (): Promise<void> => {
          deleteContract(db, contractId);
          console.log(chalk.green(`Successfully unwatched contract ${formatContractID(contractId)}.`));
        };

        const confirmed = await confirmPrompt(
          chalk.yellow(`Are you sure you want to unwatch ${formatContractID(contractId)}? All associated logs, alerts, and policies will be permanently deleted. (y/N): `),
        );

        if (confirmed) {
          await proceedWithDeletion();
        } else {
          console.log("Unwatch cancelled.");
        }
      } catch (error: unknown) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        logger.error("Unwatch command failed", { error: errorMessage });
        console.log(chalk.red(`Failed to unwatch contract: ${errorMessage}`));
        process.exit(1);
      }
    });
};

function printBatchSummary(
  results: Array<{
    contractId: string;
    name?: string;
    network: string;
    status: "SUCCESS" | "FAILED";
    message: string;
  }>,
): void {
  const rows = results.map((result) => {
    const label = result.name ?? formatContractID(result.contractId);
    return `${result.status.padEnd(7)} | ${label.padEnd(18)} | ${result.network.padEnd(8)} | ${result.message}`;
  });

  const successCount = results.filter(
    (result) => result.status === "SUCCESS",
  ).length;
  const failureCount = results.length - successCount;

  console.log("\nBatch registration summary");
  console.log("STATUS  | CONTRACT           | NETWORK  | MESSAGE");
  console.log("--------|--------------------|----------|--------");
  for (const row of rows) {
    console.log(row);
  }
  console.log(`\n${successCount} succeeded, ${failureCount} failed`);
}
