/**
 * A long run of the real daemon against Stellar testnet.
 *
 *   npm run build
 *   npx tsx tests/soak/run.ts --data <dir> --hours <n>
 *
 * The first run funds a throwaway account, deploys a contract and sets a policy
 * that needs an extension about every hour. Later runs with the same --data
 * continue where it stopped. The network and the alert receiver are broken on
 * purpose for three minutes every two hours. Afterwards the daemon's records
 * are compared with the network, and <dir>/report.md says what was wrong.
 *
 * The key is derived from SOAK_SEED (any secret text), or created and kept in
 * <dir>/key.
 */
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { parseArgs } from "node:util";
import {
    Address, hash, Keypair, nativeToScVal, Networks, Operation, rpc, TransactionBuilder, xdr,
} from "@stellar/stellar-sdk";
import Database from "better-sqlite3";
import { testContractWasm } from "../e2e/helpers/local-network.js";

const RPC = "https://soroban-testnet.stellar.org";
const PROXY_PORT = 18998;
const HOOK_PORT = 18999;
const INTERVAL_MS = 60_000;
/** Ledgers added by each extension: about an hour. */
const EXTEND_BY = 720;
const OUTAGE_EVERY_MS = 2 * 3600_000;
const OUTAGE_MS = 3 * 60_000;

interface Sample { at: number; rssMb: number; lowestTtl: number }
interface State {
    contractId: string;
    threshold: number;
    startBalance: number;
    startedAt: number;
    cycles: number;
    failedCycles: number;
    crashes: number;
    outages: number;
    /** Longest time between two completed checks while the daemon was running. */
    longestGapMs: number;
    runs: { start: number; end: number; samples: Sample[] }[];
    received: Record<string, number>;
}

const { values: args } = parseArgs({ options: { data: { type: "string" }, hours: { type: "string" } } });
const dir = path.resolve(args.data ?? "");
const hours = Number(args.hours);
if (!args.data || !(hours > 0)) throw new Error("Usage: run.ts --data <dir> --hours <n>");
fs.mkdirSync(dir, { recursive: true });

const server = new rpc.Server(RPC);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const stateFile = path.join(dir, "state.json");
const keyFile = path.join(dir, "key");
function loadKey(): Keypair {
    if (process.env.SOAK_SEED) return Keypair.fromRawEd25519Seed(hash(Buffer.from(process.env.SOAK_SEED)));
    if (!fs.existsSync(keyFile)) fs.writeFileSync(keyFile, Keypair.random().secret(), { mode: 0o600 });
    return Keypair.fromSecret(fs.readFileSync(keyFile, "utf8"));
}
const payer = loadKey();

const env = { ...process.env, HOME: dir, USERPROFILE: dir, STELLAR_SECRET_KEY: payer.secret(), SOAK_SEED: "" };
const cli = path.resolve("dist/index.js");
const sorokeep = (...command: string[]) => execFileSync(process.execPath, [cli, ...command], { env, encoding: "utf8" });
const log = (message: string) => console.log(`${new Date().toISOString()} ${message}`);

async function retry<T>(what: string, action: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
        try {
            return await action();
        } catch (error) {
            if (attempt === 10) throw new Error(`${what} failed`, { cause: error });
            await sleep(5000);
        }
    }
}

async function balanceStroops(): Promise<number> {
    const key = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: payer.xdrAccountId() }));
    const { entries } = await retry("reading the balance", () => server.getLedgerEntries(key));
    return Number(entries[0]!.val.account().balance().toString());
}

async function setUp(): Promise<State> {
    // Its own account deploys, so the payer only ever pays for extensions.
    const deployer = Keypair.random();
    await retry("funding the deployer", () => server.requestAirdrop(deployer.publicKey()));
    const funded = await server.getAccount(payer.publicKey()).then(() => true, () => false);
    if (!funded) await retry("funding the payer", () => server.requestAirdrop(payer.publicKey()));

    const submit = async (operation: xdr.Operation) => {
        const tx = await server.prepareTransaction(new TransactionBuilder(
            await server.getAccount(deployer.publicKey()), { fee: "100000", networkPassphrase: Networks.TESTNET },
        ).addOperation(operation).setTimeout(60).build());
        tx.sign(deployer);
        const sent = await server.sendTransaction(tx);
        const done = await server.pollTransaction(sent.hash, { attempts: 60 });
        if (done.status !== "SUCCESS") throw new Error(`Setup transaction ${done.status}`);
        return done.returnValue;
    };
    // Code of its own, so that nobody else's extension can change its TTL.
    const wasm = testContractWasm(1 + Math.floor(Math.random() * 120));
    await submit(Operation.uploadContractWasm({ wasm }));
    const created = await submit(Operation.createCustomContract({
        address: new Address(deployer.publicKey()), wasmHash: hash(wasm),
    }));
    const contractId = Address.fromScVal(created!).toString();
    const key = nativeToScVal("balance", { type: "symbol" });
    await submit(Operation.invokeContractFunction({
        contract: contractId, function: "set", args: [key, nativeToScVal(1, { type: "u32" })],
    }));
    const storageKey = xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
        contract: new Address(contractId).toScAddress(), key, durability: xdr.ContractDataDurability.persistent(),
    })).toXDR("base64");

    sorokeep("watch", contractId, "--network", "testnet", "--name", "soak", "--storage-keys", storageKey);
    const lowest = await lowestTtl();
    const threshold = lowest + 60;
    sorokeep("budget", "set", "--contract", contractId, "--limit", "5000");
    sorokeep("guard", contractId, "--auto-extend", "--keypair-env", "STELLAR_SECRET_KEY",
        "--threshold", String(threshold), "--target-ttl", String(threshold + EXTEND_BY));
    sorokeep("alerts", "add", "--contract", contractId, "--type", "webhook",
        "--url", `http://127.0.0.1:${HOOK_PORT}`, "--threshold", String(threshold));
    log(`watching ${contractId}, paid by ${payer.publicKey()}, extended below ${threshold} ledgers`);

    return {
        contractId, threshold, startBalance: await balanceStroops(), startedAt: Date.now(),
        cycles: 0, failedCycles: 0, crashes: 0, outages: 0, longestGapMs: 0, runs: [], received: {},
    };
}

