import { createFileRoute, useRouter } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { BrandMark } from "#/components/brand-mark";
import { SignInCodeField } from "#/components/sign-in-code-field";
import { Button } from "#/components/ui/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "#/components/ui/card";
import { Input } from "#/components/ui/input";
import { Label } from "#/components/ui/label";
import { TOASTMASTERS_DISCLAIMER } from "#/lib/brand";
import { magicLinkCallbackURL } from "#/lib/magic-link-callback";
import { SIGN_IN_EXPIRY_SECONDS } from "#/lib/magic-link-email";
import {
	isOAuthAuthorizeTarget,
	isSignedOAuthQuery,
	isSignedOAuthSearch,
	oauthAuthorizeContinuation,
} from "#/lib/oauth-continuation";
import { publicTitle } from "#/lib/page-title";
import { safeRedirect } from "#/lib/write-proof";
import { requestSignIn } from "#/server/sign-in-request";

export const Route = createFileRoute("/signin")({
	// Default post-sign-in landing is the Officer home (#202); it redirects
	// non-officers straight to their dashboard (#542), the member home.
	//
	// `redirect` goes straight to Better-Auth as `callbackURL` below, so it must
	// be a path on THIS origin. #761 makes every write refusal in the product
	// link here with a redirect, which is what turns an unvalidated forward into
	// a one-click open redirector carrying a freshly-minted session.
	//
	// TWO lines, in this order. `safeRedirect` (`#/lib/write-proof`, tested in
	// `write-proof.test.ts`) is the first; Better-Auth's own `callbackURL`
	// allowlist is the second, and it is a real one — it rejected all five of the
	// control-character payloads that got past this route's ORIGINAL prefix check
	// on 1.6.22 (measured during #761's review), which is why none of them was
	// ever reachable. Do not read that as "the route's check is decorative": it
	// is a dependency's behaviour on a pinned version, not a contract, and this
	// route is the half this repo owns.
	//
	// An OAuth prompt from the provider (#843) gets NO `redirect` added. Adding
	// one makes the server 307 to a re-serialised URL, which mangles the
	// provider's signed query (`#/lib/oauth-continuation` has the measurement);
	// the component builds the continuation from the untouched URL instead. The
	// parsed search is enough to say WHICH kind of visit this is, and not
	// enough to rebuild the query.
	validateSearch: (search: Record<string, unknown>): { redirect?: string } =>
		isSignedOAuthSearch(search)
			? {}
			: { redirect: safeRedirect(search.redirect) },
	component: SignIn,
	head: () => ({
		meta: [{ title: publicTitle("Sign in") }],
	}),
});

// A courtesy delay on "Send it again", not a control: the server's limiter
// (5 per 60 s on /sign-in/magic-link, `src/lib/auth.ts`) is what enforces.
const RESEND_DELAY_SECONDS = 30;
const GENERIC_ERROR = "Something went wrong. Please try again.";

