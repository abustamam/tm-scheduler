import { describe, expect, it } from "vitest";
import {
	changedIntegrationTests,
	type Deps,
	fileProblems,
	pickSeeds,
	run,
	type VitestReport,
} from "./shuffle-integration-tests";

const nameStatusLine = (...cols: string[]) => cols.join("\t");

describe("changedIntegrationTests", () => {
	it("keeps added and modified integration tests", () => {
		const out = changedIntegrationTests(
			[
				nameStatusLine("A", "src/server/a.integration.test.ts"),
				nameStatusLine("M", "src/server/b.integration.test.ts"),
			].join("\n"),
		);
		expect(out).toEqual([
			"src/server/a.integration.test.ts",
			"src/server/b.integration.test.ts",
		]);
	});

	it("drops deleted files", () => {
		expect(
			changedIntegrationTests(nameStatusLine("D", "src/server/gone.integration.test.ts")),
		).toEqual([]);
	});

	it("takes the new path of a rename, and of a copy", () => {
		expect(
			changedIntegrationTests(
				[
					nameStatusLine("R087", "src/old.integration.test.ts", "src/new.integration.test.ts"),
					nameStatusLine("C100", "src/x.integration.test.ts", "src/y.integration.test.ts"),
				].join("\n"),
			),
		).toEqual(["src/new.integration.test.ts", "src/y.integration.test.ts"]);
	});

	it("ignores a file renamed AWAY from the integration suffix, and non-integration tests", () => {
		expect(
			changedIntegrationTests(
				[
					nameStatusLine("R090", "src/a.integration.test.ts", "src/a.test.ts"),
					nameStatusLine("M", "src/unit.test.ts"),
					nameStatusLine("M", "src/server/logic.ts"),
					nameStatusLine("M", "src/e.integration.test.tsx"),
					nameStatusLine("M", "docs/integration.test.ts.md"),
				].join("\n"),
			),
		).toEqual([]);
	});

	it("is empty for empty output, and de-duplicates and sorts", () => {
		expect(changedIntegrationTests("")).toEqual([]);
		expect(changedIntegrationTests("\n\n")).toEqual([]);
		expect(
			changedIntegrationTests(
				[
					nameStatusLine("M", "b.integration.test.ts"),
					nameStatusLine("M", "a.integration.test.ts"),
					nameStatusLine("M", "b.integration.test.ts"),
				].join("\n"),
			),
		).toEqual(["a.integration.test.ts", "b.integration.test.ts"]);
	});

	it("tolerates CRLF line endings", () => {
		expect(
			changedIntegrationTests("M\ta.integration.test.ts\r\nD\tb.integration.test.ts\r\n"),
		).toEqual(["a.integration.test.ts"]);
	});
});

describe("pickSeeds", () => {
	it("returns the requested number of distinct positive integers", () => {
		const seeds = pickSeeds(3);
		expect(new Set(seeds).size).toBe(3);
		for (const s of seeds) {
			expect(Number.isInteger(s)).toBe(true);
			expect(s).toBeGreaterThan(0);
		}
	});

	it("redraws on a collision", () => {
		const draws = [0.5, 0.5, 0.25, 0.75];
		let i = 0;
		const seeds = pickSeeds(3, () => draws[i++] ?? 0.9);
		expect(new Set(seeds).size).toBe(3);
	});
});

const FILE = "src/a.integration.test.ts";
const OTHER = "src/b.integration.test.ts";

/** A vitest JSON report: one entry per file, with its tests' statuses. */
function report(files: Record<string, string[]>): VitestReport {
	return {
		numTotalTests: Object.values(files).flat().length,
		numPassedTests: Object.values(files)
			.flat()
			.filter((s) => s === "passed").length,
		numPendingTests: Object.values(files)
			.flat()
			.filter((s) => s !== "passed").length,
		testResults: Object.entries(files).map(([name, statuses]) => ({
			name: `/repo/${name}`,
			assertionResults: statuses.map((status) => ({ status })),
		})),
	};
}

describe("fileProblems", () => {
	it("accepts files that each passed a test, even if they skipped others", () => {
		expect(
			fileProblems(report({ [FILE]: ["passed", "skipped"], [OTHER]: ["passed"] }), [
				FILE,
				OTHER,
			]),
		).toEqual([]);
	});

	it("flags a missing report, a file absent from it, an empty file and an all-skipped file", () => {
		expect(fileProblems(null, [FILE])).toEqual(["vitest wrote no JSON report"]);
		expect(fileProblems(report({ [OTHER]: ["passed"] }), [FILE])).toEqual([
			`${FILE}: not in the report (it did not run)`,
		]);
		expect(fileProblems(report({ [FILE]: [] }), [FILE])).toEqual([
			`${FILE}: collected no test`,
		]);
		expect(
			fileProblems(report({ [FILE]: ["skipped", "todo"] }), [FILE]),
		).toEqual([`${FILE}: no test passed (2 skipped)`]);
	});

	it("catches the one dead file in a run where the others passed", () => {
		expect(
			fileProblems(report({ [FILE]: ["passed"], [OTHER]: ["skipped"] }), [
				FILE,
				OTHER,
			]),
		).toEqual([`${OTHER}: no test passed (1 skipped)`]);
	});
});

type Calls = {
	git: string[][];
	vitest: { args: string[]; db: string }[];
	provisioned: number[];
	dropped: number[];
	out: string[];
	err: string[];
};

