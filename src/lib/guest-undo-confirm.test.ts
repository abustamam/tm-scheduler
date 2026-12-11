import { describe, expect, it } from "vitest";
import { undoConversionConfirmText } from "./guest-undo-confirm";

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
