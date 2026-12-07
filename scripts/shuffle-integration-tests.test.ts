import { describe, expect, it } from "vitest";
import {
	changedIntegrationTests,
	emptyRunReason,
	pickSeeds,
} from "./shuffle-integration-tests";

const t = (...cols: string[]) => cols.join("\t");

describe("changedIntegrationTests", () => {
	it("keeps added and modified integration tests", () => {
		const out = changedIntegrationTests(
			[
				t("A", "src/server/a.integration.test.ts"),
				t("M", "src/server/b.integration.test.ts"),
			].join("\n"),
		);
		expect(out).toEqual([
			"src/server/a.integration.test.ts",
			"src/server/b.integration.test.ts",
		]);
	});

	it("drops deleted files", () => {
		expect(
			changedIntegrationTests(t("D", "src/server/gone.integration.test.ts")),
		).toEqual([]);
	});

	it("takes the new path of a rename, and of a copy", () => {
		expect(
			changedIntegrationTests(
				[
					t("R087", "src/old.integration.test.ts", "src/new.integration.test.ts"),
					t("C100", "src/x.integration.test.ts", "src/y.integration.test.ts"),
				].join("\n"),
			),
		).toEqual(["src/new.integration.test.ts", "src/y.integration.test.ts"]);
	});

	it("ignores a file renamed AWAY from the integration suffix, and non-integration tests", () => {
		expect(
			changedIntegrationTests(
				[
					t("R090", "src/a.integration.test.ts", "src/a.test.ts"),
					t("M", "src/unit.test.ts"),
					t("M", "src/server/logic.ts"),
					t("M", "src/e.integration.test.tsx"),
					t("M", "docs/integration.test.ts.md"),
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
					t("M", "b.integration.test.ts"),
					t("M", "a.integration.test.ts"),
					t("M", "b.integration.test.ts"),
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

describe("emptyRunReason", () => {
	it("flags a run that collected nothing or passed nothing", () => {
		expect(emptyRunReason({})).toMatch(/zero tests/);
		expect(emptyRunReason({ numTotalTests: 0 })).toMatch(/zero tests/);
		expect(
			emptyRunReason({ numTotalTests: 4, numPassedTests: 0, numPendingTests: 4 }),
		).toMatch(/no test passed \(4 skipped\)/);
	});

	it("accepts a run with passing tests", () => {
		expect(emptyRunReason({ numTotalTests: 4, numPassedTests: 4 })).toBeNull();
	});
});
