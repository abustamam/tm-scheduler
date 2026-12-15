// @vitest-environment jsdom
//
// The 6-digit code field (#1861). `#/lib/auth-client` and the navigation seam
// are mocked at the module edge: what is asserted is what the field SENDS and
// where it then GOES; whether Better Auth accepts a code is the integration
// suite's job (`sign-in-request.integration.test.ts`).
import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("#/lib/auth-client", () => ({
	authClient: { signIn: { emailOtp: vi.fn() } },
}));
vi.mock("#/lib/browser-location", () => ({
	assignLocation: vi.fn(),
	replaceLocation: vi.fn(),
	reloadLocation: vi.fn(),
}));

import { SignInCodeField } from "#/components/sign-in-code-field";
import { authClient } from "#/lib/auth-client";
import { assignLocation } from "#/lib/browser-location";

const emailOtp = vi.mocked(authClient.signIn.emailOtp);
const assign = vi.mocked(assignLocation);
type Result = Awaited<ReturnType<typeof authClient.signIn.emailOtp>>;
const ok = { data: { token: "t" }, error: null } as unknown as Result;
const refused = (code: string, status = 400) =>
	({ data: null, error: { code, status, message: code } }) as unknown as Result;

const input = () => screen.getByLabelText(/6-digit code/) as HTMLInputElement;
const submit = () => screen.getByRole("button", { name: /^Sign in|Signing/ });

function mount(target = () => "/officers") {
	render(<SignInCodeField email="pat@example.com" target={target} />);
}
async function type(value: string) {
	await act(async () => {
		fireEvent.change(input(), { target: { value } });
	});
}
async function send() {
	await act(async () => {
		fireEvent.click(submit());
	});
}

beforeEach(() => {
	emailOtp.mockReset();
	emailOtp.mockResolvedValue(ok);
	assign.mockClear();
});
afterEach(() => cleanup());

describe("SignInCodeField", () => {
	// protects=the input is the one a phone offers the emailed code for: numeric
	// keypad, one-time-code autofill, six characters; fails_when=an attribute is
	// dropped; no_claim=a phone actually autofills it.
	it("is a numeric one-time-code input of 6 characters, labelled", () => {
		mount();
		expect(input().getAttribute("inputmode")).toBe("numeric");
		expect(input().getAttribute("autocomplete")).toBe("one-time-code");
		expect(input().getAttribute("maxlength")).toBe("6");
		expect(screen.getByText("Or tap the link in the email.")).toBeTruthy();
	});

	// protects=only a full 6-digit code can be submitted, and pasted spaces or
	// dashes ("493 027") are cleaned; fails_when=a short code submits or the
	// cleaning is dropped; no_claim=server-side validation.
	it("submits only a full code and strips non-digits", async () => {
		mount();
		expect((submit() as HTMLButtonElement).disabled).toBe(true);
		await type("49302");
		expect((submit() as HTMLButtonElement).disabled).toBe(true);
		await type("493 027");
		expect(input().value).toBe("493027");
		expect((submit() as HTMLButtonElement).disabled).toBe(false);
	});

	// protects=a correct code signs in and the page then goes to the target
	// computed AT SUBMIT (the OAuth replay on /signin is read from the live URL);
	// fails_when=the code is not sent with the address, the page never navigates,
	// or it navigates to a target read at mount; no_claim=the session cookie is
	// set (Better Auth does that).
	it("signs in with the address and code, then navigates to the target", async () => {
		let target = "/before";
		mount(() => target);
		await type("493027");
		target = "/api/auth/oauth2/authorize?client_id=a&state=s%26t";
		await send();
		expect(emailOtp).toHaveBeenCalledWith({
			email: "pat@example.com",
			otp: "493027",
		});
		expect(assign).toHaveBeenCalledTimes(1);
		expect(assign).toHaveBeenCalledWith(
			"/api/auth/oauth2/authorize?client_id=a&state=s%26t",
		);
	});

	// protects=a refused code is explained and the person stays put to try again;
	// fails_when=the page navigates on a refusal, shows no alert, or shows the
	// wrong sentence for an exhausted code; no_claim=the wording of other errors.
	it.each([
		["INVALID_OTP", 400, "didn't work"],
		["OTP_EXPIRED", 400, "expired"],
		["TOO_MANY_ATTEMPTS", 403, "Too many wrong codes"],
		["", 429, "Too many tries"],
	])("shows a refusal (%s %i) and does not navigate", async (code, status, words) => {
		emailOtp.mockResolvedValueOnce(refused(code, status));
		mount();
		await type("493027");
		await send();
		expect(screen.getByRole("alert").textContent).toContain(words);
		expect(assign).not.toHaveBeenCalled();
		expect((submit() as HTMLButtonElement).disabled).toBe(false);
	});

	// protects=a network failure (the client throws) frees the button with the
	// generic error; fails_when=the throw escapes or the button stays busy;
	// no_claim=a provider's own wording.
	it("shows the generic error when the request rejects", async () => {
		emailOtp.mockRejectedValueOnce(new TypeError("Failed to fetch"));
		mount();
		await type("493027");
		await send();
		expect(screen.getByRole("alert").textContent).toBe(
			"Something went wrong. Please try again.",
		);
		expect(assign).not.toHaveBeenCalled();
		expect((submit() as HTMLButtonElement).disabled).toBe(false);
	});
});