function openDb(): Database.Database {
    return new Database(path.join(dir, ".sorokeep", "sorokeep.db"), { readonly: true });
}

/** Straight from the network, not from the daemon's records. */
async function lowestTtl(): Promise<number> {
    const db = openDb();
    const keys = db.prepare("SELECT entry_key_xdr FROM contract_entries").pluck().all() as string[];
    db.close();
    const { entries, latestLedger } = await retry("reading TTLs", () =>
        server.getLedgerEntries(...keys.map((key) => xdr.LedgerKey.fromXDR(key, "base64"))));
    if (entries.length < keys.length) return -1;
    return Math.min(...entries.map((entry) => entry.liveUntilLedgerSeq! - latestLedger));
}

/** Stands between the daemon and testnet, to break the connection on purpose. */
let outage: "none" | "silent" | "error" = "none";
const proxy = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
        if (outage === "silent") return;
        if (outage === "error") return void response.writeHead(503).end();
        fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body })
            .then(async (answer) => response.writeHead(answer.status, { "content-type": "application/json" }).end(await answer.text()))
            .catch(() => response.writeHead(502).end());
    });
});

async function run(state: State): Promise<void> {
    const hook = createServer((request, response) => {
        let body = "";
        request.on("data", (chunk) => { body += chunk; });
        request.on("end", () => {
            if (outage !== "none") return void response.writeHead(500).end();
            const event = JSON.parse(body) as { type: string; reason?: string };
            const kind = `${event.type}/${event.reason ?? "-"}`;
            state.received[kind] = (state.received[kind] ?? 0) + 1;
            response.end();
        });
    });
    await new Promise<void>((resolve) => proxy.listen(PROXY_PORT, "127.0.0.1", resolve));
    await new Promise<void>((resolve) => hook.listen(HOOK_PORT, "127.0.0.1", resolve));

    const thisRun = { start: Date.now(), end: 0, samples: [] as Sample[] };
    state.runs.push(thisRun);
    const deadline = thisRun.start + hours * 3600_000;
    let stopping = false;
    let pid = 0;
    let lastCheck = 0;

    const startDaemon = () => {
        const daemon = spawn(process.execPath, [
            cli, "daemon", "--network", "testnet", "--interval", String(INTERVAL_MS), "--rpc-url", `http://127.0.0.1:${PROXY_PORT}`,
        ], { env, stdio: ["ignore", "pipe", "pipe"] });
        pid = daemon.pid!;
        lastCheck = Date.now();
        const logFile = fs.createWriteStream(path.join(dir, "daemon.log"), { flags: "a" });
        daemon.stderr.pipe(logFile, { end: false });
        daemon.stdout.on("data", (chunk: Buffer) => {
            logFile.write(chunk);
            for (const line of chunk.toString().split("\n")) {
                if (/Cycle failed|[1-9]\d* error\(s\)/.test(line)) state.failedCycles++;
                else if (line.includes("Checked 1 contract(s)")) {
                    state.cycles++;
                    state.longestGapMs = Math.max(state.longestGapMs, Date.now() - lastCheck);
                    lastCheck = Date.now();
                }
            }
        });
        daemon.on("exit", (code, signal) => {
            if (stopping) return;
            state.crashes++;
            log(`the daemon stopped by itself: ${code ?? signal}`);
            setTimeout(() => { if (!stopping) startDaemon(); }, 10_000);
        });
        return daemon;
    };
    let nextOutage = thisRun.start + Math.min(OUTAGE_EVERY_MS, hours * 3600_000 / 3);
    startDaemon();

    while (Date.now() < deadline) {
        await sleep(Math.min(30_000, Math.max(1000, deadline - Date.now())));
        if (outage === "none" && Date.now() >= nextOutage && deadline - Date.now() > 2 * OUTAGE_MS) {
            outage = state.outages++ % 2 === 0 ? "silent" : "error";
            log(`outage (${outage})`);
            setTimeout(() => { outage = "none"; proxy.closeAllConnections(); log("outage over"); }, OUTAGE_MS);
            nextOutage = Date.now() + OUTAGE_EVERY_MS;
        }
        const last = thisRun.samples.at(-1);
        if (!last || Date.now() - last.at >= 10 * 60_000) {
            thisRun.samples.push({ at: Date.now(), rssMb: rss(pid), lowestTtl: await lowestTtl() });
            fs.writeFileSync(stateFile, JSON.stringify(state, null, 1));
        }
    }

    state.longestGapMs = Math.max(state.longestGapMs, Date.now() - lastCheck);
    stopping = true;
    process.kill(pid, "SIGTERM");
    await sleep(60_000); // a transaction it sent just before may still settle
    thisRun.end = Date.now();
    fs.writeFileSync(stateFile, JSON.stringify(state, null, 1));
    proxy.close();
    hook.close();
}

