import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import {
	APIError,
	createAuthMiddleware,
	getSessionFromCtx,
	isAPIError,
} from "better-auth/api";
import { emailOTP, jwt, magicLink } from "better-auth/plugins";
import { tanstackStartCookies } from "better-auth/tanstack-start";
import { eq, or, sql } from "drizzle-orm";
import { db } from "#/db";
import { user as userTable, verification } from "#/db/schema";
import { recordAuthInitFailure } from "#/lib/auth-init-status";
import { memberEmailChange } from "#/lib/change-email-plugin";
import { throttleJwksFetches } from "#/lib/cimd-jwks-throttle";
import { fetchClientMetadataResource } from "#/lib/cimd-transport";
import { captureDevMagicLink, isDevLoginEnabled } from "#/lib/dev-login";
import { sendEmail } from "#/lib/email";
import {
	buildInviteEmail,
	buildMagicLinkEmail,
	SIGN_IN_EXPIRY_SECONDS,
} from "#/lib/magic-link-email";
import {
	CIMD_ALLOWED_CLIENT_IDS,
	isCimdClientIdAllowed,
	NOT_A_MEMBER,
	NOT_A_MEMBER_MESSAGE,
	unlistedCimdClientId,
} from "#/lib/oauth-connector-clients";
import {
	CONSENT_ACCOUNT_CHANGED,
	consentAccountMismatch,
} from "#/lib/oauth-consent-binding";
import { isRefreshRefusal } from "#/lib/oauth-refresh-refusal";
import {
	SESSION_LIFETIME_SECONDS,
	SESSION_REFRESH_SECONDS,
} from "#/lib/session-lifetime";
import {
	describeError,
	openSignInCaptureFor,
	signInCompletedLine,
} from "#/lib/sign-in-capture";
import { isSuperadminUser, reconcileSuperadminFlag } from "#/lib/superadmin";
import {
	AUTH_CONSENT_PATH,
	AUTH_SIGNIN_PATH,
	DISCOVERY_RATE_LIMIT_PATHS,
	mcpResourceUrl,
} from "#/lib/well-known-forward";
import { linkPersonToUser } from "#/server/account-link-logic";
import { mayUseConnector } from "#/server/connector-eligibility";

/** The code plugin's routes, other than `/sign-in/email-otp`; see `hooks.before`. */
const EMAIL_OTP_HTTP_ONLY_REFUSED =
	/^\/(email-otp\/|forget-password\/email-otp)/;

/**
 * Run when a session is created: log how the person got in, and retire the
 * unused half of the email they used (#1861).
 *
 * One sign-in email carries a link AND a code, and either one signs in once. The
 * other must stop working, or a forwarded or scanned copy stays live for the
 * rest of its window. The `verification` rows left for this address are the
 * unused code (`sign-in-otp-<email>`) and any unused magic-link tokens (value
 * `{"email":…}`); the one just used is already consumed.
 *
 * The log line holds the method and nothing else: no address, no user id.
 */
async function finishSignIn(
	userId: string,
	path: string | undefined,
): Promise<void> {
	const method =
		path === "/sign-in/email-otp"
			? "code"
			: path === "/magic-link/verify"
				? "link"
				: null;
	if (!method) return;
	const [row] = await db
		.select({ email: userTable.email })
		.from(userTable)
		.where(eq(userTable.id, userId))
		.limit(1);
	if (row) {
		const email = row.email.toLowerCase();
		const linkPrefix = `{"email":${JSON.stringify(email)}`.toLowerCase();
		await db
			.delete(verification)
			.where(
				or(
					eq(verification.identifier, `sign-in-otp-${email}`),
					sql`starts_with(lower(${verification.value}), ${linkPrefix})`,
				),
			);
	}
	console.info(signInCompletedLine(method));
}