function SignIn() {
	const search = Route.useSearch();
	const router = useRouter();
	// Copy only, so it is read after hydration: SSR has no `window`, and the
	// value that matters is recomputed from the live URL at submit.
	const [connecting, setConnecting] = useState(false);
	useEffect(() => {
		setConnecting(
			isSignedOAuthQuery(window.location.search) ||
				isOAuthAuthorizeTarget(search.redirect),
		);
	}, [search.redirect]);
	const [email, setEmail] = useState("");
	const [status, setStatus] = useState<"idle" | "sending" | "sent" | "error">(
		"idle",
	);
	const [error, setError] = useState<string | null>(null);

	// A counter, not a flag: a response is applied only when it belongs to the
	// newest request AND the page is still in the sent state ("Use a different
	// email" bumps it, which orphans whatever is in flight).
	const requestId = useRef(0);
	const [resending, setResending] = useState(false);
	const [resendNote, setResendNote] = useState<string | null>(null);
	const [resendError, setResendError] = useState<string | null>(null);
	const [retryIn, setRetryIn] = useState(0);
	// Bumped on every attempt so the interval restarts on a whole second.
	const [attempt, setAttempt] = useState(0);
	// biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` only restarts the interval
	useEffect(() => {
		if (retryIn <= 0) return;
		const t = setInterval(() => setRetryIn((n) => Math.max(0, n - 1)), 1000);
		return () => clearInterval(t);
	}, [retryIn > 0, attempt]);

	// Where signing in lands: the link's `callbackURL` and the code's
	// destination are the same place. For an OAuth prompt that is the authorize
	// request replayed — so the flow resumes in whichever browser finishes it —
	// and it goes through `safeRedirect` like any other target. Read from the
	// live URL, never from the router's search (see `validateSearch`).
	function signInTarget(): string {
		const continuation = oauthAuthorizeContinuation(window.location.search);
		return (
			search.redirect ??
			(continuation ? safeRedirect(continuation) : safeRedirect(undefined))
		);
	}

	// The one place the email is requested; the form submit and the resend both
	// go through it.
	async function requestLink() {
		setRetryIn(RESEND_DELAY_SECONDS);
		setAttempt((n) => n + 1);
		// Escaped for Better Auth's double decode, or a signed OAuth query
		// arrives with its `%2B`s turned into spaces (`#/lib/magic-link-callback`).
		// A refusal comes back as a value; a network failure throws. Both become
		// `{ message }` so a caller's cleanup runs.
		try {
			const redirect = signInTarget();
			const result = await requestSignIn({
				data: {
					email,
					callbackURL: magicLinkCallbackURL(redirect),
					surface: "signin",
				},
			});
			return result.ok ? null : { message: result.message };
		} catch {
			return { message: GENERIC_ERROR };
		}
	}

	async function onSubmit(e: React.FormEvent) {
		e.preventDefault();
		const id = ++requestId.current;
		setStatus("sending");
		setError(null);
		const error = await requestLink();
		if (id !== requestId.current) return;
		if (error) {
			setStatus("error");
			setError(error.message ?? GENERIC_ERROR);
			return;
		}
		setStatus("sent");
		void router.invalidate();
	}

	async function onResend() {
		const id = ++requestId.current;
		setResending(true);
		setResendNote(null);
		setResendError(null);
		const error = await requestLink();
		if (id !== requestId.current) return;
		setResending(false);
		if (error) {
			setResendError(error.message ?? GENERIC_ERROR);
			return;
		}
		setResendNote("Sent again.");
	}

	function onChangeEmail() {
		requestId.current++;
		setStatus("idle");
		setError(null);
		setResending(false);
		setResendNote(null);
		setResendError(null);
	}

	return (
		<main className="flex min-h-svh flex-col items-center justify-center gap-6 p-4">
			<BrandMark />
			<Card className="w-full max-w-sm">
				<CardHeader>
					<CardTitle className="font-display text-xl">Sign in</CardTitle>
					<CardDescription>
						{connecting
							? "An app is asking to connect to your GavelUp account. Sign in first, and you'll be asked to approve it next."
							: "Enter your email and we'll send you a sign-in link and a 6-digit code. No password needed."}
					</CardDescription>
				</CardHeader>
				<CardContent>
					{status === "sent" ? (
						<div className="space-y-2 text-sm">
							<p className="font-semibold">Check your email</p>
							<p className="text-muted-foreground">
								We sent a sign-in code and link to{" "}
								<span className="font-semibold text-foreground">{email}</span>.
								{connecting
									? " Type the code here, or open the link, and you'll be asked to approve the connection."
									: " Type the code here, or open the link to finish signing in."}
							</p>
							{connecting ? (
								<p className="text-muted-foreground">
									If the link opens on another device, finish there. This page
									won't move on by itself.
								</p>
							) : null}
							<p className="text-muted-foreground">
								The code and link work for {SIGN_IN_EXPIRY_SECONDS / 60}{" "}
								minutes. Not there? Check your spam folder.
							</p>
							{import.meta.env.DEV ? (
								<p className="text-muted-foreground">
									(Dev: the code and link are printed in the server console.)
								</p>
							) : null}
							<SignInCodeField email={email} target={signInTarget} />
							{resendError ? (
								<p className="text-sm text-destructive" role="alert">
									{resendError}
								</p>
							) : null}
							{resendNote ? (
								<output className="block text-muted-foreground">
									{resendNote}
								</output>
							) : null}
							<Button
								type="button"
								variant="outline"
								className="min-h-11 w-full tabular-nums"
								disabled={resending || retryIn > 0}
								onClick={onResend}
							>
								{resending
									? "Sending…"
									: retryIn > 0
										? `Send again in ${retryIn}s`
										: "Send it again"}
							</Button>
							<Button
								type="button"
								variant="ghost"
								className="min-h-11"
								onClick={onChangeEmail}
							>
								Use a different email
							</Button>
						</div>
					) : (
						<form onSubmit={onSubmit} className="space-y-4">
							<div className="space-y-2">
								<Label htmlFor="email">Email</Label>
								<Input
									id="email"
									type="email"
									inputMode="email"
									autoComplete="email"
									required
									placeholder="you@example.com"
									value={email}
									onChange={(e) => setEmail(e.target.value)}
								/>
							</div>
							{error ? (
								<p className="text-sm text-destructive" role="alert">
									{error}
								</p>
							) : null}
							<Button
								type="submit"
								className="w-full"
								disabled={status === "sending"}
							>
								{status === "sending" ? "Sending…" : "Send sign-in email"}
							</Button>
						</form>
					)}
				</CardContent>
			</Card>
			<p className="w-full max-w-sm text-center text-xs text-muted-foreground">
				Just signing up for a meeting role? No account needed — open your
				club&apos;s sign-up link and pick your name.
			</p>
			<p className="w-full max-w-sm text-center text-xs leading-relaxed text-muted-foreground">
				{TOASTMASTERS_DISCLAIMER}
			</p>
		</main>
	);
}
