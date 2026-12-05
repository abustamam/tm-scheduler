import { describe, expect, it } from "vitest";
import { dutiesForRole } from "#/lib/role-duties";

// protects=the text a finished task row shows on /me (#1688); fails_when=a
// label drops its value, uses the wrong field, or a duty without one gains it;
// no_claim=that the row renders it (personal-meeting-body.test.tsx).
describe("doneLabel (#1688)", () => {
	const duty = (roleName: string, roleKey: string) =>
		dutiesForRole({ roleName, roleKey })[0];

	it("theme shows the trimmed theme", () => {
		expect(
			duty("Toastmaster of the Day", "toastmaster_of_the_day")?.doneLabel?.({
				theme: "  New Beginnings ",
			}),
		).toBe("Theme: \u201cNew Beginnings\u201d");
	});

	it("word shows the word", () => {
		expect(
			duty("Grammarian", "grammarian")?.doneLabel?.({
				wordOfTheDay: "ebullient",
			}),
		).toBe("Word of the Day: \u201cebullient\u201d");
	});

	it("topics says set, and speech details and timing have none", () => {
		expect(
			duty("Table Topics Master", "table_topics_master")?.doneLabel?.({
				tableTopicsNotes: "x",
			}),
		).toBe("Table Topics: set");
		// Assert the duty EXISTS first: an absent lookup would make the
		// `toBeUndefined` checks below pass vacuously.
		const speaker = duty("Speaker", "speaker");
		const timer = duty("Timer", "timer");
		expect(speaker?.id).toBe("speech_details");
		expect(timer?.id).toBe("timing");
		expect(speaker?.doneLabel).toBeUndefined();
		expect(timer?.doneLabel).toBeUndefined();
	});
});
