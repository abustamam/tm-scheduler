/**
 * The derived qualification verdict (#730).
 *
 * BOUNDARY INSTANTS, in seconds, because that is the unit the row stores. The
 * window is inclusive at both ends — "from 0:30 before green THROUGH 0:30 after
 * red" — so the cases that matter are exactly 4:30 and exactly 7:30, and the
 * single seconds either side of them.
 */
import { describe, expect, it } from "vitest";
import {
	TIMING_VERDICT_LABEL,
	timingVerdict,
	timingVerdictForRow,
} from "./timing-verdict";
import { qualifyingWindow, TIMING_GRACE_MINUTES } from "./timing-window";

/** A standard 5–7 speech. Qualifying window 4:30–7:30. */
const MARKS = { markGreen: 5, markRed: 7 };

describe("a speech against a 5–7 window", () => {
	it("qualifies AT the lower edge, and is under one second below it", () => {
		expect(timingVerdict(270, MARKS, "speech")).toBe("qualified"); // 4:30
		expect(timingVerdict(269, MARKS, "speech")).toBe("under");
	});

	it("qualifies AT the upper edge, and is over one second above it", () => {
		expect(timingVerdict(450, MARKS, "speech")).toBe("qualified"); // 7:30
		expect(timingVerdict(451, MARKS, "speech")).toBe("over");
	});

	it("qualifies across the whole assigned range", () => {
		for (const s of [300, 360, 371, 420]) {
			expect(timingVerdict(s, MARKS, "speech"), `${s}s`).toBe("qualified");
		}
	});

	it("is under at zero", () => {
		expect(timingVerdict(0, MARKS, "speech")).toBe("under");
	});

	it("reads the grace from timing-window rather than restating 0:30", () => {
		// Pins the SOURCE. A hardcoded 30 here would keep every case above green
		// while the printed agenda's own window moved.
		const w = qualifyingWindow(MARKS.markGreen, MARKS.markRed);
		expect(w?.fromMinutes).toBe(5 - TIMING_GRACE_MINUTES);
		expect(w?.toMinutes).toBe(7 + TIMING_GRACE_MINUTES);
		expect(w?.range).toBe("4:30–7:30");
	});
});

describe("a window whose lower edge crosses zero", () => {
	it("never treats a short speech as under when the floor clamps at zero", () => {
		// A 0.25–2 minute beat: green minus the grace is negative, and
		// `qualifyingWindow` clamps it at 0. Everything from the first second on
		// is therefore inside the window, which is the honest reading of a floor
		// the club set below the grace.
		const short = { markGreen: 0.25, markRed: 2 };
		expect(qualifyingWindow(0.25, 2)?.fromMinutes).toBe(0);
		expect(timingVerdict(1, short, "speech")).toBe("qualified");
		expect(timingVerdict(150, short, "speech")).toBe("qualified"); // 2:30
		expect(timingVerdict(151, short, "speech")).toBe("over");
	});
});

describe("marks that do not describe a window", () => {
	it("is unknown when both marks are null", () => {
		expect(
			timingVerdict(371, { markGreen: null, markRed: null }, "speech"),
		).toBe("unknown");
	});

	it("is unknown when only one edge is set", () => {
		// A half-stated window cannot be judged: `speechWindow` is the one rule
		// for that across the app, and inventing the missing edge from a default
		// would mix the club's number with ours.
		expect(timingVerdict(371, { markGreen: 5, markRed: null }, "speech")).toBe(
			"unknown",
		);
		expect(timingVerdict(371, { markGreen: null, markRed: 7 }, "speech")).toBe(
			"unknown",
		);
	});

	it("is unknown at every elapsed time, not merely at the edges", () => {
		for (const s of [0, 1, 371, 100_000]) {
			expect(
				timingVerdict(s, { markGreen: null, markRed: null }, "speech"),
				`${s}s`,
			).toBe("unknown");
		}
	});
});

