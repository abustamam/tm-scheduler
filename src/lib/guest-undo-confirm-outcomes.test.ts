import { describe, expect, it } from "vitest";
import { undoConversionConfirmText } from "./guest-undo-confirm";

describe("undoConversionConfirmText outcomes (#1736)", () => {
	it("gives each of the undo's three outcomes its own sentence", () => {
		const removed = undoConversionConfirmText("Ada", true, false);
		const edited = undoConversionConfirmText("Ada", true, true);
		const reused = undoConversionConfirmText("Ada", false);
		expect(new Set([removed, edited, reused]).size).toBe(3);
		expect(removed).toContain("removes the membership the conversion created");
		expect(edited).toContain("the membership stays as it is");
		expect(edited).not.toContain("removes the membership");
		expect(reused).toContain("it stays");
		expect(reused).not.toContain("removes the membership");
	});

	it("an unset editedSince keeps the created-membership text", () => {
		expect(undoConversionConfirmText("Ada", true)).toBe(
			undoConversionConfirmText("Ada", true, false),
		);
	});

	it("editedSince is ignored for a reused membership", () => {
		expect(undoConversionConfirmText("Ada", false, true)).toBe(
			undoConversionConfirmText("Ada", false),
		);
	});
});
