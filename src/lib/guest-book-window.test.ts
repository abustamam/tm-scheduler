import { describe, expect, it } from "vitest";
import {
	formatOpensIn,
	GUEST_BOOK_GRACE_AFTER_MS,
	GUEST_BOOK_GRACE_BEFORE_MS,
	hasMeetingGuestLink,
	isAtMeetingNow,
	type MeetingGuestBookPhase,
	meetingGuestBookOpensAt,
	meetingGuestBookPhase,
} from "./guest-book-window";
import type { MeetingStatus } from "./meeting-lifecycle";

const MIN = 60 * 1000;
/** A meeting at a fixed instant, so no test depends on the wall clock. */
const START = new Date("2026-08-13T19:00:00-05:00");
const LEN = 90;
const at = (offsetMin: number) => new Date(START.getTime() + offsetMin * MIN);

describe("isAtMeetingNow", () => {
	it("counts a signature during the meeting", () => {
		expect(isAtMeetingNow(START, LEN, at(0))).toBe(true);
		expect(isAtMeetingNow(START, LEN, at(45))).toBe(true);
		expect(isAtMeetingNow(START, LEN, at(LEN))).toBe(true);
	});

	it("counts the officer setting up before the start", () => {
		// The #374 case: VPM opens the guest book at 18:45 for a 19:00 meeting.
		expect(isAtMeetingNow(START, LEN, at(-15))).toBe(true);
		expect(isAtMeetingNow(START, LEN, at(-89))).toBe(true);
	});

	it("counts guests mingling just after the close", () => {
		expect(isAtMeetingNow(START, LEN, at(LEN + 30))).toBe(true);
	});

	/**
	 * The FALSE POSITIVE the calendar-day version allowed. A guest following the
	 * public "Planning a visit?" link at 21:35, after a 19:00–20:30 meeting, was
	 * stamped `present` because the DATE still matched — putting someone who was
	 * never in the room into that meeting's official minutes.
	 */
	it("does NOT count a signature well after the meeting ended", () => {
		expect(isAtMeetingNow(START, LEN, at(LEN + 61))).toBe(false);
		expect(isAtMeetingNow(START, LEN, at(LEN + 240))).toBe(false);
	});

	it("does NOT count a signature days early", () => {
		expect(isAtMeetingNow(START, LEN, at(-7 * 24 * 60))).toBe(false);
		expect(isAtMeetingNow(START, LEN, at(-91))).toBe(false);
	});

	/**
	 * The FALSE NEGATIVE the calendar-day version caused, and the reason this is
	 * an absolute-time window.
	 *
	 * `clubs.timezone` defaults to `America/Chicago`, so for a club outside US
	 * Central a meeting and a signature taken minutes apart can land on
	 * DIFFERENT Chicago dates — and the real visit vanished. #547 made the
	 * column settable, which does not close this: a new club is still created
	 * without one, and a wrong or mid-season-changed zone reproduces it.
	 * Expressed in absolute time, no timezone is consulted at all, so the
	 * calendar day either instant falls on stops mattering.
	 */
	it("counts a mid-meeting visit that crosses midnight in the STORED timezone", () => {
		// A Pacific club, but `clubs.timezone` says America/Chicago (the schema
		// default, which a new club is still created on). The meeting starts
		// 21:30 PDT = 23:30 CDT, and the guest signs 45 minutes in, at 22:15 PDT
		// = 00:15 CDT — the NEXT Chicago date. The old date-key compare dropped
		// this guest while they were still in the room. Absolute time does not
		// care which calendar day either instant lands on.
		const start = new Date("2026-08-13T21:30:00-07:00");
		const signsAt = new Date("2026-08-13T22:15:00-07:00");
		expect(isAtMeetingNow(start, 90, signsAt)).toBe(true);
	});

	it("handles a meeting that straddles local midnight", () => {
		const lateStart = new Date("2026-08-13T23:30:00-05:00");
		const signsAt = new Date("2026-08-14T00:10:00-05:00"); // next calendar day
		expect(isAtMeetingNow(lateStart, 90, signsAt)).toBe(true);
	});

	it("scales its window with the meeting's own length", () => {
		// A 30-minute meeting closes earlier than a 120-minute one.
		const short = at(30 + 61);
		expect(isAtMeetingNow(START, 30, short)).toBe(false);
		expect(isAtMeetingNow(START, 120, short)).toBe(true);
	});

	/**
	 * ABSOLUTE ceilings on the constants, not assertions stated relative to them
	 * — a relative assertion passes for every value including one that
	 * reintroduces the bug (CLAUDE.md coverage trap 5). The upper bounds are what
	 * keep the window from swallowing an adjacent day's meeting; the lower bounds
	 * are what keep a real early/late arrival counted.
	 */
	it("keeps the grace windows within sane absolute bounds", () => {
		expect(GUEST_BOOK_GRACE_BEFORE_MS).toBeGreaterThanOrEqual(30 * MIN);
		expect(GUEST_BOOK_GRACE_BEFORE_MS).toBeLessThanOrEqual(3 * 60 * MIN);
		expect(GUEST_BOOK_GRACE_AFTER_MS).toBeGreaterThanOrEqual(15 * MIN);
		expect(GUEST_BOOK_GRACE_AFTER_MS).toBeLessThanOrEqual(3 * 60 * MIN);
		// Combined, the window must not span half a day, or two meetings on one
		// day become indistinguishable.
		const widest = GUEST_BOOK_GRACE_BEFORE_MS + GUEST_BOOK_GRACE_AFTER_MS;
		expect(widest).toBeLessThan(6 * 60 * MIN);
	});
});