describe("the verdict is a function of the STORED marks alone", () => {
	it("two rows measured identically against different windows disagree", () => {
		// The property the copied marks buy: an officer who widens the agenda's
		// min/max next month must not re-decide a speech recorded last month, and
		// the only way this function could let them is by reading a live value.
		// It takes marks as an argument, so there is nothing live to read — and
		// this is what makes that observable.
		const at = 460; // 7:40
		expect(timingVerdict(at, { markGreen: 5, markRed: 7 }, "speech")).toBe(
			"over",
		);
		expect(timingVerdict(at, { markGreen: 5, markRed: 8 }, "speech")).toBe(
			"qualified",
		);
	});
});

describe("TIMING_VERDICT_LABEL", () => {
	it("names every verdict, so a new one cannot print blank", () => {
		expect(Object.keys(TIMING_VERDICT_LABEL).sort()).toEqual([
			"over",
			"qualified",
			"under",
			"unknown",
		]);
		for (const label of Object.values(TIMING_VERDICT_LABEL)) {
			expect(label.trim()).not.toBe("");
		}
	});
});

describe("a Table Topics answer against the club's window (#1696)", () => {
	const WINDOW = { windowMinSeconds: 60, windowMaxSeconds: 120 };

	it("has no lower grace: 59 is under, 60 qualifies", () => {
		// protects=the minimum is the window min exactly (maintainer decision 2026-12-09); fails_when=a lower grace is applied or the min comparison becomes <=; no_claim=the upper bound
		expect(timingVerdict(59, WINDOW, "tableTopics")).toBe("under");
		expect(timingVerdict(60, WINDOW, "tableTopics")).toBe("qualified");
	});

	it("has the 30 s upper grace: 150 qualifies, 151 is over", () => {
		// protects=the stored verdict agrees with the live clock's tableTopicsLastQualifyingSeconds; fails_when=the grace is dropped (121 over) or widened, or > becomes >=; no_claim=the lower bound
		expect(timingVerdict(120, WINDOW, "tableTopics")).toBe("qualified");
		expect(timingVerdict(121, WINDOW, "tableTopics")).toBe("qualified");
		expect(timingVerdict(150, WINDOW, "tableTopics")).toBe("qualified");
		expect(timingVerdict(151, WINDOW, "tableTopics")).toBe("over");
	});

	it("is unknown with no window, and with a half-stated one", () => {
		// protects=an absent window is reported, not invented; fails_when=null bounds are read as 0 or as open; no_claim=a club's default window
		const none = { windowMinSeconds: null, windowMaxSeconds: null };
		expect(timingVerdict(90, none, "tableTopics")).toBe("unknown");
		expect(
			timingVerdict(
				90,
				{ windowMinSeconds: 60, windowMaxSeconds: null },
				"tableTopics",
			),
		).toBe("unknown");
	});

	it("does not apply the speech grace: 4:30 on a 1:00-2:00 window is over", () => {
		// protects=the two rules stay separate; fails_when=tableTopics falls through to the speech path; no_claim=the speech rule itself
		expect(timingVerdict(270, WINDOW, "tableTopics")).toBe("over");
	});
});

describe("timingVerdictForRow picks the kind from the row", () => {
	it("judges a row with a Table Topics speaker by its window, never its marks", () => {
		// protects=the three callers share one decision; fails_when=a speaker row is judged as a speech (marks null = unknown) or a slot row as Table Topics; no_claim=the labels
		const tt = {
			tableTopicsSpeakerId: "s",
			markGreen: null,
			markRed: null,
			windowMinSeconds: 60,
			windowMaxSeconds: 120,
		};
		expect(timingVerdictForRow(120, tt)).toBe("qualified");
		expect(timingVerdictForRow(150, tt)).toBe("qualified");
		expect(timingVerdictForRow(151, tt)).toBe("over");
		const slotRow = { tableTopicsSpeakerId: null, markGreen: 5, markRed: 7 };
		expect(timingVerdictForRow(450, slotRow)).toBe("qualified");
		expect(timingVerdictForRow(451, slotRow)).toBe("over");
		// An offline snapshot with no Table Topics fields at all is a slot row.
		expect(timingVerdictForRow(300, { markGreen: 5, markRed: 7 })).toBe(
			"qualified",
		);
	});
});
