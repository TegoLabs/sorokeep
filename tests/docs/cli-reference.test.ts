import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { buildCliDocs } from "../../scripts/generate-cli-docs.js";
import { createProgram } from "../../src/cli/program.js";

const read = (file: string) => fs.readFileSync(path.resolve(file), "utf8").replace(/\r\n/g, "\n");

describe("documentation matches the program", () => {
    it("docs/CLI.md lists the commands as they are (if not: npm run docs:cli)", () => {
        const current = read("docs/CLI.md");
        expect(buildCliDocs(current)).toBe(current);
    });

    it("reports the version in package.json", () => {
        expect(createProgram().version()).toBe(JSON.parse(read("package.json")).version);
    });

    it("no page mentions settings that were removed", () => {
        for (const file of fs.readdirSync(".").filter((name) => /^README.*\.md$/.test(name))) {
            expect(read(file), file).not.toMatch(/SOROKEEP_SLACK_TOKEN|slackToken|xoxb-/);
        }
    });
});
