import { isAPIError } from "better-auth/api";
import { z } from "zod";
import { sendEmail } from "#/lib/email";
import { buildSignInEmail } from "#/lib/magic-link-email";
import {
	describeError,
	runWithSignInCapture,
	type SignInSurface,
	signInRequestedLine,
} from "#/lib/sign-in-capture";
import { safeRedirect } from "#/lib/write-proof";
import { createIpLimiter } from "./feedback-rate-limit";

/** The path the emailed link opens: one button, nothing done on load. */
export const SIGN_IN_CONTINUE_PATH = "/signin/continue";

export const SIGN_IN_RATE_LIMITED_MESSAGE =
	"Too many sign-in requests. Please wait a minute and try again.";
export const SIGN_IN_GENERIC_ERROR = "Something went wrong. Please try again.";

// `/sign-in/magic-link` was metered by Better Auth at 5 a minute per client
// address, and a call to `auth.api` from a server function does not pass
// through that limiter (it runs on the HTTP path only). The same budget is
// restated here, plus one per ADDRESS: each request mails the account's owner
// and gives a guesser a fresh 3-attempt budget on its code, so the number of
// requests for one address is what bounds both.
const SEND_LIMIT = 5;
const SEND_WINDOW_MS = 60_000;
export const signInIpLimiter = createIpLimiter({
	limit: SEND_LIMIT,
	windowMs: SEND_WINDOW_MS,
});
export const signInAddressLimiter = createIpLimiter({
	limit: SEND_LIMIT,
	windowMs: SEND_WINDOW_MS,
});

/** The input schema, exported so a test can pin its limits (the server fn hides it). */
export const requestSignInSchema = z.object({
	email: z.string().trim().min(1).max(320),
	// 2048 (`safeRedirect`'s limit) plus the `%` -> `%25` escaping, at most 3x.
	callbackURL: z.string().max(6144),
	surface: z.enum(["signin", "claim", "one-tap"]),
});

export interface RequestSignInInput {
	email: string;
	/** What Better Auth's `callbackURL` takes: a same-origin path, already
	 *  escaped with `magicLinkCallbackURL` (it decodes the value twice). */
	callbackURL: string;
	surface: SignInSurface;
}

/** The inverse of `magicLinkCallbackURL`: every `%` in the original is `%25`. */
function unescapeCallbackURL(callbackURL: string): string {
	return callbackURL.replaceAll("%25", "%");
}

export type RequestSignInResult = { ok: true } | { ok: false; message: string };

/**
 * `/signin/continue?token=…&callbackURL=…`: the captured verify URL's own
 * parameters on the continue page, so the button can rebuild the same verify
 * URL. The origin is the one Better Auth minted the link for.
 */
export function continueUrlFor(verifyUrl: string): string {
	const verify = new URL(verifyUrl);
	const continueUrl = new URL(SIGN_IN_CONTINUE_PATH, verify.origin);
	for (const [name, value] of verify.searchParams) {
		continueUrl.searchParams.append(name, value);
	}
	return continueUrl.toString();
}

/**
 * Send ONE email carrying a 6-digit code and a link, for one address (#1861).
 *
 * Better Auth mails from inside each plugin; a capture
 * (`#/lib/sign-in-capture`) makes both plugin callbacks record instead, and
 * this function mails the pair. The link in the mail is `/signin/continue`,
 * not Better Auth's verify URL, so a scanner that fetches it signs nobody in.
 *
 * `headers` are the request's: Better Auth's magic-link endpoint requires them
 * and the limiters key on `x-real-ip` the way `src/lib/auth.ts` does.
 */
export async function sendSignInEmail(
	input: RequestSignInInput,
	headers: Headers,
): Promise<RequestSignInResult> {
	const email = input.email.trim();
	// `callbackURL` goes into a link that mints a session, so it is checked here
	// as `/signin` checks its own target: an on-origin path or nothing. It
	// arrives ESCAPED (`magicLinkCallbackURL` writes every `%` as `%25`), so the
	// check runs on the target `/signin` validated, not on the escaped form:
	// escaping can grow a 2048-character target past `safeRedirect`'s limit.
	// A `%` not followed by `25` is no output of `magicLinkCallbackURL`, and
	// the browser lands on a decode the unescape above would not match
	// (`/%2F%2Fevil` decodes to `//evil`): refuse it rather than check a
	// different string from the one that is followed.
	if (
		/%(?!25)/.test(input.callbackURL) ||
		safeRedirect(unescapeCallbackURL(input.callbackURL), "") === ""
	) {
		return { ok: false, message: SIGN_IN_GENERIC_ERROR };
	}

	const ip = headers.get("x-real-ip") ?? "unknown";
	if (
		!signInIpLimiter.take(ip) ||
		!signInAddressLimiter.take(email.toLowerCase())
	) {
		return { ok: false, message: SIGN_IN_RATE_LIMITED_MESSAGE };
	}

	try {
		// Loaded here, not at the top: `/signin` imports this module for the
		// server function, and a top-level `#/lib/auth` pulls the database client
		// into every test that merely imports the route.
		const { auth } = await import("#/lib/auth");
		const capture = await runWithSignInCapture(email, async (open) => {
			await auth.api.signInMagicLink({
				body: { email, callbackURL: input.callbackURL },
				headers,
			});
			await auth.api.sendVerificationOTP({
				body: { email, type: "sign-in" },
				headers,
			});
			return open;
		});
		if (!capture.magicLinkUrl || !capture.code) {
			throw new Error("sign-in request produced no link or no code");
		}
		const { subject, html, text } = buildSignInEmail(
			continueUrlFor(capture.magicLinkUrl),
			capture.code,
		);
		await sendEmail({ to: email, subject, html, text });
	} catch (err) {
		// A 4xx from Better Auth (a malformed address) says what is wrong; anything
		// else is ours, and is logged rather than shown.
		if (isAPIError(err) && err.statusCode === 400 && err.message) {
			return { ok: false, message: err.message };
		}
		console.error("sign-in email failed", describeError(err));
		return { ok: false, message: SIGN_IN_GENERIC_ERROR };
	}
	console.info(signInRequestedLine(input.surface));
	return { ok: true };
}
