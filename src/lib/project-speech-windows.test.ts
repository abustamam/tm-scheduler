import { describe, expect, it } from "vitest";
import { PATHWAYS_CATALOG } from "#/lib/pathways-catalog";
import {
	DEFAULT_SPEECH_WINDOW,
	PROJECT_SPEECH_WINDOWS,
	speechWindowForProject,
} from "#/lib/project-speech-windows";

const catalogProjects = (): string[] => {
	const s = new Set<string>();
	for (const path of PATHWAYS_CATALOG)
		for (const p of path.projects) {
			if (p.series) continue;
			s.add(p.name.replace(/\s*\(Legacy\)\s*$/, ""));
		}
	return [...s];
};

describe("project speech windows", () => {
	it("has an entry for every catalog project", () => {
		const missing = catalogProjects().filter(
			(n) => !PROJECT_SPEECH_WINDOWS.has(n.trim().toLowerCase()),
		);
		expect(missing).toEqual([]);
	});

	it("has no entry that is not a catalog project", () => {
		const names = new Set(catalogProjects().map((n) => n.toLowerCase()));
		expect(
			[...PROJECT_SPEECH_WINDOWS.keys()].filter((k) => !names.has(k)),
		).toEqual([]);
	});

	it("every window has min < max", () => {
		for (const [name, w] of PROJECT_SPEECH_WINDOWS)
			expect(w.min, name).toBeLessThan(w.max);
	});

	it("matches the evaluation forms", () => {
		expect(speechWindowForProject("Ice Breaker")).toEqual({ min: 4, max: 6 });
		expect(speechWindowForProject("Motivate Others")).toEqual({
			min: 5,
			max: 7,
		});
		expect(speechWindowForProject("Lead in Any Situation")).toEqual({
			min: 8,
			max: 10,
		});
		expect(speechWindowForProject("Ice Breaker (Legacy)")).toEqual({
			min: 4,
			max: 6,
		});
	});

	it("defaults to 5-7 for no or an unknown project", () => {
		expect(speechWindowForProject(null)).toEqual(DEFAULT_SPEECH_WINDOW);
		expect(speechWindowForProject("Nope")).toEqual({ min: 5, max: 7 });
	});
});
