import { describe, expect, it } from "vitest";
import {
	AGENDA_COPIES,
	clampAgendaCopies,
	clampPosterCopies,
	DEFAULT_AGENDA_COPIES,
	DEFAULT_WORD_POSTER_COPIES,
	defaultPacketSelection,
	PACKET_PIECES,
	packetPageCount,
	WORD_POSTER_COPIES,
} from "./meeting-packet";

const ROLE_KEYS_SIX = [
	"toastmaster",
	"timer",
	"ah-counter",
	"grammarian",
	"ballot-counter",
	"general-evaluator",
] as const;

/** A club running everything, so each test turns exactly one thing off. */
const ALL_ROLES = [
	{ key: "toastmaster_of_the_day", name: "Toastmaster of the Day" },
	{ key: "timer", name: "Timer" },
	{ key: "ah_counter", name: "Ah-Counter" },
	{ key: "grammarian", name: "Grammarian" },
	{ key: "vote_counter", name: "Vote Counter" },
	{ key: "general_evaluator", name: "General Evaluator" },
];
const ctx = (
	over: Partial<Parameters<typeof defaultPacketSelection>[0]> = {},
) =>
	defaultPacketSelection({
		roles: ALL_ROLES,
		usesDigitalVoting: false,
		hasWord: true,
		defaultPrintLayout: "grid",
		...over,
	});

describe("defaultPacketSelection", () => {
	it("offers every piece to a club that runs every role", () => {
		expect(ctx()).toEqual([
			"word-poster",
			"toastmaster",
			"timer",
			"ah-counter",
			"grammarian",
			"ballot-counter",
			"general-evaluator",
		]);
	});

	/**
	 * The first of the two cases that decided this feature: "our club doesn't
	 * have general evaluator yet so we don't want that either". No configuration
	 * — the club's role slots already say so.
	 */
	it("drops a sheet whose role the club does not run", () => {
		const roles = ALL_ROLES.filter((r) => r.key !== "general_evaluator");
		expect(ctx({ roles })).not.toContain("general-evaluator");
		// …and keeps everything else, so this is a narrowing rather than a reset.
		expect(ctx({ roles })).toContain("timer");
	});

	/**
	 * The second: "we have digital voting -- we dont need ballot counter tally.
	 * But it's good to have for clubs that don't do digital voting."
	 *
	 * Both halves asserted, because dropping it unconditionally would satisfy
	 * the first half and break the second — which is the whole reason this is a
	 * derivation and not a deletion.
	 */
	it("drops the ballot tally for a club using digital voting, and keeps it otherwise", () => {
		expect(ctx({ usesDigitalVoting: true })).not.toContain("ballot-counter");
		expect(ctx({ usesDigitalVoting: false })).toContain("ballot-counter");
	});

	it("does not resurrect the tally for a club that runs no Vote Counter", () => {
		// The digital-voting rule only ever REMOVES. A club with no such role gets
		// no sheet whether it votes on paper or not.
		const roles = ALL_ROLES.filter((r) => r.key !== "vote_counter");
		expect(ctx({ roles, usesDigitalVoting: false })).not.toContain(
			"ballot-counter",
		);
	});

	it("omits the poster when the meeting has no word", () => {
		// A poster of nothing is a blank sheet.
		expect(ctx({ hasWord: false })).not.toContain("word-poster");
	});

	it("puts the poster first — it goes on the wall before anything else", () => {
		expect(ctx()[0]).toBe("word-poster");
	});

	it("offers nothing to a club running no roles and no word", () => {
		expect(ctx({ roles: [], hasWord: false })).toEqual([]);
	});
});

