/**
 * CI gate (#1697): on a pull request, rerun every integration test the PR adds
 * or modifies three times, in shuffled order, each run with its own seed. An
 * integration test that only passes in file order goes green on its PR and
 * fails on `main` later (#1614, #1558, #1616, #1618); the PR's one in-order
 * run cannot see that.
 *
 * Usage (CI): `bun scripts/shuffle-integration-tests.ts origin/<base branch>`.
 * A failure prints its seed; reproduce with
 * `bunx vitest run --sequence.shuffle --sequence.seed=<seed> <file>`.
 *
 * The file selection is pure and unit-tested; only `main()` touches git/vitest.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const RUNS = 3;
export const INTEGRATION_TEST_RE = /\.integration\.test\.ts$/;

/**
 * Integration test paths a `git diff --name-status -M` output adds or modifies.
 * Deleted files are dropped; a rename or copy contributes its NEW path (the
 * last column). Non-integration files are ignored. Sorted and de-duplicated.
 */
export function changedIntegrationTests(nameStatus: string): string[] {
	const out = new Set<string>();
	for (const line of nameStatus.split(/\r?\n/)) {
		if (line.trim() === "") continue;
		const cols = line.split("\t");
		const status = cols[0]?.[0];
		if (status === undefined || status === "D") continue;
		const path = cols[cols.length - 1];
		if (path !== undefined && INTEGRATION_TEST_RE.test(path)) out.add(path);
	}
	return [...out].sort();
}

/** `runs` distinct positive-integer seeds. `rand` is injectable for tests. */
export function pickSeeds(
	runs: number,
	rand: () => number = Math.random,
): number[] {
	const seeds = new Set<number>();
	while (seeds.size < runs) seeds.add(1 + Math.floor(rand() * 2_147_483_646));
	return [...seeds];
}

export type VitestReport = {
	numTotalTests?: number;
	numPassedTests?: number;
	numFailedTests?: number;
	numPendingTests?: number;
};

/**
 * Why a run that exited 0 still does not count: nothing ran, or nothing
 * passed (a suite that skipped for want of a database reads green).
 */
export function emptyRunReason(report: VitestReport): string | null {
	if (!report.numTotalTests) return "vitest collected zero tests";
	if (!report.numPassedTests)
		return `no test passed (${report.numPendingTests ?? 0} skipped)`;
	return null;
}

function main(): number {
	const base = process.argv[2];
	if (!base) {
		console.error(
			"usage: bun scripts/shuffle-integration-tests.ts <base ref, e.g. origin/main>",
		);
		return 2;
	}
	const diff = spawnSync(
		"git",
		["diff", "--name-status", "-M", `${base}...HEAD`],
		{ encoding: "utf8" },
	);
	if (diff.status !== 0) {
		console.error(
			`git diff ${base}...HEAD failed (is the history fetched? fetch-depth: 0):\n${diff.stderr}`,
		);
		return 2;
	}
	const files = changedIntegrationTests(diff.stdout);
	if (files.length === 0) {
		console.log(
			"no changed integration tests: nothing to shuffle (0 files, 0 runs)",
		);
		return 0;
	}
	console.log(`changed integration tests (${files.length}):`);
	for (const f of files) console.log(`  ${f}`);

	const dir = mkdtempSync(join(tmpdir(), "shuffle-"));
	const failures: string[] = [];
	const seeds = pickSeeds(RUNS);
	let n = 0;
	for (const seed of seeds) {
		n++;
		const reportPath = join(dir, `report-${n}.json`);
		console.log(`\n--- shuffled run ${n}/${RUNS}, seed ${seed} ---`);
		const run = spawnSync(
			"bunx",
			[
				"vitest",
				"run",
				"--sequence.shuffle",
				`--sequence.seed=${seed}`,
				"--reporter=default",
				"--reporter=json",
				`--outputFile=${reportPath}`,
				...files,
			],
			{ stdio: "inherit" },
		);
		let report: VitestReport = {};
		try {
			report = JSON.parse(readFileSync(reportPath, "utf8"));
		} catch {
			// No report: the exit status below decides, and the reason says why.
		}
		const empty = emptyRunReason(report);
		if (run.status !== 0) failures.push(`seed ${seed}: vitest exited ${run.status}`);
		else if (empty) failures.push(`seed ${seed}: ${empty}`);
		console.log(
			`run ${n}/${RUNS} seed ${seed}: ${report.numTotalTests ?? "?"} total, ${report.numPassedTests ?? "?"} passed, ${report.numPendingTests ?? "?"} skipped`,
		);
	}
	console.log(
		`\nshuffled integration tests: ${files.length} files, ${RUNS} runs, seeds ${seeds.join(", ")}, ${failures.length} failed`,
	);
	if (failures.length > 0) {
		for (const f of failures) console.error(`::error::${f}`);
		console.error(
			"Reproduce: bunx vitest run --sequence.shuffle --sequence.seed=<seed> <file>",
		);
		return 1;
	}
	return 0;
}

if (import.meta.main) process.exit(main());
