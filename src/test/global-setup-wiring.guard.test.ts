// The oauth_resource seed (#1762) only works if Vitest actually runs
// src/test/global-setup.ts before the workers start. Dropping the `globalSetup`
// line from vitest.config.ts, or deleting the file, leaves every other test
// green and brings the parallel-worker race back, so this reads the config's
// source and pins both.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REPO_ROOT } from "#/test/route-hydration";

const SETUP = "src/test/global-setup.ts";

/** Source with whole-line `//` comments and block comments removed. */
function code(src: string): string {
	return src
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.split("\n")
		.filter((l) => !l.trim().startsWith("//"))
		.join("\n");
}

describe("globalSetup wiring (#1762)", () => {
	it("vitest.config.ts registers src/test/global-setup.ts as globalSetup", () => {
		const config = code(
			readFileSync(join(REPO_ROOT, "vitest.config.ts"), "utf8"),
		);
		expect(config).toMatch(
			new RegExp(`globalSetup:\\s*\\[[^\\]]*["']${SETUP}["'][^\\]]*\\]`),
		);
	});

	it("the registered file exists", () => {
		expect(existsSync(join(REPO_ROOT, SETUP))).toBe(true);
	});
});
