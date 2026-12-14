import { describe, expect, it } from "vitest";
import {
	undoConversionConfirmText,
	undoLeftWithMemberLines,
} from "./guest-undo-confirm";

describe("undoConversionConfirmText (#1748, #1752)", () => {
	// Every sentence is true in every case `applyUndoGuestConversion` can reach:
	// where the outcome varies the text says so rather than promising one.
	it("says the created membership is removed, and names the fields an admin edit must touch", () => {
		const t = undoConversionConfirmText("Ada", true);
		expect(t).toContain("removes the membership the conversion created");
		// Exactly what `membershipStatusEditedSince` reads: a rename is not one.
		expect(t).toContain("status, club role or end date");
		expect(t).toContain(
			"the membership and the roles it holds are left as they are",
		);
		expect(t).not.toContain("changed the membership since");
	});

	it("scopes the history refusal to the removal, not the whole undo", () => {
		const t = undoConversionConfirmText("Ada", true);
		expect(t).toContain("the removal is also refused");
		expect(t).toContain("merged with another record");
		expect(t).not.toContain(
			", and if it has picked up other history the undo is refused",
		);
		expect(t).not.toContain("only when");
	});

	it("says a history refusal can apply, never that it always does", () => {
		for (const created of [true, undefined]) {
			const t = undoConversionConfirmText("Ada", created);
			expect(t).toContain("can be refused if");
			expect(t).toContain("history of its own");
			expect(t).not.toContain("other history");
			expect(t).not.toContain("is refused if it has picked up");
		}
	});

	it("says a reused membership is not deleted, and promises no specific outcome", () => {
		const t = undoConversionConfirmText("Ada", false);
		expect(t).toContain("the membership is not deleted");
		expect(t).toContain("depends on what has changed since");
		expect(t).not.toContain("removes the membership");
		for (const promise of [
			"stays on the roster",
			"unless an admin has changed",
			"go back to the guest, except",
			"put back, unless",
			"only when",
		]) {
			expect(t).not.toContain(promise);
		}
	});

	it("never says a reused member keeps their account or roles, in any variant", () => {
		for (const created of [false, undefined]) {
			const t = undoConversionConfirmText("Ada", created);
			for (const phrase of [
				"with their account",
				"keeps their roles",
				"keep their roles",
				"stays on the roster with",
			]) {
				expect(t).not.toContain(phrase);
			}
		}
	});

	it("says a signed-in member can be refused where the conversion changed their status or role", () => {
		// Also refused for a woken member another guest depends on, where no restore
		// is scheduled, so the text claims no "only when".
		const t = undoConversionConfirmText("Ada", false);
		expect(t).toContain("sign-in account");
		expect(t).toContain("changed the member's status or role");
		expect(t).not.toContain("only when");
		expect(undoConversionConfirmText("Ada", true)).toContain(
			"member has a sign-in account",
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

	it("names the fields and scopes the removal refusal in the fallback text", () => {
		const t = undoConversionConfirmText("Ada", undefined);
		expect(t).toContain("status, club role or end date");
		expect(t).toContain(
			"otherwise the undo removes it, and can be refused if it has picked up history of its own",
		);
		expect(t).not.toContain("unless an admin has changed it since");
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
