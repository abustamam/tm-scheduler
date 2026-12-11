// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { MemberContactLinks } from "./member-contact-links";

afterEach(cleanup);

describe("MemberContactLinks (#1758)", () => {
	// protects=an sms: anchor sits right after the WhatsApp number in the same cell; fails_when=the SMS link is missing or precedes the number; no_claim=the email link (unchanged)
	it("renders an sms: anchor beside the WhatsApp number", () => {
		const { container } = render(
			<MemberContactLinks name="Ada" email="a@x.io" phone="+14155552671" />,
		);
		const wa = container.querySelector('[data-slot="wa-phone"]');
		const sms = container.querySelector('[data-slot="sms-phone"]');
		expect(sms?.getAttribute("href")).toBe("sms:+14155552671");
		expect(
			(wa as Node).compareDocumentPosition(sms as Node) &
				Node.DOCUMENT_POSITION_FOLLOWING,
		).toBeTruthy();
	});

	// protects=no phone means no SMS link; fails_when=an sms: anchor renders without a phone; no_claim=none beyond protects
	it("renders no sms: anchor without a phone", () => {
		const { container } = render(
			<MemberContactLinks name="Ada" email="a@x.io" phone={null} />,
		);
		expect(container.querySelector('[data-slot="sms-phone"]')).toBeNull();
	});
});