export const auth = betterAuth({
	database: drizzleAdapter(db, { provider: "pg" }),
	// #1860: a session lasts 90 days and slides forward on use, at most daily.
	session: {
		expiresIn: SESSION_LIFETIME_SECONDS,
		updateAge: SESSION_REFRESH_SECONDS,
	},
	// On EVERY successful sign-in (a new session), run two independent
	// reconciliations. `session.create.after` fires for both new and returning
	// users, so both are idempotent and self-healing on the next sign-in.
	// Each is wrapped independently so one failing never blocks sign-in or the
	// other — worst case the user lands with the pre-existing state.
	//  - #188: link the sign-in account to its roster Person by email match, so
	//    linking works regardless of ordering (Person provisioned before/after).
	//  - #183 / ADR-0016: reconcile the platform superadmin flag from
	//    SUPERADMIN_EMAILS (two-way grant/revoke).
	databaseHooks: {
		session: {
			create: {
				after: async (session, context) => {
					try {
						await finishSignIn(session.userId, context?.path);
					} catch (err) {
						console.error("sign-in cleanup failed", describeError(err));
					}
					try {
						await linkPersonToUser(session.userId);
					} catch (err) {
						console.error("account-link on sign-in failed", err);
					}
					try {
						await reconcileSuperadminFlag(session.userId);
					} catch (err) {
						console.error("superadmin reconcile on sign-in failed", err);
					}
				},
			},
		},
	},
	// #843 — Approve connects the account the consent screen showed, or
	// nothing. Better Auth records the grant for whichever session cookie comes
	// with the POST, and its signed query names no user, so a screen opened as
	// A and approved after signing in as B in another tab connected B while
	// still reading "Signed in as A". `#/lib/oauth-consent-binding` has the
	// rule; `/oauth/consent` sends the id it displayed.
	//
	// #852 — and only an officer may APPROVE. `mayUseConnector` is the rule;
	// the consent screen reads the same function to hide Approve, and this is
	// what holds when the page is bypassed. A decline is always allowed. The
	// gate runs here and nowhere else: a person who approved a client earlier
	// gets later codes without the consent screen (provider behaviour), and
	// that is safe because `/api/mcp` re-resolves their clubs on every call.
	//
	// #852 — and first, on EVERY auth request: refuse unlisted metadata
	// client_ids before resolution. A URL-shaped client id that is not in
	// `CIMD_ALLOWED_CLIENT_IDS` is answered here, with the provider's own
	// unknown-client error, so it never reaches the CIMD resolver — neither
	// its fetch nor the shared fetch limits that the allowlisted client's
	// resolutions draw on. `unlistedCimdClientId` names every place a client
	// id is read from.
	hooks: {
		before: createAuthMiddleware(async (ctx) => {
			if (
				unlistedCimdClientId({
					query: ctx.query,
					body: ctx.body,
					params: ctx.params,
					authorization:
						ctx.headers?.get("authorization") ??
						ctx.request?.headers.get("authorization"),
				}) !== null
			) {
				throw new APIError("BAD_REQUEST", {
					error: "invalid_client",
					error_description: "unknown client",
				});
			}
			// #1861 — the code plugin's own endpoints are for `requestSignIn` (a
			// server call) and `/sign-in/email-otp` (typing the code). Every other
			// route it mounts would let a caller start a code that bypasses the
			// per-address limiter in `requestSignIn`, so none is reachable over HTTP.
			// `ctx.request` is set only for a request that came through the handler.
			if (ctx.request && EMAIL_OTP_HTTP_ONLY_REFUSED.test(ctx.path ?? "")) {
				throw new APIError("NOT_FOUND");
			}
			if (ctx.path !== "/oauth2/consent") return;
			const session = await getSessionFromCtx(ctx);
			// No session is not an account CHANGE: the endpoint's own session
			// middleware answers it with a 401, which the page reports as having
			// been signed out rather than as "someone else".
			if (!session) return;
			if (consentAccountMismatch(ctx.body, session.user.id)) {
				throw new APIError("BAD_REQUEST", {
					error: CONSENT_ACCOUNT_CHANGED,
					error_description:
						"The signed-in account changed since this page was opened.",
				});
			}
			if (
				ctx.body?.accept === true &&
				!(await mayUseConnector(session.user.id))
			) {
				throw new APIError("FORBIDDEN", {
					error: NOT_A_MEMBER,
					error_description: NOT_A_MEMBER_MESSAGE,
				});
			}
		}),
	},
	// #847 — where the client address comes from. Better Auth reads only
	// `x-forwarded-for` by default; Railway's edge publishes the client in
	// `X-Real-IP` instead, so resolution returned null on EVERY request since
	// launch: `session.ip_address` held the empty string on all of them, and the
	// limiter below fell back to one bucket per path shared by all traffic — 5
	// magic-link requests a minute for the whole app, not 5 each.
	//
	// This list REPLACES the default rather than extending it, and that is half
	// the fix: `x-forwarded-for` is client-settable, and with no
	// `trustedProxies` a single-entry value is trusted as-is, so leaving it
	// consulted lets a caller pick its own rate-limit bucket per request. List
	// only headers the edge sets. If a future host needs `x-forwarded-for`,
	// configure `trustedProxies` so the chain is walked from a known proxy —
	// do not add it here bare.
	advanced: {
		ipAddress: {
			ipAddressHeaders: ["x-real-ip"],
		},
	},
	// #851: migration 0087's trigger refuses a refresh token for a user with no
	// consent, which is what makes Disconnect final. The provider sees a failed
	// INSERT and Better Auth would answer an empty 500; this makes it the
	// `invalid_grant` a client knows to reconnect on. Throwing an APIError from
	// here is how the router turns it into the response.
	//
	// Setting `onError` REPLACES Better Auth's default logging, so the rest
	// reproduces it (better-auth/dist/api/index.mjs, `onError`): a schema error
	// by message, an APIError only when it is a 500 (every 401 and 400 passes
	// through here too), anything else by name. The default's extra message
	// line at an explicit `logger.level` is omitted; this config sets none.
	onAPIError: {
		onError(error, ctx) {
			if (isRefreshRefusal(error)) {
				throw new APIError("BAD_REQUEST", {
					error: "invalid_grant",
					error_description: "this app was disconnected",
				});
			}
			// The default's first branch: a schema problem is logged by message
			// whatever its status, because that is the one an operator needs.
			if (
				error &&
				typeof error === "object" &&
				"message" in error &&
				typeof error.message === "string" &&
				/column|relation|table|does not exist/.test(error.message)
			) {
				ctx.logger.error(error.message);
				return;
			}
			if (isAPIError(error)) {
				if (error.status === "INTERNAL_SERVER_ERROR") {
					ctx.logger.error(error.status, error);
				}
				return;
			}
			ctx.logger.error(
				error && typeof error === "object" && "name" in error
					? String(error.name)
					: "",
				error,
			);
		},
	},
	rateLimit: {
		enabled: true,
		// Global default: 20 requests per 60 s (covers all auth endpoints).
		window: 60,
		max: 20,
		// Tighter rule for the magic-link sign-in path to prevent email-bomb / account-enumeration.
		customRules: {
			"/sign-in/magic-link": { window: 60, max: 5 },
			// …and OFF for the two OAuth discovery documents (#842). They only reach
			// this limiter because `src/routes/[.]well-known.$.ts` forwards them into
			// `auth.handler`, and metering them breaks the connector this change
			// exists to enable. `DISCOVERY_RATE_LIMIT_PATHS` carries the reasoning and
			// is derived from the forwarder's own allowlist, so the two cannot drift.
			...Object.fromEntries(
				DISCOVERY_RATE_LIMIT_PATHS.map((path) => [path, false as const]),
			),
		},
	},
	plugins: [
		magicLink({
			// Magic links are the only way in — keep the window short. Shares one
			// constant with the email copy so the displayed duration can't drift.
			expiresIn: SIGN_IN_EXPIRY_SECONDS,
			sendMagicLink: async ({ email, url, metadata }) => {
				// #1861 — a member-requested sign-in goes out as ONE email carrying
				// this link and a code. `requestSignIn` opens a capture around the
				// two plugin calls; while it is open the link is recorded for it to
				// mail, not mailed here. An invite never takes this path.
				const capture =
					metadata?.kind === "invite" ? undefined : openSignInCaptureFor(email);
				if (capture) {
					capture.magicLinkUrl = url;
					return;
				}
				// Dev-login (local e2e) completes sign-in without an inbox by
				// redirecting to this same verify URL — stash it. Inert in prod.
				if (isDevLoginEnabled()) {
					captureDevMagicLink(email, url);
				}
				// Admin roster invites (#266) pass `metadata.kind === "invite"` (plus an
				// optional club name) so the copy reads as an invitation; every other
				// caller gets the standard sign-in email. The link itself is identical.
				const isInvite = metadata?.kind === "invite";
				const clubName =
					typeof metadata?.clubName === "string"
						? metadata.clubName
						: undefined;
				const { subject, html, text } = isInvite
					? buildInviteEmail(url, clubName)
					: buildMagicLinkEmail(url);
				await sendEmail({ to: email, subject, html, text });
			},
		}),
		// #1861 — the 6-digit code that rides in the same email as the link. It is
		// registered after `magicLink` and before `tanstackStartCookies()`, which
		// must stay last. Codes live in the existing `verification` table.
		//
		// `sendVerificationOTP` mails nothing of its own: a code is only ever sent
		// with the link, by `requestSignIn`, which captures it here. With no
		// capture open (a direct call to the plugin's endpoint, which the
		// `hooks.before` above refuses over HTTP anyway) there is nothing to send,
		// so the row it wrote is never usable by anyone.
		emailOTP({
			otpLength: 6,
			expiresIn: SIGN_IN_EXPIRY_SECONDS,
			allowedAttempts: 3,
			// The code is stored ENCRYPTED with the server's auth secret, so a read of
			// the verification table alone does not yield it. Not "hashed": Better
			// Auth's hash is an unsalted SHA-256, and a 6-digit code has only 10^6
			// values, so a hash is reversed at once. Magic-link tokens in the same
			// table are still stored in Better Auth's default form; this PR does not
			// change link storage.
			storeOTP: "encrypted",
			sendVerificationOTP: async ({ email, otp, type }) => {
				if (type !== "sign-in") return;
				const capture = openSignInCaptureFor(email);
				if (capture) capture.code = otp;
			},
		}),
		// #1091 / ADR-0030 — a member bound to a Person changes their own
		// sign-in address: verify the NEW inbox, notify the old one. A plugin of
		// ours, not Better Auth's `user.changeEmail` (which stays disabled):
		// `#/lib/change-email-plugin` says why. Its request path carries its own
		// per-address limiter rule; the per-account cap is in the logic module.
		memberEmailChange(),
		// #842 / ADR-0027 — GavelUp becomes an OAuth 2.1 authorization server so
		// claude.ai can reach `/api/mcp` from Anthropic's cloud, where a pasted
		// `tmk_` bearer token cannot go.
		//
		// `jwt()` is not optional decoration: `mcp()` signs access tokens with it
		// and serves the JWKS `requireMcpAuth` verifies against. It must come
		// FIRST — `getIssuer` reads the jwt plugin's options to decide the issuer.
		jwt(),
		// `mcp()` IS the OAuth provider (it wraps `oauthProvider()` internally), so
		// registering a separate `oauthProvider()` alongside it is an error.
		//
		// Dynamic Client Registration is deliberately OFF: neither
		// `allowDynamicClientRegistration` nor
		// `allowUnauthenticatedClientRegistration` is passed, so the registration
		// endpoint is absent from discovery entirely. Hosted Claude identifies
		// itself by URL instead (`cimd()` below, #852); a confidential client is
		// still hand-registered by the maintainer. ADR-0027 has the reasoning.
		//
		// Both pages are this app's (#843). The provider sends each a SIGNED copy
		// of the authorize query, not a `?redirect=`: `/signin` turns it back into
		// an authorize URL for its magic link (`#/lib/oauth-continuation`), and
		// `/oauth/consent` posts it to `/oauth2/consent` as `oauth_query`.
		mcp({
			loginPage: AUTH_SIGNIN_PATH,
			consentPage: AUTH_CONSENT_PATH,
			resource: mcpResourceUrl(),
			// DCR being off is NOT what closes client registration. `/oauth2/register`
			// reads `allowDynamicClientRegistration` and refuses; `/oauth2/create-client`
			// does NOT — it is a separate, routed endpoint carrying only
			// `sessionMiddleware`, and `assertClientPrivileges` is a NO-OP unless this
			// callback exists. Probed on a live server before this line was added: a
			// plain member (`is_superadmin = f`) POSTing their own session got 201 with
			// a client_id, a client_secret, their own `redirect_uris`, their own
			// `client_name`, and `resources: [".../api/mcp"]` auto-attached.
			//
			// That is a consent-phishing primitive the moment #843 ships the consent
			// screen: register "GavelUp Calendar Sync" pointing at your own server,
			// send another member an `/oauth2/authorize` link on the REAL origin, and
			// redeem their code against `/api/mcp`.
			//
			// This one callback is the whole enumeration: the provider calls
			// `assertClientPrivileges` at every create/read/update/delete/list/rotate
			// site, so a future endpoint is covered without editing a list here. It
			// fails closed — a caller with no user is denied — and superadmin is the
			// repo's existing authority for "the maintainer" (ADR-0016), which is what
			// #843's out-of-band registration script runs as.
			//
			// The flag is read from the DATABASE, not from `user.isSuperadmin`. That
			// property is always `undefined`: Better Auth's adapter builds the session
			// user from its OWN table schema and this repo declares no
			// `user.additionalFields`. The first draft of this gate tested it
			// directly, which made the callback `() => false` — the hole was closed
			// against the maintainer as well, and the test below passed anyway because
			// it only asserted the refusal. `isSuperadminUser` is the same read
			// `requireSuperadmin` has always done, and the positive case is now
			// asserted beside the negative one.
			clientPrivileges: async ({ user }) => isSuperadminUser(user?.id),
		}),
		// #852 — Client ID Metadata Documents: hosted Claude sends an `https://`
		// URL as its `client_id`, and the provider fetches the document there
		// instead of anyone registering a client or sharing a secret. Installing
		// it is also what advertises `client_id_metadata_document_supported` and
		// the `none` token auth method claude.ai looks for before choosing CIMD.
		//
		// After `mcp()`, because it extends the provider `mcp()` installs, and
		// before `tanstackStartCookies()`, which must stay last.
		//
		// `isMetadataDocumentUrlAllowed` runs BEFORE any fetch, and admits only
		// `CIMD_ALLOWED_CLIENT_IDS` by exact match — otherwise this is an
		// endpoint that fetches whatever URL a caller names and writes a client
		// row from it. The `hooks.before` above applies the same allowlist
		// earlier, before the client is resolved; this is the second line. The transport goes through `#/lib/cimd-transport` so tests
		// can serve a fixture; it resolves once, public addresses only, pinned,
		// no redirects. `onClientCreated` and `originBoundFields` are left at
		// their defaults on purpose: nothing here assigns a CIMD client trust
		// (no `skip_consent`, which would exempt it from Disconnect, #851).
		cimd({
			// ChatGPT's JWKS is fetched through this transport too, and an unknown
			// `kid` makes the provider refetch it on demand: capped per URL in
			// `#/lib/cimd-jwks-throttle`, which says why.
			fetchClientMetadataResource: throttleJwksFetches(
				fetchClientMetadataResource,
				(url) => CIMD_ALLOWED_CLIENT_IDS.has(url),
			),
			metadataProfile: "mcp-2026-07-28",
			isMetadataDocumentUrlAllowed: isCimdClientIdAllowed,
		}),
		// LAST, and Better Auth logs a warning at startup if it is not: a cookie
		// integration plugin forwards `Set-Cookie` into the framework's cookie
		// store from an `after` hook, so any plugin registered behind it can set a
		// cookie that never reaches the response. #842 put `mcp()` after this and
		// tripped exactly that warning — the OAuth flows #843 builds are
		// cookie-carrying, so the failure would have been a consent round trip
		// that silently loses its session.
		tanstackStartCookies(),
	],
});

