// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { SmsPhoneLink } from "./sms-phone-link";

afterEach(cleanup);

describe("SmsPhoneLink (#1758)", () => {
	// protects=an icon-only anchor to a BLANK sms: draft addressed to the number, same tab; fails_when=a body is attached, the href is wrong, or it opens a new tab; no_claim=that an OS handles sms: (jsdom)
	it("links to a blank sms: draft without opening a tab", () => {
		render(<SmsPhoneLink phone="+14155552671" name="Ada" />);
		const a = screen.getByRole("link", { name: "Text Ada by SMS" });
		expect(a.getAttribute("href")).toBe("sms:+14155552671");
		expect(a.getAttribute("data-slot")).toBe("sms-phone");
		expect(a.getAttribute("target")).toBeNull();
		expect(a.textContent).toBe("");
	});

	// protects=the name is both the accessible name and the tooltip, so the destination is clear before the tap; fails_when=either attribute is dropped or names someone else; no_claim=none beyond protects
	it("carries the name in aria-label and title", () => {
		render(<SmsPhoneLink phone="+14155552671" name="Ada" />);
		const a = screen.getByRole("link");
		expect(a.getAttribute("aria-label")).toBe("Text Ada by SMS");
		expect(a.getAttribute("title")).toBe("Text Ada by SMS");
	});

	// protects=a digit-less phone and a missing phone render nothing; fails_when=a dead sms: link renders; no_claim=none beyond protects
	it("renders nothing for a phone with no digits or no phone", () => {
		const { container, rerender } = render(
			<SmsPhoneLink phone="ask at church" name="Ada" />,
		);
		expect(container.innerHTML).toBe("");
		rerender(<SmsPhoneLink phone={null} name="Ada" />);
		expect(container.innerHTML).toBe("");
	});
});
