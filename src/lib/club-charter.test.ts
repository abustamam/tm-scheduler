import { describe, expect, it } from "vitest";
import { clubCharterStatusEnum } from "#/db/schema";
import {
	CHARTER_DATE_FUTURE_MESSAGE,
	CHARTER_DATE_INVALID_MESSAGE,
	CHARTER_DATE_TOO_EARLY_MESSAGE,
	CHARTER_STATUSES,
	CLUB_NUMBER_FORMAT_MESSAGE,
	CLUB_NUMBER_REQUIRED_MESSAGE,
	charterDateSchema,
	charterInvariantError,
	EARLIEST_CHARTER_DATE,
	isCalendarDate,
	latestCharterDate,
	normalizeClubNumber,
	optionalClubNumberSchema,
} from "./club-charter";

describe("the charter status vocabulary", () => {
	it("matches the database enum exactly", () => {
		expect([...clubCharterStatusEnum.enumValues]).toEqual([
			...CHARTER_STATUSES,
		]);
	});
});

describe("charterInvariantError (#944)", () => {
	it("requires a number of a chartered club", () => {
		for (const clubNumber of [null, undefined, "", "   "]) {
			expect(
				charterInvariantError({ charterStatus: "chartered", clubNumber }),
			).toBe(CLUB_NUMBER_REQUIRED_MESSAGE);
		}
		expect(
			charterInvariantError({ charterStatus: "chartered", clubNumber: "123" }),
		).toBeNull();
	});

	it("lets a chartering club have a number or none", () => {
		expect(
			charterInvariantError({ charterStatus: "chartering", clubNumber: null }),
		).toBeNull();
		expect(
			charterInvariantError({ charterStatus: "chartering", clubNumber: "123" }),
		).toBeNull();
	});
});

describe("charter dates", () => {
	it("accepts real calendar days only", () => {
		expect(isCalendarDate("2024-02-29")).toBe(true);
		expect(isCalendarDate("2023-02-29")).toBe(false);
		expect(isCalendarDate("2026-13-01")).toBe(false);
		expect(isCalendarDate("2026-9-1")).toBe(false);
		expect(isCalendarDate("")).toBe(false);
	});

	it("allows one day of slack past today in UTC, for clubs east of UTC", () => {
		expect(latestCharterDate(new Date("2026-09-28T23:30:00Z"))).toBe(
			"2026-09-29",
		);
	});

	it("rejects a non-date and a future date with their own messages", () => {
		expect(charterDateSchema.safeParse("nope").error?.issues[0]?.message).toBe(
			CHARTER_DATE_INVALID_MESSAGE,
		);
		expect(
			charterDateSchema.safeParse("2999-01-01").error?.issues[0]?.message,
		).toBe(CHARTER_DATE_FUTURE_MESSAGE);
		expect(charterDateSchema.parse(" 2020-01-01 ")).toBe("2020-01-01");
	});

	it("refuses a date before Toastmasters was founded, and accepts the founding day", () => {
		expect(EARLIEST_CHARTER_DATE).toBe("1924-10-22");
		expect(
			charterDateSchema.safeParse("1924-10-21").error?.issues[0]?.message,
		).toBe(CHARTER_DATE_TOO_EARLY_MESSAGE);
		expect(
			charterDateSchema.safeParse("0001-01-01").error?.issues[0]?.message,
		).toBe(CHARTER_DATE_TOO_EARLY_MESSAGE);
		expect(charterDateSchema.parse("1924-10-22")).toBe("1924-10-22");
	});
});

describe("optionalClubNumberSchema", () => {
	it("trims, and reads empty as absent", () => {
		expect(optionalClubNumberSchema.parse(" 42 ")).toBe("42");
		expect(optionalClubNumberSchema.parse("  ")).toBeNull();
		expect(optionalClubNumberSchema.parse(undefined)).toBeNull();
		expect(optionalClubNumberSchema.parse(null)).toBeNull();
	});

	it("accepts 1-8 digits and refuses anything else", () => {
		expect(optionalClubNumberSchema.parse("1")).toBe("1");
		expect(optionalClubNumberSchema.parse("12345678")).toBe("12345678");
		for (const bad of [
			"123456789",
			"TM-123",
			"12 34",
			"3f0b5c1e-6a3d-4d1b-9f5e-2c7a8b9d0e1f",
		]) {
			expect(
				optionalClubNumberSchema.safeParse(bad).error?.issues[0]?.message,
				bad,
			).toBe(CLUB_NUMBER_FORMAT_MESSAGE);
		}
	});
});

describe("club numbers are never zero-padded (#1751)", () => {
	// protects=the stored/compared form of a club number is the unpadded digits;
	// fails_when=a padded number keeps its zeros or an all-zero one normalizes to ""/"0";
	// no_claim=none beyond protects (pure functions, no fixtures).
	it("normalizeClubNumber strips leading zeros and refuses all zeros", () => {
		expect(normalizeClubNumber("00004896")).toBe("4896");
		expect(normalizeClubNumber("4896")).toBe("4896");
		expect(normalizeClubNumber("10")).toBe("10");
		expect(normalizeClubNumber("0")).toBeNull();
		expect(normalizeClubNumber("00000000")).toBeNull();
	});

	// protects=every writer sharing optionalClubNumberSchema stores unpadded or null;
	// fails_when=padded input passes through, blank stops being null, all zeros is accepted;
	// no_claim=does not prove each writer uses this schema (the integration tests do for the console).
	it("optionalClubNumberSchema normalizes, keeps blank as null, refuses all zeros", () => {
		expect(optionalClubNumberSchema.parse("00004896")).toBe("4896");
		expect(optionalClubNumberSchema.parse("4896")).toBe("4896");
		for (const blank of ["", "  ", null, undefined]) {
			expect(optionalClubNumberSchema.parse(blank)).toBeNull();
		}
		for (const bad of ["0", "00000000", "12a"]) {
			const r = optionalClubNumberSchema.safeParse(bad);
			expect(r.success).toBe(false);
			expect(r.error?.issues[0]?.message).toBe(CLUB_NUMBER_FORMAT_MESSAGE);
		}
	});
});
