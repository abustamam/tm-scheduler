// The shuffled-rerun step (#1697) is only a gate if `check` runs it, on pull
// requests, after the Test step, with a checkout deep enough for its
// `HEAD^1` diff, and nothing can swallow its exit code. Deleting the step or
// editing its `if:` leaves every other test green, so this parses the workflow
// (as hydration-gate-ci.guard.test.ts does; a text match would be satisfied by a
// commented-out line) and pins its shape.
//
// js-yaml is not a direct dependency: see hydration-gate-ci.guard.test.ts.

import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REPO_ROOT } from "#/test/route-hydration";

const yaml = createRequire(import.meta.url)("js-yaml") as {
	load(text: string): unknown;
};

interface Step {
	name?: string;
	run?: string;
	uses?: string;
	with?: Record<string, unknown>;
	if?: unknown;
	"continue-on-error"?: unknown;
	[k: string]: unknown;
}
interface Workflow {
	jobs: Record<string, { steps: Step[] }>;
}

const wf = yaml.load(
	readFileSync(join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8"),
) as Workflow;
const steps = wf.jobs.check?.steps ?? [];

const STEP_NAME = "Shuffled reruns of changed integration tests";

/** `run:` with whole-line shell comments removed. */
function code(run: string | undefined): string {
	return (run ?? "")
		.split("\n")
		.filter((l) => !l.trim().startsWith("#"))
		.join("\n")
		.trim();
}

describe("shuffled integration reruns CI wiring (#1697)", () => {
	const at = steps.findIndex((s) => s.name === STEP_NAME);
	const step = steps[at] as Step;

	it("exists in the `check` job, after the Test step", () => {
		expect(at, `no "${STEP_NAME}" step in check`).toBeGreaterThanOrEqual(0);
		const test = steps.findIndex((s) => s.name === "Test");
		expect(test).toBeGreaterThanOrEqual(0);
		expect(at).toBeGreaterThan(test);
	});

	it("runs exactly the script, against the merge commit's first parent", () => {
		expect(code(step.run)).toBe(
			"bun scripts/shuffle-integration-tests.ts HEAD^1",
		);
		expect(
			existsSync(join(REPO_ROOT, "scripts/shuffle-integration-tests.ts")),
		).toBe(true);
	});

	it("runs on pull requests only, and cannot be soft-failed", () => {
		expect(step.if).toBe("github.event_name == 'pull_request'");
		expect(step["continue-on-error"]).toBeUndefined();
	});

	it("is preceded by a checkout deep enough for HEAD^1 on a PR, and shallow elsewhere", () => {
		const checkout = steps.find((s) => s.uses?.startsWith("actions/checkout@"));
		expect(checkout, "no checkout step").toBeDefined();
		expect(checkout?.with?.["fetch-depth"]).toBe(
			"${{ github.event_name == 'pull_request' && 2 || 1 }}",
		);
		expect(steps.indexOf(checkout as Step)).toBeLessThan(at);
	});
});
