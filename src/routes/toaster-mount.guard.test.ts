import { readdirSync } from "node:fs";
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
// Comment-blind (`readSource`): several files mention `<Toaster` in prose, and
// "the mount must BE present" is the shape a comment satisfies for free.
const SRC = resolve(__dirname, "..");
const SONNER_WRAPPER = resolve(SRC, "components/ui/sonner.tsx");

function mounts(): string[] {
	const found: string[] = [];
	for (const rel of readdirSync(SRC, { recursive: true }) as string[]) {
		if (!rel.endsWith(".tsx") || /\.test\.tsx$/.test(rel)) continue;
		const abs = resolve(SRC, rel);
		if (abs === SONNER_WRAPPER) continue;
		const count = readSource(abs).split("<Toaster").length - 1;
		for (let i = 0; i < count; i++) found.push(relative(SRC, abs));
	}
	return found;
}

describe("one Toaster, mounted at the root (#1779)", () => {
	it("mounts <Toaster exactly once across src/, in routes/__root.tsx", () => {
		expect(mounts()).toEqual(["routes/__root.tsx"]);
	});
});
