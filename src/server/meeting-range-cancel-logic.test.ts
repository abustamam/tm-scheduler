// `validateRange` (#1855): the four rules that need no database.
//
// Each test states its card: protects / fails_when / no_claim.
import { describe, expect, it, vi } from "vitest";

vi.mock("#/db", () => ({ db: {} }));

const {
	RANGE_BAD_DATE_MESSAGE,
	RANGE_END_BEFORE_START_MESSAGE,
	RANGE_START_PAST_MESSAGE,
	RANGE_TOO_LONG_MESSAGE,
	validateRange,
} = await import("./meeting-range-cancel-logic");

const TZ = "America/Chicago";
// Noon Chicago (CST, UTC-6) on 2027-01-10.
const NOW = new Date("2027-01-10T18:00:00Z");

const run = (startDate: string, endDate: string, now = NOW, tz = TZ) =>
	validateRange({ startDate, endDate }, tz, now);

describe("validateRange (#1855)", () => {
	// protects=an officer typing 2027-02-30 or 2027-2-8 gets a refusal, not a
	// silently rolled-over date; fails_when=Date.UTC rolls Feb 30 to Mar 2 and the
	// range is accepted, or a one-digit month passes the shape check;
	// no_claim=real-calendar rules beyond those two (leap days are not exercised).
	it("refuses an impossible date and a malformed one", () => {
		expect(() => run("2027-02-30", "2027-03-08")).toThrow(
			RANGE_BAD_DATE_MESSAGE,
		);
		expect(() => run("2027-02-08", "2027-3-8")).toThrow(RANGE_BAD_DATE_MESSAGE);
		expect(() => run("2027-02-08", "garbage")).toThrow(RANGE_BAD_DATE_MESSAGE);
		expect(() => run("2027-02-08", "2027-03-08")).not.toThrow();
	});

	// protects=a range cannot reach into the past, where meetings already ran;
	// fails_when=a start before club-local today is accepted, or today itself is
	// refused; no_claim=none beyond protects.
	it("refuses a start before today and accepts today", () => {
		expect(() => run("2027-01-09", "2027-01-20")).toThrow(
			RANGE_START_PAST_MESSAGE,
		);
		expect(() => run("2027-01-10", "2027-01-10")).not.toThrow();
	});

	// protects=a backwards range is refused instead of meaning an empty range;
	// fails_when=end < start is accepted; no_claim=none beyond protects.
	it("refuses an end before the start and accepts a one-day range", () => {
		expect(() => run("2027-02-10", "2027-02-09")).toThrow(
			RANGE_END_BEFORE_START_MESSAGE,
		);
		expect(() => run("2027-02-10", "2027-02-10")).not.toThrow();
	});

	// protects=the 366-day ceiling, inclusive; fails_when=an off-by-one lets 367
	// days through or refuses 366; no_claim=366 days from 2027-01-10 crosses no
	// leap day (2028-01-10 is 365 days on, 2028 leap day is later).
	it("accepts 366 days and refuses 367", () => {
		// 2027-01-10 + 365 days = 2028-01-10 (366 days counted inclusively).
		expect(() => run("2027-01-10", "2028-01-10")).not.toThrow();
		expect(() => run("2027-01-10", "2028-01-11")).toThrow(
			RANGE_TOO_LONG_MESSAGE,
		);
	});

	// protects=today is the CLUB-LOCAL day: at 03:00Z on Jan 11 it is still Jan 10
	// in Chicago, so a Jan 10 start is valid; fails_when=today is read in UTC and
	// the Jan 10 start is refused; no_claim=only one timezone offset is exercised.
	it("reads today in the club's timezone across a UTC date boundary", () => {
		const lateEvening = new Date("2027-01-11T03:00:00Z");
		expect(() => run("2027-01-10", "2027-01-12", lateEvening)).not.toThrow();
		expect(() => run("2027-01-10", "2027-01-12", lateEvening, "UTC")).toThrow(
			RANGE_START_PAST_MESSAGE,
		);
	});

	// protects=the refusal order is stable (bad date before everything else);
	// fails_when=a bad date reaches the date comparisons and throws a different
	// sentence; no_claim=none beyond protects.
	it("checks the date shape first", () => {
		expect(() => run("2027-13-01", "2027-01-01")).toThrow(
			RANGE_BAD_DATE_MESSAGE,
		);
	});
});
