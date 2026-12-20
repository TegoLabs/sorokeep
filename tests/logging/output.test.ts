import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

/** Logs as a real process does when nothing is attached to a terminal. */
describe("where logs go", () => {
    let cwd: string;
    beforeEach(() => { cwd = fs.mkdtempSync(path.join(os.tmpdir(), "sorokeep-log-")); });
    afterEach(() => { fs.rmSync(cwd, { recursive: true, force: true }); });

    const run = (mode: "cli" | "daemon", logLevel?: string) => {
        const logging = pathToFileURL(path.resolve("src/logging/index.ts")).href;
        fs.writeFileSync(path.join(cwd, "log.mts"), `
            import { configureLogger } from ${JSON.stringify(logging)};
            const logger = configureLogger({ mode: ${JSON.stringify(mode)}, format: "pretty" });
            logger.debug("a detail");
            logger.info("some news");
            logger.error("it broke", new Error("the cause"));
            process.exit(0);
        `);
        const env = { ...process.env };
        delete env.LOG_LEVEL;
        if (logLevel) env.LOG_LEVEL = logLevel;
        const tsx = pathToFileURL(path.resolve("node_modules/tsx/dist/loader.mjs")).href;
        return spawnSync(process.execPath, ["--import", tsx, "log.mts"], { cwd, env, encoding: "utf8" });
    };

    it("writes to stderr, and neither to stdout nor to a file", () => {
        const { stdout, stderr } = run("daemon");
        expect(stderr).toContain("some news");
        expect(stderr).toContain("it broke");
        expect(stderr).toContain("the cause");
        expect(stdout).toBe("");
        expect(fs.readdirSync(cwd)).toEqual(["log.mts"]);
    }, 30_000);

    it("shows scripts only warnings and errors", () => {
        const { stderr } = run("cli");
        expect(stderr).toContain("it broke");
        expect(stderr).not.toContain("some news");
    }, 30_000);

    it("follows LOG_LEVEL, and ignores a value it doesn't know", () => {
        expect(run("daemon", "debug").stderr).toContain("a detail");
        const unknown = run("daemon", "loud").stderr;
        expect(unknown).toContain("some news");
        expect(unknown).not.toContain("a detail");
    }, 60_000);
});