describe("clampPosterCopies", () => {
	it("defaults to three, the number that was actually asked for", () => {
		// "3 pieces of paper that have the same thing, so we can put it in various
		// places of the meeting room" — a property of the room, not the roster.
		expect(DEFAULT_WORD_POSTER_COPIES).toBe(3);
	});

	it("bounds the count, because copies multiply pages on a synchronous render", () => {
		expect(clampPosterCopies(9999)).toBe(WORD_POSTER_COPIES.max);
		expect(clampPosterCopies(-5)).toBe(WORD_POSTER_COPIES.min);
		// An absolute ceiling, not a comparison with the constant it guards: the
		// latter passes for every value including one that reintroduces the cost.
		expect(WORD_POSTER_COPIES.max).toBeLessThanOrEqual(20);
	});

	it("survives the values a query string can actually carry", () => {
		// Non-finite falls back to the DEFAULT, not to the max. Both are "safe" in
		// the render-cost sense, but they differ in what the user gets: a garbled
		// `?copies=` should print the three sheets they expected, not twelve.
		expect(clampPosterCopies(Number.NaN)).toBe(DEFAULT_WORD_POSTER_COPIES);
		expect(clampPosterCopies(Number.POSITIVE_INFINITY)).toBe(
			DEFAULT_WORD_POSTER_COPIES,
		);
		// A finite over-large number IS a real request, so it clamps rather than
		// resetting — the distinction is deliberate.
		expect(clampPosterCopies(9999)).toBe(WORD_POSTER_COPIES.max);
		expect(clampPosterCopies(2.9)).toBe(2);
	});
});

describe("packetPageCount", () => {
	it("counts one page per sheet plus one per poster copy", () => {
		expect(packetPageCount(["word-poster", "timer", "grammarian"], 3)).toBe(5);
	});

	it("ignores the copy count when the poster is not selected", () => {
		expect(packetPageCount(["timer"], 12)).toBe(1);
	});

	it("bounds the total through the same clamp the renderer uses", () => {
		expect(packetPageCount(["word-poster"], 9999)).toBe(WORD_POSTER_COPIES.max);
	});

	// #1166: a blank after every page but the last, so n pages become 2n - 1.
	describe("duplex", () => {
		it("adds nothing to an empty packet", () => {
			expect(packetPageCount([], 3, true)).toBe(0);
			expect(packetPageCount(["word-poster"], 0, true)).toBe(0);
		});

		it("adds nothing to a single page: there is no next sheet to separate", () => {
			expect(packetPageCount(["timer"], 3, true)).toBe(1);
			expect(packetPageCount(["word-poster"], 1, true)).toBe(1);
		});

		it("puts a blank between sheets: two sheets are three pages", () => {
			expect(packetPageCount(["timer", "grammarian"], 3, true)).toBe(3);
		});

		it("counts blanks between poster copies too, and is off unless asked", () => {
			// 3 posters + 5 one-page sheets + the 2-page GE = 10 pages; 8 blanks
			// (every odd group but the last, and the GE needs none): 18.
			const six = ROLE_KEYS_SIX;
			expect(packetPageCount(["word-poster", ...six], 3, true)).toBe(18);
			expect(packetPageCount(["word-poster", ...six], 3)).toBe(10);
			expect(packetPageCount(["word-poster", ...six], 3, false)).toBe(10);
		});

		it("bounds the whole packet at 36 pages: 19 content pages plus 17 blanks", () => {
			const everything = PACKET_PIECES.map((p) => p.key);
			expect(packetPageCount(everything, 99999, true)).toBe(36);
		});

		// protects=packetPageCount agreeing with the layout for the four
		// selections AC5 names; fails_when=it still counts the GE as one page or
		// puts a blank after the two-page sheet; no_claim=the rendered /Count (the
		// packet-pdf integration test compares the two).
		it("counts the General Evaluator as two pages with no blank inside its leaf", () => {
			const six = ROLE_KEYS_SIX;
			// 5 one-page sheets + GE: 7 content, 5 blanks (all but GE, the last).
			expect(packetPageCount([...six], 3, true)).toBe(12);
			expect(packetPageCount([...six], 3)).toBe(7);
			// GE alone: two pages, no blank.
			expect(packetPageCount(["general-evaluator"], 3, true)).toBe(2);
			expect(packetPageCount(["general-evaluator"], 3)).toBe(2);
			// 2 posters, then GE: poster, blank, poster, blank, GE x2 = 6.
			expect(
				packetPageCount(["word-poster", "general-evaluator"], 2, true),
			).toBe(6);
			// GE in the middle: timer, blank, GE x2, grammarian = 5 (GE is even, so
			// no blank after it).
			expect(
				packetPageCount(["timer", "general-evaluator", "grammarian"], 3, true),
			).toBe(5);
		});
	});
});

