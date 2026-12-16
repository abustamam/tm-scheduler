import { AsyncLocalStorage } from "node:async_hooks";

/**
 * The request-scoped capture behind "one email, not two" (#1861).
 *
 * A member's sign-in needs a magic link AND a 6-digit code, and Better Auth
 * sends each from its own plugin callback. `requestSignIn`
 * (`#/server/sign-in-request`) opens a capture around the two plugin calls;
 * while one is open, `sendMagicLink` and `sendVerificationOTP`
 * (`#/lib/auth`) record what they were about to mail here instead of mailing
 * it, and `requestSignIn` then sends ONE email carrying both.
 *
 * An `AsyncLocalStorage`, not a module-level Map like `captureDevMagicLink`:
 * two members signing in at once must never read each other's code.
 *
 * Server-only (`node:async_hooks`), and a leaf module: `auth.ts` reads it and
 * `sign-in-request.ts` imports `auth.ts`, so the store cannot live in either.
 */
export interface SignInCapture {
	/** The address this request is for, lower-cased; a callback for any other
	 *  address is not this request's and is delivered as usual. */
	readonly email: string;
	/** The magic-link verify URL `sendMagicLink` was handed. */
	magicLinkUrl?: string;
	/** The 6-digit code `sendVerificationOTP` was handed. */
	code?: string;
}

const store = new AsyncLocalStorage<SignInCapture>();

/** Run `fn` with a capture open for `email`; the capture is handed back to it. */
export function runWithSignInCapture<T>(
	email: string,
	fn: (capture: SignInCapture) => Promise<T>,
): Promise<T> {
	const capture: SignInCapture = { email: email.trim().toLowerCase() };
	return store.run(capture, () => fn(capture));
}

/** The open capture, when it is for `email`; otherwise undefined. */
export function openSignInCaptureFor(email: string): SignInCapture | undefined {
	const capture = store.getStore();
	if (!capture) return undefined;
	return capture.email === email.trim().toLowerCase() ? capture : undefined;
}

/** Where a sign-in was asked for. */
export type SignInSurface = "signin" | "claim" | "one-tap";

/** How a sign-in finished. */
export type SignInMethod = "code" | "link";

/**
 * The two structured log lines that measure the code against the link (#1861).
 * Built here, from a closed set of values, so neither can carry an address or
 * a user id: the only inputs are a surface and a method.
 */
export function signInRequestedLine(surface: SignInSurface): string {
	return `signin.requested ${JSON.stringify({ surface })}`;
}

export function signInCompletedLine(method: SignInMethod): string {
	return `signin.completed ${JSON.stringify({ method })}`;
}

/**
 * What may be logged about a failure: its class and, for a Postgres error, its
 * code. Never `err.message` or the error object: a Drizzle error carries its
 * query and bound params (an address, a code, a token).
 */
export function describeError(err: unknown): string {
	if (!(err instanceof Error)) return "non-error thrown";
	const code = (err as { code?: unknown }).code;
	return typeof code === "string" && /^[A-Za-z0-9_]{1,16}$/.test(code)
		? `${err.name} (${code})`
		: err.name;
}