function fakeDeps(opts: {
	diff?: { status: number | null; stdout: string; stderr?: string };
	statuses?: (number | null)[];
	reports?: (VitestReport | null)[];
	provisionFails?: boolean;
}): { deps: Deps; calls: Calls } {
	const calls: Calls = {
		git: [],
		vitest: [],
		provisioned: [],
		dropped: [],
		out: [],
		err: [],
	};
	let v = 0;
	const deps: Deps = {
		git: (args) => {
			calls.git.push(args);
			const d = opts.diff ?? { status: 0, stdout: `M\t${FILE}\n` };
			return { stderr: "", ...d };
		},
		provisionDb: async (n) => {
			if (opts.provisionFails) throw new Error("no server");
			calls.provisioned.push(n);
			return {
				url: `postgresql://x/db_${n}`,
				drop: async () => {
					calls.dropped.push(n);
				},
			};
		},
		reportPath: (n) => `report-${n}.json`,
		runVitest: (args, db) => {
			calls.vitest.push({ args, db });
			const s = opts.statuses?.[v] ?? 0;
			v++;
			return s;
		},
		readReport: (path) => {
			const i = Number(/report-(\d)/.exec(path)?.[1]) - 1;
			const r = opts.reports ? opts.reports[i] : report({ [FILE]: ["passed"] });
			return r ?? null;
		},
		log: (l) => calls.out.push(l),
		error: (l) => calls.err.push(l),
	};
	return { deps, calls };
}

describe("run", () => {
	it("exits 2 with usage when no base ref is given", async () => {
		const { deps, calls } = fakeDeps({});
		expect(await run(undefined, deps, [1, 2, 3])).toBe(2);
		expect(calls.git).toEqual([]);
	});

	it("exits 2, and runs nothing, when git diff fails (shallow history)", async () => {
		const { deps, calls } = fakeDeps({
			diff: { status: 128, stdout: "", stderr: "bad revision" },
		});
		expect(await run("HEAD^1", deps, [1, 2, 3])).toBe(2);
		expect(calls.vitest).toEqual([]);
		expect(calls.err.join("\n")).toContain("bad revision");
	});

	it("exits 0 and runs nothing when no integration test changed", async () => {
		const { deps, calls } = fakeDeps({
			diff: { status: 0, stdout: "M\tsrc/logic.ts\nD\tsrc/gone.integration.test.ts\n" },
		});
		expect(await run("HEAD^1", deps, [1, 2, 3])).toBe(0);
		expect(calls.vitest).toEqual([]);
		expect(calls.provisioned).toEqual([]);
		expect(calls.out.join("\n")).toContain("no changed integration tests");
	});

	it("runs each seed on its own fresh database, then drops it, and passes", async () => {
		const { deps, calls } = fakeDeps({});
		expect(await run("HEAD^1", deps, [11, 22, 33])).toBe(0);
		expect(calls.git).toEqual([["diff", "--name-status", "-M", "HEAD^1", "HEAD"]]);
		expect(calls.vitest.map((c) => c.db)).toEqual([
			"postgresql://x/db_1",
			"postgresql://x/db_2",
			"postgresql://x/db_3",
		]);
		for (const [i, seed] of [11, 22, 33].entries()) {
			const args = calls.vitest[i]?.args ?? [];
			expect(args).toContain("--sequence.shuffle");
			expect(args).toContain(`--sequence.seed=${seed}`);
			expect(args).toContain(FILE);
		}
		expect(calls.dropped).toEqual([1, 2, 3]);
	});

	it("fails with the real seed and file in the repro when vitest exits non-zero, and still drops the database", async () => {
		const { deps, calls } = fakeDeps({ statuses: [0, 1, 0] });
		expect(await run("HEAD^1", deps, [11, 22, 33])).toBe(1);
		const err = calls.err.join("\n");
		expect(err).toContain("seed 22: vitest exited 1");
		expect(err).toContain(`--sequence.seed=22 ${FILE}`);
		expect(err).not.toMatch(/<seed>|<file>/);
		expect(calls.dropped).toEqual([1, 2, 3]);
	});

	it("fails a run that exited 0 but left a selected file with no passing test", async () => {
		const { deps, calls } = fakeDeps({
			diff: { status: 0, stdout: `M\t${FILE}\nA\t${OTHER}\n` },
			reports: [
				report({ [FILE]: ["passed"], [OTHER]: ["passed"] }),
				report({ [FILE]: ["passed"], [OTHER]: ["skipped"] }),
				report({ [FILE]: ["passed"], [OTHER]: ["passed"] }),
			],
		});
		expect(await run("HEAD^1", deps, [1, 2, 3])).toBe(1);
		expect(calls.err.join("\n")).toContain(`seed 2: ${OTHER}: no test passed`);
	});

	it("fails a run that exited 0 but wrote no report", async () => {
		const { deps } = fakeDeps({ reports: [null, null, null] });
		expect(await run("HEAD^1", deps, [1, 2, 3])).toBe(1);
	});

	it("fails, without running vitest, when a fresh database cannot be provisioned", async () => {
		const { deps, calls } = fakeDeps({ provisionFails: true });
		expect(await run("HEAD^1", deps, [1, 2, 3])).toBe(1);
		expect(calls.vitest).toEqual([]);
		expect(calls.err.join("\n")).toContain("could not provision a fresh database: no server");
	});
});
