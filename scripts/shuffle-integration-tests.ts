/**
 * CI gate (#1697): on a pull request, rerun every integration test the PR adds
 * or modifies three times, in shuffled order, each run with its own seed and
 * its own freshly migrated database. An integration test that only passes in
 * file order goes green on its PR and fails on `main` later (#1614, #1558,
 * #1616, #1618); the PR's one in-order run cannot see that.
 *
 * Usage (CI): `bun scripts/shuffle-integration-tests.ts HEAD^1` (on a
 * pull_request run the checkout is the merge commit; its first parent is the
 * base). Locally: pass `$(git merge-base origin/main HEAD)`. The ref must be an
 * ANCESTOR of HEAD: the diff is two-dot, so a ref that moved on past the merge
 * base would show the base's own changes in reverse.
 *
 * A failure prints its seed and the exact command to reproduce it.
 *
 * The file selection, the per-file report check and `run()`'s wiring are pure
 * or take injected dependencies, and are unit-tested; only `realDeps()` touches
 * git, vitest and Postgres.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "pg";
import {
	applyWorktreeTestDb,
	TEST_DB_URL_KEY,
} from "../src/test/worktree-test-db";

const RUNS = 3;
const INTEGRATION_TEST_RE = /\.integration\.test\.ts$/;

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
	numPendingTests?: number;
	testResults?: {
		name: string;
		assertionResults?: { status: string }[];
	}[];
};

/**
 * Per selected FILE, why a run that exited 0 still does not count: the file
 * has no result at all, collected no test, or passed none (a suite that
 * skipped for want of a database reads green). A file of permanent
 * `it.skip` / `it.todo` therefore FAILS this gate, as it does the hydration
 * and built-bundle gates: delete the dead file or make it run. A file that
 * passes at least one test but skips others is accepted.
 */
export function fileProblems(
	report: VitestReport | null,
	files: string[],
): string[] {
	if (!report) return ["vitest wrote no JSON report"];
	const problems: string[] = [];
	for (const file of files) {
		const result = report.testResults?.find(
			(r) => r.name === file || r.name.endsWith(`/${file}`),
		);
		if (!result) {
			problems.push(`${file}: not in the report (it did not run)`);
			continue;
		}
		const tests = result.assertionResults ?? [];
		if (tests.length === 0) {
			problems.push(`${file}: collected no test`);
			continue;
		}
		const passed = tests.filter((t) => t.status === "passed").length;
		if (passed === 0) {
			problems.push(`${file}: no test passed (${tests.length} skipped)`);
		}
	}
	return problems;
}

export type Spawned = { status: number | null; stdout: string; stderr: string };

export type Deps = {
	git: (args: string[]) => Spawned;
	/** A fresh, migrated database for run `n`. `drop` is always called. */
	provisionDb: (n: number) => Promise<{ url: string; drop: () => Promise<void> }>;
	reportPath: (n: number) => string;
	runVitest: (args: string[], dbUrl: string) => number | null;
	readReport: (path: string) => VitestReport | null;
	log: (line: string) => void;
	error: (line: string) => void;
};

