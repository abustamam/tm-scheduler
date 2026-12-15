import { readdirSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { readSource } from "#/test/guard-source";

// One toast host, at the root (#1779). `<Toaster>` used to be mounted by five
// shells, so a route outside all of them (the RSVP page) showed no toast. A
// second mount anywhere would render every toast twice.
//
// protects=exactly one `<Toaster` mount in non-test source, and it is the
//   root route's, so every route can show a toast and none shows it twice;
// fails_when=a second `<Toaster` is added to any shell or leaf, or the root
//   mount is removed;
// no_claim=a toast is visible in a browser; this reads source only.
//
// Two halves, two reads (src/test/guard-source.ts, "Which guards should use
// this, and which must not"):
// - "no second mount anywhere" is an offender sweep, so it reads RAW. Stripping
//   comments could only LOOSEN it: a lexical `/*` inside a string can blank a
//   real second mount. A `<Toaster` in a comment fails it, the safe direction.
// - "the root mount IS present" is a must-be-present check, so it reads
//   comment-blind (`readSource`): a comment must not satisfy it for free.
const SRC = resolve(__dirname, "..");
const ROOT = resolve(SRC, "routes/__root.tsx");
const SONNER_WRAPPER = resolve(SRC, "components/ui/sonner.tsx");
const MOUNT = /<Toaster[\s/>]/g;

function mounts(): string[] {
	const found: string[] = [];
	for (const rel of readdirSync(SRC, { recursive: true }) as string[]) {
		if (!rel.endsWith(".tsx") || /\.test\.tsx$/.test(rel)) continue;
		const abs = resolve(SRC, rel);
		if (abs === SONNER_WRAPPER) continue;
		// RAW on purpose: an offender sweep must not be loosened by stripping.
		const count = (readFileSync(abs, "utf8").match(MOUNT) ?? []).length;
		for (let i = 0; i < count; i++) found.push(relative(SRC, abs));
	}
	return found;
}

describe("one Toaster, mounted at the root (#1779)", () => {
	it("mounts <Toaster exactly once across src/, in routes/__root.tsx", () => {
		expect(mounts()).toEqual(["routes/__root.tsx"]);
	});

	it("the root mount is real code, not a comment", () => {
		expect(readSource(ROOT).match(MOUNT) ?? []).toHaveLength(1);
	});
});
