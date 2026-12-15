import { useState } from "react";
import { Button } from "#/components/ui/button";
import { Input } from "#/components/ui/input";
import { Label } from "#/components/ui/label";
import { authClient } from "#/lib/auth-client";
import { assignLocation } from "#/lib/browser-location";

const CODE_LENGTH = 6;

const GENERIC_ERROR = "Something went wrong. Please try again.";

/**
 * What to say for each way Better Auth refuses a code. Keyed on its error
 * `code`; the HTTP status covers the limiter, which answers without one.
 */
function codeErrorMessage(error: {
	code?: string;
	status?: number;
	message?: string;
}): string {
	switch (error.code) {
		case "TOO_MANY_ATTEMPTS":
			return "Too many wrong codes. Ask for a new email below.";
		case "OTP_EXPIRED":
			return "That code has expired. Ask for a new email below.";
		case "INVALID_OTP":
			return "That code didn't work. Check it and try again, or ask for a new email below.";
		default:
			return error.status === 429
				? "Too many tries. Wait a minute and try again."
				: GENERIC_ERROR;
	}
}

/**
 * Type the 6-digit code from the sign-in email into the tab you are already
 * in (#1861). It avoids the three ways a link fails: opened in another
 * browser, fetched by a scanner first, or too late.
 *
 * `target()` is read at submit and is where the email's link would have taken
 * the person (its `callbackURL`, unescaped): the page after a normal sign-in,
 * or the replayed authorize request on `/signin` for an OAuth prompt. The code
 * sets the session cookie in this response, so the page then navigates with a
 * full load, which is also what lets `/api/auth/oauth2/authorize` answer with
 * its own redirect.
 */
export function SignInCodeField({
	email,
	target,
}: {
	email: string;
	target: () => string;
}) {
	const [code, setCode] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	async function onSubmit(e: React.FormEvent) {
		e.preventDefault();
		if (code.length !== CODE_LENGTH || busy) return;
		setBusy(true);
		setError(null);
		try {
			const { error: refused } = await authClient.signIn.emailOtp({
				email,
				otp: code,
			});
			if (refused) {
				setBusy(false);
				setError(codeErrorMessage(refused));
				return;
			}
		} catch {
			setBusy(false);
			setError(GENERIC_ERROR);
			return;
		}
		// Busy stays on: the page is leaving.
		assignLocation(target());
	}

	return (
		<div className="space-y-3">
			<form onSubmit={onSubmit} className="space-y-2">
				<Label htmlFor="sign-in-code">
					Enter the 6-digit code we emailed you
				</Label>
				<Input
					id="sign-in-code"
					name="code"
					inputMode="numeric"
					autoComplete="one-time-code"
					maxLength={CODE_LENGTH}
					pattern="[0-9]*"
					className="h-11 text-center text-xl tracking-[0.4em] tabular-nums"
					value={code}
					onChange={(e) =>
						setCode(e.target.value.replace(/\D/g, "").slice(0, CODE_LENGTH))
					}
					aria-invalid={error ? true : undefined}
					aria-describedby={error ? "sign-in-code-error" : undefined}
				/>
				{error ? (
					<p
						id="sign-in-code-error"
						className="text-sm text-destructive"
						role="alert"
					>
						{error}
					</p>
				) : null}
				<Button
					type="submit"
					className="min-h-11 w-full"
					disabled={busy || code.length !== CODE_LENGTH}
				>
					{busy ? "Signing in…" : "Sign in"}
				</Button>
			</form>
			<p className="text-sm text-muted-foreground">
				Or tap the link in the email.
			</p>
		</div>
	);
}
