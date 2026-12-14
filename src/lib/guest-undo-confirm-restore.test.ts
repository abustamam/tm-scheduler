import { describe, expect, it } from "vitest";
import { undoConversionConfirmText } from "./guest-undo-confirm";

describe("undoConversionConfirmText for a reused member (#1752)", () => {
	it("says a woken member without an account is put back, and one with an account is refused", () => {
		const t = undoConversionConfirmText("Ada", false);
		expect(t).toContain("made them active again or changed their role");
		expect(t).toContain("without a sign-in account is put back as they were");
		expect(t).toContain("the undo is refused");
	});
	it("does not say that for a conversion that created the membership", () => {
		expect(undoConversionConfirmText("Ada", true)).not.toContain(
			"sign-in account",
		);
	});
});
