import { beforeEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { registerWatchCommand } from "../../src/commands/watch.js";
import { watchContract } from "../../src/core/watch.js";

vi.mock("../../src/db/database.js", () => ({ getDatabase: () => ({}) }));
vi.mock("../../src/core/watch.js", () => ({ watchContract: vi.fn() }));

const ID = "CBEOJUP5FU6KKOEZ7RMTSKZ7YLBS5D6LVATIGCESOGXSZEQ2UWQFKZW6";

// Goes through the real argument parser: calling the action directly hid that
// --storage-keys arrived as a string and --no-introspection under another name.
describe("watch arguments", () => {
    beforeEach(() => {
        vi.mocked(watchContract).mockReset().mockResolvedValue({ success: true, contractId: ID } as never);
        vi.spyOn(console, "log").mockImplementation(() => {});
    });

    const parse = async (...args: string[]) => {
        const program = new Command();
        registerWatchCommand(program);
        await program.parseAsync(["watch", ID, "--json", ...args], { from: "user" });
        return vi.mocked(watchContract).mock.calls[0]![1];
    };

    it("splits --storage-keys and honours --no-introspection", async () => {
        expect(await parse("--storage-keys", "a, b,", "--no-introspection"))
            .toMatchObject({ storageKeys: ["a", "b"], noIntrospection: true, forceRefresh: true });
    });

    it("introspects by default", async () => {
        expect(await parse()).toMatchObject({ storageKeys: undefined, noIntrospection: false });
    });
});