describe("meetingGuestBookPhase (#1690)", () => {
	const phaseAt = (
		offsetMs: number,
		status: MeetingStatus = "scheduled",
	): MeetingGuestBookPhase =>
		meetingGuestBookPhase(
			{ scheduledAt: START, lengthMinutes: LEN, status },
			new Date(START.getTime() + offsetMs),
		);
	const BEFORE = GUEST_BOOK_GRACE_BEFORE_MS;
	const END = LEN * MIN;
	const AFTER = GUEST_BOOK_GRACE_AFTER_MS;

	it("is early one millisecond before the window opens", () => {
		// protects=a guest 1ms before start-90m is shown the countdown, not the form
		// fails_when=the lower bound is inclusive of that instant (off by one)
		// no_claim=says nothing about the server's own re-check; pure function, no DB
		expect(phaseAt(-BEFORE - 1)).toBe("early");
	});

	it("is open at exactly start - 90 minutes", () => {
		// protects=the opening instant is inside the window, like isAtMeetingNow
		// fails_when=the opening boundary is exclusive
		// no_claim=pure function; no clock source involved
		expect(phaseAt(-BEFORE)).toBe("open");
	});

	it("is open at exactly end + 60 minutes", () => {
		// protects=the closing instant is still inside the window
		// fails_when=the closing boundary is exclusive
		// no_claim=pure function; no clock source involved
		expect(phaseAt(END + AFTER)).toBe("open");
	});

	it("is ended one millisecond after end + 60 minutes", () => {
		// protects=a guest 1ms late reads "ended" and nothing is written
		// fails_when=the window stays open past its closing bound
		// no_claim=pure function; no clock source involved
		expect(phaseAt(END + AFTER + 1)).toBe("ended");
	});

	it("is cancelled for a cancelled meeting, whatever the clock says", () => {
		// protects=a cancelled meeting never opens, early, mid-window or after
		// fails_when=the status check comes after the clock arms, so a cancelled meeting reads open
		// no_claim=only the "cancelled" status; no other status is varied here
		for (const offset of [-BEFORE - 1, 0, END + AFTER + 1]) {
			expect(phaseAt(offset, "cancelled")).toBe("cancelled");
		}
	});

	it("is open for a completed meeting inside the window", () => {
		// protects=a meeting an officer already marked completed still takes late guests until the window closes
		// fails_when=completed is treated like cancelled or ended
		// no_claim=says nothing about whether the record write class admits completed (meeting-lifecycle owns that)
		expect(phaseAt(0, "completed")).toBe("open");
	});

	it("derives opensAt from the same grace constant the window uses", () => {
		// protects=the countdown target equals the first instant the phase is open
		// fails_when=opensAt and the window's lower bound drift apart
		// no_claim=none beyond protects
		const opens = meetingGuestBookOpensAt(START);
		expect(opens.getTime()).toBe(START.getTime() - BEFORE);
		expect(
			meetingGuestBookPhase(
				{ scheduledAt: START, lengthMinutes: LEN, status: "scheduled" },
				opens,
			),
		).toBe("open");
	});
});

describe("formatOpensIn (#1690)", () => {
	it("rounds down so the page never says open before the phase does", () => {
		// protects=the countdown text for each magnitude, floored
		// fails_when=a value rounds up (59.9s reads "1m") or a unit is dropped
		// no_claim=English copy only; no locale handling
		expect(formatOpensIn(59_999)).toBe("under a minute");
		expect(formatOpensIn(-5)).toBe("under a minute");
		expect(formatOpensIn(72 * MIN + 30_000)).toBe("1h 12m");
		expect(formatOpensIn(12 * MIN)).toBe("12m");
		expect(formatOpensIn((3 * 24 * 60 + 4 * 60 + 9) * MIN)).toBe("3d 4h");
	});
});

describe("hasMeetingGuestLink (#1690)", () => {
	it("needs a usable video link and a meeting that is not cancelled", () => {
		// protects=the one rule behind the meeting page, get_agenda, the promo and the invite: link normalised like the meeting page reads it, cancelled excluded
		// fails_when=a raw non-empty value counts ("tbd"), a bare host does not, or the cancelled term is dropped
		// no_claim=says nothing about who may copy the link; completed counts as scheduled here (the window, not the predicate, ends it)
		expect(hasMeetingGuestLink("https://zoom.example/j/1", "scheduled")).toBe(
			true,
		);
		expect(hasMeetingGuestLink("zoom.example/j/1", "completed")).toBe(true);
		expect(hasMeetingGuestLink("https://zoom.example/j/1", "cancelled")).toBe(
			false,
		);
		for (const bad of [null, undefined, "", "   ", "tbd"]) {
			expect(hasMeetingGuestLink(bad, "scheduled")).toBe(false);
		}
	});
});
