import { readFileSync } from "node:fs";

/** The version in package.json, which sits one level above both src/ and dist/. */
export const VERSION: string = (JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { version: string }).version;