function rss(pid: number): number {
    try {
        return Math.round(Number(/VmRSS:\s+(\d+)/.exec(fs.readFileSync(`/proc/${pid}/status`, "utf8"))![1]) / 1024);
    } catch {
        return 0; // not Linux, or just restarted
    }
}

async function report(state: State): Promise<string[]> {
    const db = openDb();
    const sum = (sql: string) => (db.prepare(sql).pluck().get() as number | null) ?? 0;
    const recorded = sum("SELECT SUM(cost_xlm) FROM extension_history");
    const budgeted = sum("SELECT SUM(spent_xlm) FROM budgets");
    const transactions = sum("SELECT COUNT(DISTINCT tx_hash) FROM extension_history");
    const late = sum("SELECT COUNT(*) FROM alerts_fired WHERE delivered = 0 AND fired_at < datetime('now', '-2 hours')");
    db.close();
    const paid = (state.startBalance - await balanceStroops()) / 1e7;

    const samples = state.runs.flatMap((one) => one.samples);
    const lowest = Math.min(...samples.map((sample) => sample.lowestTtl));
    const running = state.runs.reduce((total, one) => total + (one.end - one.start), 0) / 3600_000;
    const growth = state.runs.map((one) => {
        const memory = one.samples.map((sample) => sample.rssMb).filter(Boolean);
        return memory.length < 6 ? 0 : memory.at(-1)! - memory[2]!;
    });

    const problems: string[] = [];
    const must = (ok: boolean, problem: string) => { if (!ok) problems.push(problem); };
    must(state.crashes === 0, `the daemon stopped by itself ${state.crashes} time(s)`);
    must(state.cycles > 0, "no check was ever completed");
    // Each extension should come well before this, outages included.
    must(lowest > state.threshold - 400, `a TTL fell to ${lowest} ledgers, far below the threshold of ${state.threshold}`);
    must(Math.abs(paid - recorded) < 1e-6, `the account paid ${paid} XLM but ${recorded} XLM was recorded`);
    must(paid <= budgeted + 1e-6, `the account paid ${paid} XLM but only ${budgeted} XLM was counted in the budget`);
    must(running < 2 || transactions > 0, "nothing was ever extended");
    must(state.longestGapMs < 10 * 60_000, `${Math.round(state.longestGapMs / 60_000)} minutes passed without a check`);
    must(late === 0, `${late} alert(s) were not delivered within two hours`);
    must(Math.max(...growth) < 100, `memory grew by ${Math.max(...growth)} MB in one run`);

    const alerts = Object.entries(state.received).map(([kind, count]) => `${kind} ${count}`).join(", ");
    fs.writeFileSync(path.join(dir, "report.md"), `# Long run on testnet

${problems.length === 0 ? "**No problems found.**" : problems.map((problem) => `- **PROBLEM:** ${problem}`).join("\n")}

| | |
|---|---|
| Started | ${new Date(state.startedAt).toISOString()} |
| Running time | ${running.toFixed(1)} hours in ${state.runs.length} run(s) |
| Completed checks | ${state.cycles} (${state.failedCycles} reported an error) |
| Outages caused on purpose | ${state.outages} |
| Longest time without a check | ${(state.longestGapMs / 60_000).toFixed(1)} minutes |
| Extension transactions | ${transactions} |
| Paid by the account | ${paid.toFixed(7)} XLM |
| Recorded as cost | ${recorded.toFixed(7)} XLM |
| Counted in the budget | ${budgeted.toFixed(7)} XLM |
| Lowest TTL seen | ${lowest} ledgers (threshold ${state.threshold}) |
| Alerts received | ${alerts || "none"} |
| Memory | ${samples[0]?.rssMb ?? 0} MB at first, ${samples.at(-1)?.rssMb ?? 0} MB at last, at most ${Math.max(...samples.map((sample) => sample.rssMb))} MB |
| Contract | ${state.contractId} |
`);
    return problems;
}

const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) as State : await setUp();
fs.writeFileSync(stateFile, JSON.stringify(state, null, 1));
await run(state);
const problems = await report(state);
console.log(fs.readFileSync(path.join(dir, "report.md"), "utf8"));
process.exit(problems.length === 0 ? 0 : 1);
