import { describe, expect, it } from "vitest";
import {
	undoConversionConfirmText,
	undoLeftWithMemberLines,
} from "./guest-undo-confirm";

describe("undoConversionConfirmText (#1748)", () => {
	it("says the membership is removed when the conversion created it", () => {
		const t = undoConversionConfirmText("Ada", true);
		expect(t).toContain("removes the membership it created");
		expect(t).not.toContain("stays on the roster");
	});

	it("says the member stays with their account when the conversion reused one", () => {
		const t = undoConversionConfirmText("Ada", false);
		expect(t).toContain("stays on the roster with their account");
		expect(t).not.toContain("removes the membership");
	});

	it("keeps the text covering both when the row does not say", () => {
		const t = undoConversionConfirmText("Ada", undefined);
		expect(t).toContain("If the conversion created the membership");
		expect(t).toContain("If it used an existing member");
	});
});

describe("undoLeftWithMemberLines (#1769)", () => {
	const jan14 = new Date("2026-01-14T19:00:00Z");
	const jan21 = new Date("2026-01-21T19:00:00Z");
	it("is empty for an absent or empty list", () => {
		expect(undoLeftWithMemberLines("Ana", undefined, "UTC")).toEqual([]);
		expect(undoLeftWithMemberLines("Ana", [], "UTC")).toEqual([]);
	});
	it("names one role with its date", () => {
		expect(
			undoLeftWithMemberLines(
				"Ana",
				[{ roleName: "Grammarian", scheduledAt: jan14 }],
				"America/Los_Angeles",
			),
		).toEqual([
			"Grammarian on Wed, Jan 14 stayed with Ana, who changed it after the conversion.",
		]);
	});
	it("sorts several roles by meeting date", () => {
		const lines = undoLeftWithMemberLines(
			"Ana",
			[
				{ roleName: "Timer", scheduledAt: jan21 },
				{ roleName: "Grammarian", scheduledAt: jan14 },
			],
			"UTC",
		);
		expect(lines).toHaveLength(2);
		expect(lines[0]).toContain("Grammarian");
		expect(lines[1]).toContain("Timer");
	});
	it("dates a late-evening meeting in the club's zone, not UTC", () => {
		// 02:00 UTC on Jan 15 is 6 pm on Jan 14 in Los Angeles.
		const lines = undoLeftWithMemberLines(
			"Ana",
			[
				{
					roleName: "Grammarian",
					scheduledAt: new Date("2026-01-15T02:00:00Z"),
				},
			],
			"America/Los_Angeles",
		);
		expect(lines[0]).toContain("Wed, Jan 14");
		expect(lines[0]).not.toContain("Jan 15");
	});
});
