import { execFileSync } from "node:child_process";
import {
    Address,
    BASE_FEE,
    hash,
    Keypair,
    Operation,
    rpc,
    TransactionBuilder,
    xdr,
} from "@stellar/stellar-sdk";

const PASSPHRASE = "Standalone Network ; February 2017";
const IMAGE = "stellar/quickstart:testing";

/** New persistent entries live this long. One ledger closes per second. */
export const NEW_ENTRY_LEDGERS = 60;

const docker = (...args: string[]): string => execFileSync("docker", args, { encoding: "utf8" }).trim();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A private Stellar network in Docker whose entries expire within a minute, so
 * that expiry and restore can be tested against the real protocol.
 */
export class LocalNetwork {
    /** Deploys and calls the contracts under test. */
    private deployer!: Keypair;

    private constructor(private readonly container: string, readonly rpcUrl: string, readonly server: rpc.Server) {}

    static async start(): Promise<LocalNetwork> {
        const setup = `
            sed -i 's/"min_persistent_ttl": [0-9]*/"min_persistent_ttl": ${NEW_ENTRY_LEDGERS}/' \
                /opt/stellar-default/local/core/etc/config-settings/p*/testnet.json
            exec /start --local --limits testnet --enable core,rpc`;
        const container = docker("run", "-d", "--rm", "-p", "127.0.0.1::8000", "--entrypoint", "bash", IMAGE, "-c", setup);
        const port = docker("port", container, "8000/tcp").split(":").pop();
        const url = `http://127.0.0.1:${port}/rpc`;
        const network = new LocalNetwork(container, url, new rpc.Server(url, { allowHttp: true }));
        try {
            await network.waitFor("the network to start", async () => {
                try {
                    // While the container boots, a request can stay unanswered for good.
                    const health = fetch(url, {
                        method: "POST",
                        headers: { "content-type": "application/json" },
                        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getHealth" }),
                    }).then((response) => response.json() as Promise<{ result?: { status: string } }>);
                    const { result } = await Promise.race([health, sleep(5000).then(() => ({ result: undefined }))]);
                    if (result?.status !== "healthy") return false;
                    // The faucet starts last, once the network has its final settings.
                    network.deployer = network.createAccount();
                    return true;
                } catch {
                    return false;
                }
            });
        } catch (error) {
            network.stop();
            throw error;
        }
        return network;
    }

    stop(): void {
        docker("rm", "-f", this.container);
    }

    async waitFor(what: string, condition: () => Promise<boolean>, timeoutMs = 300_000): Promise<void> {
        const deadline = Date.now() + timeoutMs;
        while (!(await condition())) {
            if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
            await sleep(1000);
        }
    }

    /** Submit one contract operation and return its result. */
    async submit(operation: xdr.Operation): Promise<xdr.ScVal | undefined> {
        let sent: rpc.Api.SendTransactionResponse | undefined;
        for (let attempt = 0; sent?.status !== "PENDING"; attempt++) {
            if (attempt === 20) throw new Error(`Not accepted: ${JSON.stringify(sent)}`);
            if (attempt > 0) await sleep(1000);
            const account = await this.server.getAccount(this.deployer.publicKey());
            const tx = await this.server.prepareTransaction(new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: PASSPHRASE })
                .addOperation(operation)
                .setTimeout(60)
                .build());
            tx.sign(this.deployer);
            sent = await this.server.sendTransaction(tx);
        }
        const done = await this.server.pollTransaction(sent.hash, { attempts: 30 });
        if (done.status !== "SUCCESS") {
            const events = done.status === "FAILED" ? done.diagnosticEventsXdr?.map((event) => event.toXDR("base64")) : [];
            throw new Error(`Transaction ${done.status}: ${sent.hash} ${JSON.stringify(events)}`);
        }
        return done.returnValue;
    }

    /** A new account holding 10,000 XLM, from the network's own faucet. */
    createAccount(): Keypair {
        const keypair = Keypair.random();
        docker("exec", this.container, "curl", "-sf", "-m", "60", `http://localhost:8002/?addr=${keypair.publicKey()}`);
        return keypair;
    }

    async balanceStroops(publicKey: string): Promise<number> {
        const { entries } = await this.server.getLedgerEntries(
            xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(publicKey).xdrAccountId() })),
        );
        return Number(entries[0]!.val.account().balance().toString());
    }

    /** Upload code and return its hash. */
    async upload(wasm: Buffer): Promise<Buffer> {
        await this.submit(Operation.uploadContractWasm({ wasm }));
        return hash(wasm);
    }

    async deploy(wasmHash: Buffer): Promise<string> {
        const created = await this.submit(Operation.createCustomContract({
            address: new Address(this.deployer.publicKey()),
            wasmHash,
        }));
        return Address.fromScVal(created!).toString();
    }

    async invoke(contract: string, functionName: string, ...args: xdr.ScVal[]): Promise<void> {
        await this.submit(Operation.invokeContractFunction({ contract, function: functionName, args }));
    }
}

/**
 * The smallest contract this test needs, assembled here so that it does not
 * depend on a Rust toolchain: `set(key, value)` writes persistent storage and
 * `upgrade(wasm_hash)` replaces the contract's own code. `version` only changes
 * the hash.
 */
export function testContractWasm(version: number): Buffer {
    const text = (value: string) => [value.length, ...Buffer.from(value)];
    const section = (id: number, body: number[]) => [id, body.length, ...body];
    const custom = (name: string, body: number[]) => section(0, [...text(name), ...body]);
    const I64 = 0x7e;
    const callHost = (index: number, args: number[]) => {
        // call host function, drop its result, return the Soroban "void" value (2)
        const body = [0, ...args, 0x10, index, 0x1a, 0x42, 2, 0x0b];
        return [body.length, ...body];
    };
    return Buffer.from([
        0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
        ...section(1, [3, 0x60, 3, I64, I64, I64, 1, I64, 0x60, 1, I64, 1, I64, 0x60, 2, I64, I64, 1, I64]),
        // l._ is put_contract_data, l.6 is update_current_contract_wasm
        ...section(2, [2, ...text("l"), ...text("_"), 0, 0, ...text("l"), ...text("6"), 0, 1]),
        ...section(3, [2, 2, 1]),
        ...section(7, [2, ...text("set"), 0, 2, ...text("upgrade"), 0, 3]),
        ...section(10, [2, ...callHost(0, [0x20, 0, 0x20, 1, 0x42, 1]), ...callHost(1, [0x20, 0])]),
        // Interface version: protocol 22, no pre-release
        ...custom("contractenvmetav0", [0, 0, 0, 0, 0, 0, 0, 22, 0, 0, 0, 0]),
        ...custom("version", [version]),
    ]);
}
