import { describe, expect, it } from "vitest";
import { PATHWAYS_CATALOG } from "#/lib/pathways-catalog";
import {
	DEFAULT_SPEECH_WINDOW,
	PROJECT_SPEECH_WINDOWS,
	projectWindowKey,
	speechWindowForProject,
	windowForProjectId,
} from "#/lib/project-speech-windows";

const catalogProjects = (): string[] => {
	const s = new Set<string>();
	for (const path of PATHWAYS_CATALOG)
		for (const p of path.projects) {
			if (p.series) continue;
			s.add(projectWindowKey(p.name));
		}
	return [...s];
};

describe("project speech windows", () => {
	it("has an entry for every catalog project", () => {
		const missing = catalogProjects().filter(
			(n) => !PROJECT_SPEECH_WINDOWS.has(n),
		);
		expect(missing).toEqual([]);
	});

	it("has no entry that is not a catalog project", () => {
		const names = new Set(catalogProjects());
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

	// #1674's "Not 5-7" table, as absolute literals: a window changed in the
	// source, or reset to the default, fails here.
	it.each([
		["Ice Breaker", 4, 6],
		["Deliver Social Speeches", 3, 4],
		["Write a Compelling Blog", 2, 3],
		["The Power of Humor in an Impromptu Speech", 2, 3],
		["Create a Podcast", 2, 3],
		["Lead in Any Situation", 8, 10],
		["Reflect on Your Path", 10, 12],
		["Managing a Difficult Audience", 10, 15],
		["Question-and-Answer Session", 15, 20],
		["Deliver Your Message with Humor", 18, 22],
		["Prepare to Speak Professionally", 18, 22],
		["Manage Online Meetings", 20, 25],
		["Ethical Leadership", 20, 40],
		["Moderate a Panel Discussion", 20, 40],
	])("pins %s at %i-%i", (name, min, max) => {
		expect(speechWindowForProject(name)).toEqual({ min, max });
	});

	it("defaults to 5-7 for no or an unknown project", () => {
		expect(speechWindowForProject(null)).toEqual(DEFAULT_SPEECH_WINDOW);
		expect(speechWindowForProject("Nope")).toEqual({ min: 5, max: 7 });
	});

	it("windowForProjectId finds a project by id, else 5-7", () => {
		const paths = [
			{
				projects: [
					{ id: "a", name: "Ice Breaker" },
					{ id: "b", name: "Lead in Any Situation" },
				],
			},
		];
		expect(windowForProjectId(paths, "a")).toEqual({ min: 4, max: 6 });
		expect(windowForProjectId(paths, "b")).toEqual({ min: 8, max: 10 });
		expect(windowForProjectId(paths, "zzz")).toEqual(DEFAULT_SPEECH_WINDOW);
		expect(windowForProjectId(paths, null)).toEqual(DEFAULT_SPEECH_WINDOW);
	});
});