/**
 * Report a failed Better Auth init instead of letting it reject unobserved.
 *
 * Since #842 this module does DATABASE I/O at import: `mcp()`'s `init` seeds an
 * `oauth_resource` row for the configured resource. `betterAuth()` starts that
 * eagerly and keeps ONE promise for it, which `auth.handler` awaits — so a
 * failure already reaches every real caller, and attaching a handler here hides
 * nothing. The promise stays rejected; this only gives it an observer.
 *
 * Two things that observer is worth:
 *
 * - In production it names the cause ONCE at boot, and marks the process
 *   unhealthy so `/api/health` fails — on Railway that means this DEPLOY is not
 *   promoted and the previous release keeps serving, which is what should
 *   happen to a release whose auth cannot start. Without it, a seed that fails —
 *   migrations lagging behind the image, most plausibly — surfaces as every
 *   auth request failing with the same opaque error, no first line saying why,
 *   and the healthcheck still answering 200. The failure is NOT OAuth-scoped and
 *   it never clears: `#/lib/auth-init-status` has the three reasons why.
 * - In tests it is the difference between a readable failure and a red build
 *   with green assertions. Around seventeen suites reach this module
 *   transitively (`#/server/guards`) while mocking `#/db` as `{}`, which was
 *   honest until the init write existed. Vitest reports an unhandled rejection
 *   and exits non-zero while every test passes — the exact shape
 *   `src/test/setup-env.ts` documents for the same failure mode.
 *
 * Better Auth does the same thing one layer down with its own schema check
 * (`createBetterAuth` → `pendingSchemaCheck.catch(…)`).
 */
void auth.$context.catch((err) => {
	recordAuthInitFailure(err);
	console.error(
		"better-auth init failed — OAuth resource seeding or schema check did not complete; every auth request will fail with this error until the process restarts",
		err,
	);
});
