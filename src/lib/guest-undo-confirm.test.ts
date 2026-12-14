import { describe, expect, it } from "vitest";
import {
	undoConversionConfirmText,
	undoLeftWithMemberLines,
} from "./guest-undo-confirm";

describe("undoConversionConfirmText (#1748, #1752)", () => {
	// Every sentence is true in every case `applyUndoGuestConversion` can reach:
	// where the outcome varies the text says so rather than promising one.
	it("says the created membership is removed, and what an admin edit does", () => {
		const t = undoConversionConfirmText("Ada", true);
		expect(t).toContain("removes the membership the conversion created");
		expect(t).toContain("left as it is");
	});

	it("does not promise a created membership is removed after an admin change", () => {
		const t = undoConversionConfirmText("Ada", true);
		expect(t).not.toContain(
			"changed the membership or its roles since, the undo is refused",
		);
	});

	it("says a reused membership is not deleted, and promises no specific outcome", () => {
		const t = undoConversionConfirmText("Ada", false);
		expect(t).toContain("the membership is not deleted");
		expect(t).toContain("depends on what has changed since");
		expect(t).not.toContain("removes the membership");
		for (const promise of [
			"stays on the roster",
			"with their account",
			"keep their roles",
			"keeps their roles",
			"unless an admin has changed",
			"go back to the guest, except",
			"put back, unless",
		]) {
			expect(t).not.toContain(promise);
		}
	});

	it("says a signed-in member can be refused only where the membership would change", () => {
		const t = undoConversionConfirmText("Ada", false);
		expect(t).toContain("sign-in account");
		expect(t).toContain("would have to change their membership");
		expect(undoConversionConfirmText("Ada", true)).not.toContain(
			"sign-in account",
		);
	});

	it("keeps the text covering both when the row does not say", () => {
		const t = undoConversionConfirmText("Ada", undefined);
		expect(t).toContain("If the conversion created the membership");
		expect(t).toContain("If it used an existing member");
		expect(t).toContain("the membership is not deleted");
		expect(t).toContain("depends on what has changed since");
		expect(t).not.toContain("with the roles the conversion moved going back");
		expect(t).not.toContain("is put back unless");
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