describe("clampAgendaCopies (#1166)", () => {
	it("floors, then clamps into 0..60", () => {
		expect(clampAgendaCopies(2.7)).toBe(2);
		// The literal beside the constant: only the literal can fail if the cap moves.
		expect(clampAgendaCopies(75)).toBe(60);
		expect(AGENDA_COPIES.max).toBe(60);
		expect(clampAgendaCopies(60)).toBe(60);
		expect(clampAgendaCopies(-4)).toBe(AGENDA_COPIES.min);
		expect(clampAgendaCopies(0)).toBe(0);
	});

	it("reads an empty field (NaN) as the default, not as zero", () => {
		expect(clampAgendaCopies(Number.NaN)).toBe(DEFAULT_AGENDA_COPIES);
		expect(clampAgendaCopies(Number.POSITIVE_INFINITY)).toBe(
			DEFAULT_AGENDA_COPIES,
		);
		expect(DEFAULT_AGENDA_COPIES).toBe(20);
	});
});

describe("PACKET_PIECES", () => {
	it("offers the poster plus every role sheet, with no duplicates", () => {
		const keys = PACKET_PIECES.map((p) => p.key);
		expect(keys).toContain("word-poster");
		expect(new Set(keys).size).toBe(keys.length);
		expect(keys).toHaveLength(7);
	});
});

/**
 * Roles with a NULL key — a genuinely custom club role, and every role
 * definition predating the #368 key backfill.
 *
 * A key-only match looks correct and silently tells such a club it runs no
 * Timer, so the packet opens with the Timer's log unticked. This is the same
 * key-or-name rule `matchesRole` uses; the test exists because the seeded
 * fixture in `packet-pdf.integration.test.ts` has exactly this shape and
 * caught it.
 */
describe("defaultPacketSelection with unkeyed roles", () => {
	it("matches on NAME when a role definition carries no key", () => {
		expect(
			defaultPacketSelection({
				roles: [{ key: null, name: "Timer" }],
				usesDigitalVoting: false,
				hasWord: false,
				defaultPrintLayout: "grid",
			}),
		).toEqual(["timer"]);
	});

	it("matches a name case-insensitively, as matchesRole does", () => {
		expect(
			defaultPacketSelection({
				roles: [{ key: null, name: "ah-COUNTER" }],
				usesDigitalVoting: false,
				hasWord: false,
				defaultPrintLayout: "grid",
			}),
		).toEqual(["ah-counter"]);
	});

	it("prefers the key when there is one, so a renamed role still matches", () => {
		// A club that renamed Timer to "Timekeeper" keeps its key, and the sheet
		// follows the key rather than the label (#445).
		expect(
			defaultPacketSelection({
				roles: [{ key: "timer", name: "Timekeeper" }],
				usesDigitalVoting: false,
				hasWord: false,
				defaultPrintLayout: "grid",
			}),
		).toEqual(["timer"]);
	});

	it("takes either canonical name for the Toastmaster of the Day", () => {
		// The one sheet whose role answers to two canonical names (#719). Both are
		// read off `meeting-roles.ts` rather than restated here, so the packet's
		// derivation and the app's capability check cannot disagree about which
		// unkeyed role is the host.
		for (const name of ["Toastmaster of the Day", "toastmaster"]) {
			expect(
				defaultPacketSelection({
					roles: [{ key: null, name }],
					usesDigitalVoting: false,
					hasWord: false,
					defaultPrintLayout: "grid",
				}),
				name,
			).toEqual(["toastmaster"]);
		}
		// …and the look-alikes #464 closed are still not the host.
		expect(
			defaultPacketSelection({
				roles: [{ key: null, name: "Toastmaster Evaluator" }],
				usesDigitalVoting: false,
				hasWord: false,
				defaultPrintLayout: "grid",
			}),
		).toEqual([]);
	});

	it("does not match an unrelated custom role by accident", () => {
		expect(
			defaultPacketSelection({
				roles: [{ key: null, name: "Joke Master" }],
				usesDigitalVoting: false,
				hasWord: false,
				defaultPrintLayout: "grid",
			}),
		).toEqual([]);
	});
});
