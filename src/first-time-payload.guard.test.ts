// Guards #1679: "who is a first-timer in a role" is for officers only, so it
// must not reach the print, present (deck) or public payloads. The detection
// (`first-time-toastmaster-logic`) and the payload field may be referenced
// ONLY from the officer meeting payload, the officer meeting page and its two
// components, and the officer-audience `get_agenda` tool. A source-grep guard,
// like `design-tokens.guard.test.ts`: the claim is negative ("no other file
// reads it"), which no behavioural test can assert across a whole tree.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { readSource } from "#/test/guard-source";

const SRC = resolve(dirname(fileURLToPath(import.meta.url)));

const ALLOWED = new Set([
	"components/agenda/meeting-agenda.tsx",
	"components/club/meeting-readiness-panel.tsx",
	"routes/club.$clubId.meeting.$meetingId.tsx",
	"server/first-time-toastmaster-logic.ts",
	"server/mcp/tools/get-agenda.ts",
	"server/meetings.ts",
]);

function walk(dir: string, out: string[] = []): string[] {
	for (const name of readdirSync(dir)) {
		const p = join(dir, name);
		if (statSync(p).isDirectory()) walk(p, out);
		else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name))
			out.push(p);
	}
	return out;
}

describe("first-time role holders stay officer-only (#1679)", () => {
	// protects=print, deck and public loaders never read the first-time list; fails_when=any other source file references the detection, the payload field or the roles-list prop; no_claim=the officer payload's own gate (first-time-toastmaster-logic.integration.test.ts)
	it("only the officer surfaces reference the detection or its field", () => {
		const pattern =
			/firstTimeRoleHolders|firstTimeSlotIds|first-time-toastmaster-logic/;
		const files = walk(SRC);
		// A walk that finds nothing would pass the sweep vacuously.
		expect(files.length).toBeGreaterThan(200);
		const offenders = files
			.filter((f) => pattern.test(readFileSync(f, "utf8")))
			.map((f) => relative(SRC, f))
			.filter((f) => !ALLOWED.has(f));
		expect(offenders).toEqual([]);
		// And the allow-list is not stale: every entry still reads it in CODE (a
		// comment naming the module must not keep a dead entry green).
		for (const f of ALLOWED)
			expect(pattern.test(readSource(join(SRC, f)))).toBe(true);
	});
});