/** The whole gate. Exit codes: 0 pass or nothing to do, 1 a shuffled run failed, 2 could not run. */
export async function run(
	base: string | undefined,
	deps: Deps,
	seeds: number[] = pickSeeds(RUNS),
): Promise<number> {
	if (!base) {
		deps.error("usage: bun scripts/shuffle-integration-tests.ts <ancestor ref>");
		return 2;
	}
	const diff = deps.git(["diff", "--name-status", "-M", base, "HEAD"]);
	if (diff.status !== 0) {
		deps.error(
			`git diff ${base} HEAD failed (is the history fetched? fetch-depth: 2):\n${diff.stderr}`,
		);
		return 2;
	}
	const files = changedIntegrationTests(diff.stdout);
	if (files.length === 0) {
		deps.log(
			"no changed integration tests: nothing to shuffle (0 files, 0 runs)",
		);
		return 0;
	}
	deps.log(`changed integration tests (${files.length}):`);
	for (const f of files) deps.log(`  ${f}`);

	const failures: { seed: number; dbUrl: string; why: string }[] = [];
	for (const [i, seed] of seeds.entries()) {
		const n = i + 1;
		deps.log(`\n--- shuffled run ${n}/${seeds.length}, seed ${seed} ---`);
		let db: Awaited<ReturnType<Deps["provisionDb"]>>;
		try {
			db = await deps.provisionDb(n);
		} catch (err) {
			failures.push({
				seed,
				dbUrl: "<test database url>",
				why: `could not provision a fresh database: ${err instanceof Error ? err.message : String(err)}`,
			});
			continue;
		}
		try {
			const reportPath = deps.reportPath(n);
			const status = deps.runVitest(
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
				db.url,
			);
			const report = deps.readReport(reportPath);
			const problems = fileProblems(report, files);
			if (status !== 0) {
				failures.push({ seed, dbUrl: db.url, why: `vitest exited ${status}` });
			} else if (problems.length > 0) {
				failures.push({ seed, dbUrl: db.url, why: problems.join("; ") });
			}
			deps.log(
				`run ${n}/${seeds.length} seed ${seed}: ${report?.numTotalTests ?? "?"} total, ${report?.numPassedTests ?? "?"} passed, ${report?.numPendingTests ?? "?"} skipped`,
			);
		} finally {
			await db.drop().catch((err) => {
				deps.error(`could not drop ${db.url}: ${String(err)}`);
			});
		}
	}
	deps.log(
		`\nshuffled integration tests: ${files.length} files, ${seeds.length} runs, seeds ${seeds.join(", ")}, ${failures.length} failed`,
	);
	if (failures.length === 0) return 0;
	for (const f of failures) deps.error(`::error::seed ${f.seed}: ${f.why}`);
	const first = failures[0] as (typeof failures)[number];
	deps.error(
		`Reproduce (against a migrated database of your own): TEST_DATABASE_URL=<url> bunx vitest run --sequence.shuffle --sequence.seed=${first.seed} ${files.join(" ")}`,
	);
	return 1;
}

/** `url` with its database name replaced. */
function withDb(url: string, db: string): string {
	const u = new URL(url);
	u.pathname = `/${db}`;
	return u.toString();
}

function realDeps(): Deps {
	const env = { ...process.env } as Record<string, string | undefined>;
	applyWorktreeTestDb(env);
	const baseUrl = env[TEST_DB_URL_KEY];
	const dir = mkdtempSync(join(tmpdir(), "shuffle-"));
	return {
		git: (args) => {
			const r = spawnSync("git", args, { encoding: "utf8" });
			return { status: r.status, stdout: r.stdout, stderr: r.stderr };
		},
		provisionDb: async (n) => {
			if (!baseUrl) throw new Error("TEST_DATABASE_URL is not set");
			const name = `${decodeURIComponent(new URL(baseUrl).pathname.slice(1))}_shuf${n}`;
			const url = withDb(baseUrl, name);
			const admin = new Client({ connectionString: baseUrl });
			await admin.connect();
			try {
				await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
				await admin.query(`CREATE DATABASE "${name}"`);
			} finally {
				await admin.end();
			}
			const drop = async () => {
				const c = new Client({ connectionString: baseUrl });
				await c.connect();
				try {
					await c.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
				} finally {
					await c.end();
				}
			};
			// The same migration files prod and the Test step's database get.
			const m = spawnSync("bun", ["run", "db:migrate"], {
				stdio: "inherit",
				env: { ...process.env, DATABASE_URL: url },
			});
			if (m.status !== 0) {
				await drop().catch(() => {});
				throw new Error(`db:migrate exited ${m.status}`);
			}
			return { url, drop };
		},
		reportPath: (n) => join(dir, `report-${n}.json`),
		runVitest: (args, dbUrl) =>
			spawnSync("bunx", args, {
				stdio: "inherit",
				env: { ...process.env, [TEST_DB_URL_KEY]: dbUrl },
			}).status,
		readReport: (path) => {
			try {
				return JSON.parse(readFileSync(path, "utf8")) as VitestReport;
			} catch {
				return null;
			}
		},
		log: (line) => console.log(line),
		error: (line) => console.error(line),
	};
}

if (import.meta.main) process.exit(await run(process.argv[2], realDeps()));
