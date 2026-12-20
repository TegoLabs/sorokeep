import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const terraformScript = readFileSync("devops/terraform/user_data.sh.tpl", "utf-8");
const terraformMain = readFileSync("devops/terraform/main.tf", "utf-8");
const terraformVars = readFileSync("devops/terraform/variables.tf", "utf-8");
const pulumi = readFileSync("devops/pulumi/index.ts", "utf-8");

describe("cloud deployment templates", () => {
    it.each([
        ["terraform", terraformScript],
        ["pulumi", pulumi],
    ])("%s clones only the official repository, at a pinned ref", (_name, source) => {
        const clones = [...source.matchAll(/git clone (\S+)/g)].map((m) => m[1]);
        expect(clones).toEqual(["https://github.com/TegoLabs/sorokeep.git"]);
        expect(source).toMatch(/git checkout --detach "\$\{(sorokeep_)?ref\}"/);
    });

    it("both default to the same full commit SHA", () => {
        const tfRef = terraformVars.match(/variable "sorokeep_ref"[\s\S]*?default\s*=\s*"([^"]*)"/)?.[1];
        const pulumiRef = pulumi.match(/DEFAULT_SOROKEEP_REF = "([^"]*)"/)?.[1];
        expect(tfRef).toMatch(/^[0-9a-f]{40}$/);
        expect(pulumiRef).toBe(tfRef);
    });

    it("both run the same setup script", () => {
        // Same steps, with each tool's own name for a value.
        const steps = (script: string) => script.replace(/"\$\{\w+\}(=\$SECRET_VALUE)?"/g, '"VALUE$1"').trim();
        const pulumiScript = pulumi.slice(pulumi.indexOf("#!/bin/bash"), pulumi.indexOf("`);\n", pulumi.indexOf("#!/bin/bash")));
        expect(steps(pulumiScript)).toBe(steps(terraformScript));
    });

    it("both replace the server for a new version and keep the database on its own disk", () => {
        expect(terraformMain).toMatch(/user_data_replace_on_change\s*= true/);
        expect(terraformMain).toContain('resource "aws_ebs_volume" "data"');
        expect(pulumi).toContain("userDataReplaceOnChange: true");
        expect(pulumi).toContain("new aws.ebs.Volume(");
    });

    it("neither opens inbound access to the internet", () => {
        const tfIngress = terraformMain.match(/"?ingress"? \{[\s\S]*?\n {2}\}/)?.[0];
        const pulumiIngress = pulumi.match(/ingress:[\s\S]*?\[\],/)?.[0];
        expect(tfIngress).toContain("var.ssh_cidr_blocks");
        expect(tfIngress).not.toContain("0.0.0.0/0");
        expect(pulumiIngress).toContain("sshCidrBlocks");
        expect(pulumiIngress).not.toContain("0.0.0.0/0");
    });
});
