import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Give the test run its own home directory. Some tests open the default
 * database, which would otherwise be the developer's real ~/.sorokeep.
 */
export default function setup(): () => void {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "sorokeep-test-home-"));
    process.env.HOME = home;
    process.env.USERPROFILE = home;

    return () => {
        try {
            fs.rmSync(home, { recursive: true, force: true });
        } catch {
            // A database handle may still be open on Windows; the OS clears temp files.
        }
    };
}
