/**
 * The sign-in email that carries a 6-digit code as well as a link (#1861),
 * end to end through the REAL `auth.handler` and `sendSignInEmail` against the
 * test database.
 *
 * `sendEmail` is mocked, so the captured mail IS what a member's inbox would
 * hold: the tests read the code and the link out of it, exactly as a person
 * does, and then use them over HTTP the way the browser does (the code at
 * `/sign-in/email-otp`, the link by following `/signin/continue`'s button to
 * Better Auth's verify URL).
 *
 * Not covered here, and covered elsewhere: the `/signin/continue` page and the
 * code field are rendered in `signin.continue.test.tsx` and
 * `sign-in-code-field.test.tsx`; no test sends a real email.
 *
 * Run with:
 *   bunx vitest run src/server/sign-in-request.integration.test.ts
 * (a bootstrapped worktree has its own test database).
 */
import { createHash, randomBytes } from "node:crypto";
import { eq, like } from "drizzle-orm";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	type MockInstance,
	vi,
} from "vitest";
import { session as sessionTable, user, verification } from "#/db/schema";
import { hasTestDb, testDb } from "#/test/db";

vi.mock("#/db", async () => ({ db: (await import("#/test/db")).testDb }));
vi.mock("#/lib/email", () => ({ sendEmail: vi.fn(async () => {}) }));

const oauth = await import("#/test/oauth-flow");
const { sendEmail } = await import("#/lib/email");
const { magicLinkCallbackURL } = await import("#/lib/magic-link-callback");
const { oauthAuthorizeContinuation } = await import("#/lib/oauth-continuation");
const { SIGN_IN_EXPIRY_SECONDS } = await import("#/lib/magic-link-email");
const { runWithSignInCapture } = await import("#/lib/sign-in-capture");
const { verifyUrlFromSearch } = await import("#/routes/signin_.continue");
const {
	SIGN_IN_RATE_LIMITED_MESSAGE,
	sendSignInEmail,
	signInAddressLimiter,
	signInIpLimiter,
} = await import("./sign-in-request-logic");

const sent = vi.mocked(sendEmail);

// Better Auth meters `/api/auth/*` per client address, keyed on `x-real-ip`
// (see `account-email-change.integration.test.ts`). A counter keeps every
// request on its own address for the whole file.
let ipCounter = 0;
function freshIp(): string {
	const n = ipCounter++;
	return `198.20.${1 + Math.floor(n / 254)}.${1 + (n % 254)}`;
}
const headersFor = (ip: string = freshIp()) => new Headers({ "x-real-ip": ip });

describe.skipIf(!hasTestDb)("one email, a code and a link (#1861)", () => {
	const SUFFIX = randomBytes(4).toString("hex");
	const SUPERADMIN = `signin-code-admin-${SUFFIX}@example.com`;
	const emails = new Set<string>([SUPERADMIN]);
	let n = 0;
	let loaded: Awaited<ReturnType<typeof oauth.loadAuthForTest>>;
	let info: MockInstance<typeof console.info>;

	/** A never-used address, tracked for cleanup. */
	function addr(label: string): string {
		const a = `code-${label}-${SUFFIX}-${n++}@example.com`;
		emails.add(a);
		return a;
	}

	beforeAll(async () => {
		loaded = await oauth.loadAuthForTest(SUPERADMIN);
	});
	afterAll(async () => {
		await oauth.cleanupOAuth([], [...emails]);
		loaded.restoreEnv();
	});
	beforeEach(() => {
		sent.mockClear();
		info = vi.spyOn(console, "info").mockImplementation(() => {});
	});
	afterEach(() => {
		info.mockRestore();
	});

	/** What the member's inbox holds after one request. */
	function mailTo(to: string) {
		const mails = sent.mock.calls.map(([m]) => m).filter((m) => m.to === to);
		return mails;
	}

	/** The 6-digit code and the one link out of the newest mail to `to`. */
	function readMail(to: string): { code: string; links: string[] } {
		const mail = mailTo(to).at(-1);
		if (!mail) throw new Error(`no mail was sent to ${to}`);
		const code = mail.text.match(/^\d{6}$/m)?.[0];
		if (!code) throw new Error("the mail carries no 6-digit code");
		return { code, links: mail.text.match(/https?:\/\/\S+/g) ?? [] };
	}

	/** Ask for the email as `/signin` does; fails the test on a refusal. */
	async function request(
		email: string,
		callbackURL = magicLinkCallbackURL("/officers"),
		surface: "signin" | "claim" | "one-tap" = "signin",
		ip?: string,
	) {
		const result = await sendSignInEmail(
			{ email, callbackURL, surface },
			headersFor(ip),
		);
		expect(result).toEqual({ ok: true });
		return readMail(email);
	}

	/** Type the code, as `SignInCodeField` does: `POST /sign-in/email-otp`. */
	function typeCode(email: string, otp: string): Promise<Response> {
		return loaded.handler(
			new Request(`${oauth.TEST_ISSUER}/sign-in/email-otp`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					origin: oauth.TEST_ORIGIN,
					"x-real-ip": freshIp(),
				},
				body: JSON.stringify({ email, otp }),
			}),
		);
	}

	/** Tap "Continue" on the emailed page: the page's own URL rewrite, then GET. */
	function tapContinue(continueUrl: string): Promise<Response> {
		const verify = verifyUrlFromSearch(new URL(continueUrl).search);
		if (!verify) throw new Error("the continue URL carries no token");
		return loaded.handler(
			new Request(new URL(verify, oauth.TEST_ORIGIN), {
				headers: { "x-real-ip": freshIp() },
			}),
		);
	}

	const codeRows = async (email: string) =>
		(
			await testDb
				.select()
				.from(verification)
				.where(eq(verification.identifier, `sign-in-otp-${email}`))
		).length;
	const linkRows = async (email: string) =>
		(
			await testDb
				.select()
				.from(verification)
				.where(like(verification.value, `{"email":"${email}"%`))
		).length;

	const signedLines = (name: string) =>
		info.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith(name));

	// protects=ONE /signin submit sends exactly one email holding a 6-digit code
	// and exactly one link, and the link is the continue page, never Better
	// Auth's verify URL (a scanner that fetches the email's link must sign no
	// one in); fails_when=two mails go out (one per plugin), the code is missing,
	// a second link appears, or the link is /api/auth/magic-link/verify;
	// no_claim=the real Resend transport delivers: `sendEmail` is the mock and the
	// mail is read back from it.
	it("AC1: one submit sends exactly one email: a 6-digit code and one /signin/continue link", async () => {
		const email = addr("one");
		await request(email);
		expect(mailTo(email)).toHaveLength(1);
		expect(sent).toHaveBeenCalledTimes(1);
		const { code, links } = readMail(email);
		expect(code).toMatch(/^\d{6}$/);
		expect(links).toHaveLength(1);
		const link = new URL(links[0] as string);
		expect(link.pathname).toBe("/signin/continue");
		expect(link.searchParams.get("token")).toBeTruthy();
		expect(links[0]).not.toContain("/api/auth/");
		expect(mailTo(email)[0]?.html).toContain(code);
	});

	// protects=the code signs in, and so does the link, and both land where the
	// request said (the link's `Location` is the exact target, `%2B` and all, so
	// `magicLinkCallbackURL` still round-trips through the continue page);
	// fails_when=the code does not sign in, the link lands on a doubly-decoded
	// target, or the continue page's rewrite changes a byte; no_claim=the browser
	// navigates after the code (the field's own test pins that, with the target
	// `/signin` computes).
	it("AC2: the code signs in, and the link lands on the exact redirect", async () => {
		const target = "/officers?tab=a%2Bb&x=1";
		const byCode = addr("redirect-code");
		const { code } = await request(byCode, magicLinkCallbackURL(target));
		const res = await typeCode(byCode, code);
		expect(res.status).toBe(200);
		expect(res.headers.getSetCookie().length).toBeGreaterThan(0);

		const byLink = addr("redirect-link");
		const { links } = await request(byLink, magicLinkCallbackURL(target));
		const verified = await tapContinue(links[0] as string);
		expect(verified.status).toBe(302);
		expect(verified.headers.get("location")).toBe(
			new URL(target, oauth.TEST_ORIGIN).href,
		);
		expect(oauth.cookieHeaderFrom(verified)).toContain("=");
	});

	// protects=an OAuth prompt that reached /signin resumes after the CODE: the
	// session the code sets carries the replayed authorize request on to consent,
	// and the link lands on that same replay with its query byte-identical;
	// fails_when=the code's session does not satisfy authorize, or the link's
	// target differs from the continuation `/signin` built from the signed query;
	// no_claim=the consent screen or the grant (oauth-consent.integration.test.ts
	// owns those).
	it("AC2: from /oauth2/authorize, the code and the link both resume the authorize request", async () => {
		const superCookie = await oauth.signInCookie(loaded, SUPERADMIN);
		const client = await oauth.registerClient(
			loaded,
			superCookie,
			`signin code probe ${SUFFIX}`,
		);
		try {
			const start = await oauth.startAuthorize(loaded, client, null);
			expect(start.location.pathname).toBe("/signin");
			const continuation = oauthAuthorizeContinuation(
				start.location.search,
			) as string;
			expect(continuation).toBeTruthy();

			const byCode = addr("oauth-code");
			const { code } = await request(
				byCode,
				magicLinkCallbackURL(continuation),
			);
			const typed = await typeCode(byCode, code);
			expect(typed.status).toBe(200);
			const resumed = await oauth.follow(
				loaded,
				continuation,
				oauth.cookieHeaderFrom(typed),
			);
			expect(
				new URL(resumed.headers.get("location") ?? "", oauth.TEST_ORIGIN)
					.pathname,
			).toBe("/oauth/consent");

			const byLink = addr("oauth-link");
			const { links } = await request(
				byLink,
				magicLinkCallbackURL(continuation),
			);
			const verified = await tapContinue(links[0] as string);
			expect(verified.headers.get("location")).toBe(
				new URL(continuation, oauth.TEST_ORIGIN).href,
			);
		} finally {
			await oauth.cleanupOAuth([client.clientId], []);
		}
	});

	// protects=the "Save this to your account" card's request lands on
	// /claim?person=<id> by code and by link; fails_when=the surface changes the
	// target or the claim path is rewritten; no_claim=the claim itself (claim.tsx
	// and account-invite tests).
	it("AC3: a claim request signs in by code and the link lands on /claim?person=<id>", async () => {
		const person = "0c7c3a4e-1f0e-4a5e-9d2b-3a5d6e7f8a9b";
		const target = `/claim?person=${person}`;
		const byCode = addr("claim-code");
		const { code } = await request(byCode, target, "claim");
		expect((await typeCode(byCode, code)).status).toBe(200);

		const byLink = addr("claim-link");
		const { links } = await request(byLink, target, "claim");
		const verified = await tapContinue(links[0] as string);
		expect(verified.headers.get("location")).toBe(
			new URL(target, oauth.TEST_ORIGIN).href,
		);
	});

	/**
	 * A scanner's visit: GET the emailed URL, once through the auth handler (it
	 * is not an auth route, so it must answer nothing that signs in) and once as
	 * the page the app serves, server-rendered from the same URL.
	 */
	async function scannerGet(emailedUrl: string, email: string) {
		const viaHandler = await loaded.handler(
			new Request(emailedUrl, { headers: { "x-real-ip": freshIp() } }),
		);
		const { createElement } = await import("react");
		const { renderToString } = await import("react-dom/server");
		const {
			createMemoryHistory,
			createRootRoute,
			createRoute,
			createRouter,
			RouterProvider,
		} = await import("@tanstack/react-router");
		const { Route } = await import("#/routes/signin_.continue");
		const root = createRootRoute();
		const page = createRoute({
			getParentRoute: () => root,
			path: "/signin/continue",
			validateSearch: Route.options.validateSearch,
			component: Route.options.component,
		});
		const url = new URL(emailedUrl);
		const router = createRouter({
			routeTree: root.addChildren([page]),
			history: createMemoryHistory({
				initialEntries: [`${url.pathname}${url.search}`],
			}),
		});
		await router.load();
		const html = renderToString(createElement(RouterProvider, { router }));
		const people = await testDb
			.select({ id: user.id })
			.from(user)
			.where(eq(user.email, email));
		return { viaHandler, html, signedIn: people.length > 0 };
	}

	// protects=a GET of the emailed URL (what a mail scanner does) creates no
	// session and spends neither credential: afterwards the code signs in on one
	// send and the link signs in on another; fails_when=the emailed URL is an
	// /api/auth path, the page's render verifies, or the credentials are spent by
	// the visit; no_claim=the page does nothing in a browser on load:
	// signin.continue.test.tsx renders it and watches the location.
	it("AC4: a GET of the emailed URL spends nothing; the code and the tap both still sign in", async () => {
		const byCode = addr("continue-code");
		const sentCode = await request(byCode);
		const gotCode = await scannerGet(sentCode.links[0] as string, byCode);
		expect(new URL(sentCode.links[0] as string).pathname).toBe(
			"/signin/continue",
		);
		expect(gotCode.viaHandler.headers.getSetCookie()).toHaveLength(0);
		expect(gotCode.viaHandler.status).not.toBe(302);
		expect(gotCode.html).toContain("Continue to GavelUp");
		expect(gotCode.signedIn).toBe(false);
		expect(await codeRows(byCode)).toBe(1);
		expect(await linkRows(byCode)).toBe(1);
		const typed = await typeCode(byCode, sentCode.code);
		expect(typed.status).toBe(200);
		expect(typed.headers.getSetCookie().length).toBeGreaterThan(0);

		const byLink = addr("continue-link");
		const sentLink = await request(byLink);
		const gotLink = await scannerGet(sentLink.links[0] as string, byLink);
		expect(gotLink.viaHandler.headers.getSetCookie()).toHaveLength(0);
		expect(gotLink.signedIn).toBe(false);
		expect(await codeRows(byLink)).toBe(1);
		expect(await linkRows(byLink)).toBe(1);
		const tapped = await tapContinue(sentLink.links[0] as string);
		expect(tapped.status).toBe(302);
		expect(tapped.headers.getSetCookie().length).toBeGreaterThan(0);
	});

	// protects=the code's attempt budget and lifetime: three wrong codes use it
	// up, so the 4th is refused EVEN WHEN CORRECT; a code past 15 minutes is
	// refused; fails_when=allowedAttempts is raised (the 4th correct code signs in)
	// or the lifetime is not 15 minutes; no_claim=an attacker is stopped from
	// asking for a fresh code (the per-address limiter is its own test).
	it("AC5: four wrong codes in a row refuse the 4th, even correct", async () => {
		const email = addr("attempts");
		const { code } = await request(email);
		const wrong = code === "000000" ? "111111" : "000000";
		for (let i = 0; i < 3; i++) {
			expect((await typeCode(email, wrong)).status).toBe(400);
		}
		const fourth = await typeCode(email, code);
		expect(fourth.status).toBe(403);
		expect(fourth.headers.getSetCookie()).toHaveLength(0);
		expect(await codeRows(email)).toBe(0);
	});

	it("AC5: a code expires after 15 minutes", async () => {
		const email = addr("expiry");
		const { code } = await request(email);
		const [row] = await testDb
			.select()
			.from(verification)
			.where(eq(verification.identifier, `sign-in-otp-${email}`));
		const lifetimeMs = (row?.expiresAt.getTime() ?? 0) - Date.now();
		expect(SIGN_IN_EXPIRY_SECONDS).toBe(15 * 60);
		expect(lifetimeMs).toBeGreaterThan((SIGN_IN_EXPIRY_SECONDS - 30) * 1000);
		expect(lifetimeMs).toBeLessThanOrEqual(SIGN_IN_EXPIRY_SECONDS * 1000);
		// Sixteen minutes on: the stored expiry has passed.
		await testDb
			.update(verification)
			.set({ expiresAt: new Date(Date.now() - 1000) })
			.where(eq(verification.identifier, `sign-in-otp-${email}`));
		const late = await typeCode(email, code);
		expect(late.status).toBe(400);
		expect(late.headers.getSetCookie()).toHaveLength(0);
	});

	// protects=one email is one sign-in: whichever of the link and the code is used
	// first retires the other; fails_when=the unused credential still signs in
	// (the `session.create.after` cleanup is missing, or misses a case/format);
	// no_claim=two separate emails (a resend) are cancelled by each other beyond
	// the address-wide cleanup this does.
	it("AC5: after the link signs in, the code is refused", async () => {
		const email = addr("link-first");
		const { code, links } = await request(email);
		expect((await tapContinue(links[0] as string)).status).toBe(302);
		expect(await codeRows(email)).toBe(0);
		const refused = await typeCode(email, code);
		expect(refused.status).toBe(400);
		expect(refused.headers.getSetCookie()).toHaveLength(0);
	});

	it("AC5: after the code signs in, the link is refused", async () => {
		const email = addr("code-first");
		const { code, links } = await request(email);
		expect((await typeCode(email, code)).status).toBe(200);
		expect(await linkRows(email)).toBe(0);
		const refused = await tapContinue(links[0] as string);
		expect(refused.status).toBe(302);
		expect(refused.headers.get("location")).toContain("error=INVALID_TOKEN");
		expect(refused.headers.getSetCookie()).toHaveLength(0);
	});

	// protects=a roster invite keeps today's invite email, link only, with no code
	// and no code row, even while a sign-in capture is open for the same address;
	// fails_when=an invite is swallowed by a capture, or grows a code; no_claim=the
	// invite server functions themselves (account-invite tests, unchanged).
	it("AC6: an invite sends the invite email with a link and no code", async () => {
		const email = addr("invite");
		await runWithSignInCapture(email, async (capture) => {
			await loaded.auth.api.signInMagicLink({
				body: {
					email,
					callbackURL: "/claim?person=x",
					metadata: { kind: "invite", clubName: "Harbor City" },
				},
				headers: headersFor(),
			});
			expect(capture.magicLinkUrl).toBeUndefined();
		});
		const mails = mailTo(email);
		expect(mails).toHaveLength(1);
		expect(mails[0]?.subject).toBe("You're invited to Harbor City on GavelUp");
		expect(mails[0]?.text).toContain("/api/auth/magic-link/verify");
		expect(mails[0]?.text).not.toMatch(/\b\d{6}\b/);
		expect(await codeRows(email)).toBe(0);
	});

	// protects=the capture swallows ONLY its own request's sign-in mail: with none
	// open, or for another address, the plugin callbacks deliver as before;
	// fails_when=a closed capture or a mismatched address records instead of
	// sending; no_claim=a second request's capture is isolated (sign-in-capture
	// unit test).
	it("callbacks send as today when no capture is open or it is for another address", async () => {
		const plain = addr("closed");
		await loaded.auth.api.signInMagicLink({
			body: { email: plain, callbackURL: "/" },
			headers: headersFor(),
		});
		expect(mailTo(plain)).toHaveLength(1);
		expect(mailTo(plain)[0]?.subject).toBe("Your GavelUp sign-in link");

		const other = addr("other");
		const mine = addr("mine");
		await runWithSignInCapture(mine, async (capture) => {
			await loaded.auth.api.signInMagicLink({
				body: { email: other, callbackURL: "/" },
				headers: headersFor(),
			});
			expect(capture.magicLinkUrl).toBeUndefined();
		});
		expect(mailTo(other)).toHaveLength(1);
		expect(mailTo(mine)).toHaveLength(0);
	});

	// protects=the measurement lines: `signin.requested` once per send and
	// `signin.completed` once per sign-in, with the method, and neither carries an
	// address or a user id; fails_when=a line is missing, doubled, or holds `@` or
	// the user's id; no_claim=where the lines are shipped.
	it("AC7: signin.requested once per send, signin.completed once per sign-in, no address or id", async () => {
		const email = addr("logs");
		const { code } = await request(email, undefined, "claim");
		expect(signedLines("signin.requested")).toEqual([
			'signin.requested {"surface":"claim"}',
		]);
		const typed = await typeCode(email, code);
		expect(typed.status).toBe(200);
		expect(signedLines("signin.completed")).toEqual([
			'signin.completed {"method":"code"}',
		]);

		const viaLink = addr("logs-link");
		const { links } = await request(viaLink);
		await tapContinue(links[0] as string);
		expect(signedLines("signin.completed")).toEqual([
			'signin.completed {"method":"code"}',
			'signin.completed {"method":"link"}',
		]);
		const [account] = await testDb
			.select({ id: user.id })
			.from(user)
			.where(eq(user.email, email));
		const everything = info.mock.calls.map((c) => c.join(" ")).join("\n");
		expect(everything).not.toContain("@");
		expect(everything).not.toContain(account?.id ?? "no-such-id");
	});

	// protects=the limiter that `auth.api` calls skip: a 6th request from one
	// address, or for one mailbox from many addresses, mails nothing;
	// fails_when=the budget is missing (an email bomb, and unlimited fresh
	// 3-attempt code budgets for a guesser); no_claim=the exact numbers match the
	// old /sign-in/magic-link rule across a restart (it is per process).
	it("limits requests per client address and per mailbox", async () => {
		const ip = freshIp();
		for (let i = 0; i < 5; i++) {
			expect(
				(
					await sendSignInEmail(
						{ email: addr("ip"), callbackURL: "/", surface: "signin" },
						headersFor(ip),
					)
				).ok,
			).toBe(true);
		}
		sent.mockClear();
		const sixth = await sendSignInEmail(
			{ email: addr("ip"), callbackURL: "/", surface: "signin" },
			headersFor(ip),
		);
		expect(sixth).toEqual({ ok: false, message: SIGN_IN_RATE_LIMITED_MESSAGE });
		expect(sent).not.toHaveBeenCalled();

		const box = addr("box");
		for (let i = 0; i < 5; i++) {
			expect(
				(
					await sendSignInEmail(
						{ email: box, callbackURL: "/", surface: "signin" },
						headersFor(),
					)
				).ok,
			).toBe(true);
		}
		sent.mockClear();
		const limited = await sendSignInEmail(
			{ email: box.toUpperCase(), callbackURL: "/", surface: "signin" },
			headersFor(),
		);
		expect(limited.ok).toBe(false);
		expect(sent).not.toHaveBeenCalled();
		expect(signInIpLimiter.size()).toBeGreaterThan(0);
		expect(signInAddressLimiter.size()).toBeGreaterThan(0);
	});

	// protects=the code plugin's other routes are not a way around that limiter:
	// a POST to either arm of the refusal (`/email-otp/*` and
	// `/forget-password/email-otp`) over HTTP is refused, mails nothing and
	// writes no code; fails_when=either route answers; no_claim=the other
	// `/email-otp/*` routes, which share the first arm's prefix with the send route.
	it.each([
		["/email-otp/send-verification-otp", { type: "sign-in" }],
		["/forget-password/email-otp", {}],
	])("refuses %s over HTTP", async (route, extra) => {
		const email = addr("http");
		const res = await loaded.handler(
			new Request(`${oauth.TEST_ISSUER}${route}`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					origin: oauth.TEST_ORIGIN,
					"x-real-ip": freshIp(),
				},
				body: JSON.stringify({ email, ...extra }),
			}),
		);
		expect(res.status).toBe(404);
		expect(sent).not.toHaveBeenCalled();
		expect(await codeRows(email)).toBe(0);
	});

	// protects=a continuation `/signin` accepted (up to `safeRedirect`'s 2048
	// characters) still sends once its `%` are escaped to `%25`, which can grow it
	// past 2048; fails_when=the server checks the length of the ESCAPED
	// callbackURL; no_claim=a target over 2048 unescaped: that one is refused, as
	// `/signin` refuses it.
	it("sends for a 2048-character continuation whose escaping grows past 2048", async () => {
		const email = addr("long");
		const target = `/oauth2/authorize?${"a%41".repeat(Math.floor((2048 - 18) / 4))}`;
		expect(target.length).toBeLessThanOrEqual(2048);
		expect(target.length).toBeGreaterThan(2040);
		const callbackURL = magicLinkCallbackURL(target);
		expect(callbackURL.length).toBeGreaterThan(2048);
		const result = await sendSignInEmail(
			{ email, callbackURL, surface: "signin" },
			headersFor(),
		);
		expect(result).toEqual({ ok: true });
		expect(mailTo(email)).toHaveLength(1);
		const tooLong = await sendSignInEmail(
			{
				email: addr("longer"),
				callbackURL: magicLinkCallbackURL(`${target}aaaaaaaa`),
				surface: "signin",
			},
			headersFor(),
		);
		expect(tooLong.ok).toBe(false);
	});

	// protects=a callbackURL holding any escape other than the `%25` that
	// `magicLinkCallbackURL` writes is refused before anything is mailed (the
	// browser lands on decodeURIComponent of it, which the `%25` unescape the
	// check runs on would not match: `/%2F%2Fevil.example` lands on
	// `//evil.example`); a real escaped OAuth continuation still sends;
	// fails_when=the `%(?!25)` refusal is removed; no_claim=safeRedirect's own
	// rules, tested with the open-redirect cases above.
	it("refuses an escape other than %25 and accepts a real escaped continuation", async () => {
		const bad = addr("badescape");
		for (const callbackURL of [
			"/%2F%2Fevil.example",
			"/officers%2F..%2F..%2F",
			"/officers%",
		]) {
			const result = await sendSignInEmail(
				{ email: bad, callbackURL, surface: "signin" },
				headersFor(),
			);
			expect(result.ok).toBe(false);
		}
		expect(mailTo(bad)).toHaveLength(0);

		const good = addr("goodescape");
		const target =
			"/oauth2/authorize?client_id=abc&redirect_uri=https%3A%2F%2Fapp.example%2Fcb&sig=a%2Bb%3D";
		const callbackURL = magicLinkCallbackURL(target);
		expect(callbackURL).toContain("%252F");
		const ok = await sendSignInEmail(
			{ email: good, callbackURL, surface: "signin" },
			headersFor(),
		);
		expect(ok).toEqual({ ok: true });
		expect(mailTo(good)).toHaveLength(1);
	});

	// protects=the server fn's input schema takes the escaped form of a
	// 2048-character continuation (up to ~6000 characters) and refuses past
	// 6144; fails_when=the callbackURL max is lowered back to 4096 or removed;
	// no_claim=the logic's own checks, tested above.
	it("the server fn's schema accepts ~6000 characters and refuses 6145", async () => {
		const { requestSignInSchema } = await import("./sign-in-request-logic");
		const base = { email: "a@example.com", surface: "signin" as const };
		const long = (n: number) => `/${"%25".repeat(Math.floor((n - 1) / 3))}`;
		expect(
			requestSignInSchema.safeParse({ ...base, callbackURL: long(6000) })
				.success,
		).toBe(true);
		expect(
			requestSignInSchema.safeParse({ ...base, callbackURL: "a".repeat(6144) })
				.success,
		).toBe(true);
		expect(
			requestSignInSchema.safeParse({ ...base, callbackURL: "a".repeat(6145) })
				.success,
		).toBe(false);
	});

	// protects=the code is stored encrypted: a read of the verification table
	// yields neither the emailed code nor its unsalted SHA-256 (10^6 values, so
	// a hash is reversed at once); fails_when=`storeOTP` is removed ("plain") or
	// set to "hashed"; no_claim=magic-link token storage, which is Better
	// Auth's default and unchanged here.
	it("stores the code neither in clear nor as its SHA-256", async () => {
		const email = addr("stored");
		const { code } = await request(email, magicLinkCallbackURL("/officers"));
		const rows = await testDb
			.select()
			.from(verification)
			.where(eq(verification.identifier, `sign-in-otp-${email}`));
		expect(rows).toHaveLength(1);
		// Better Auth appends `:<attempts>` to the stored value. Compare the rest
		// for EQUALITY: random ciphertext can contain six digits by chance, so a
		// substring check would flake.
		const stored = rows[0].value.replace(/:\d+$/, "");
		const digest = createHash("sha256").update(code).digest();
		expect(stored).not.toBe(code);
		expect(stored).not.toBe(digest.toString("base64url"));
		expect(stored.toLowerCase()).not.toBe(digest.toString("hex"));
	});

	// protects=a failure in the send logs a class and a code, not the error: a
	// Drizzle error carries its bound params (the address, a code, a token);
	// fails_when=the line logs the error object, its message, or the address;
	// no_claim=the shape of Better Auth's own logs.
	it("logs no address or parameter when the send fails", async () => {
		const email = addr("logfail");
		const boom = Object.assign(new Error(`Postgres said: ${email} 123456`), {
			code: "23505",
		});
		sent.mockRejectedValueOnce(boom);
		const err = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const result = await sendSignInEmail(
				{
					email,
					callbackURL: magicLinkCallbackURL("/officers"),
					surface: "signin",
				},
				headersFor(),
			);
			expect(result.ok).toBe(false);
			const logged = err.mock.calls.map((c) => c.map(String).join(" "));
			expect(logged).toHaveLength(1);
			expect(logged[0]).toContain("sign-in email failed");
			expect(logged[0]).not.toContain("@");
			expect(logged[0]).not.toContain("123456");
			expect(logged[0]).not.toContain("Postgres said");
		} finally {
			err.mockRestore();
		}
	});

	// protects=same for the cleanup that runs when a session is created: the
	// delete fails with a params-carrying error and the sign-in still succeeds,
	// logging neither the address nor the code; fails_when=the cleanup line logs
	// the error; no_claim=the other two hooks' lines (they log their own errors).
	it("logs no address or parameter when the cleanup fails, and signs in anyway", async () => {
		const email = addr("cleanfail");
		const { code } = await request(email);
		// Better Auth's own deletes (consuming the code) come first; the cleanup in
		// `finishSignIn` runs after the session row is inserted, so only a delete
		// issued after that insert is made to fail.
		const realDelete = testDb.delete.bind(testDb);
		const realInsert = testDb.insert.bind(testDb);
		let sessionInserted = false;
		const ins = vi.spyOn(testDb, "insert").mockImplementation(((
			...args: Parameters<typeof realInsert>
		) => {
			if (args[0] === sessionTable) sessionInserted = true;
			return realInsert(...args);
		}) as typeof realInsert);
		const del = vi.spyOn(testDb, "delete").mockImplementation(((
			...args: Parameters<typeof realDelete>
		) => {
			if (!sessionInserted) return realDelete(...args);
			throw Object.assign(
				new Error(`delete from verification where id = ${email} -- ${code}`),
				{ code: "57014" },
			);
		}) as typeof realDelete);
		const err = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const res = await typeCode(email, code);
			expect(res.status).toBe(200);
			const logged = err.mock.calls
				.map((c) => c.map(String).join(" "))
				.filter((l) => l.includes("sign-in cleanup failed"));
			expect(logged).toHaveLength(1);
			expect(logged[0]).not.toContain("@");
			expect(logged[0]).not.toContain(code);
			expect(logged[0]).not.toContain("delete from");
		} finally {
			del.mockRestore();
			ins.mockRestore();
			err.mockRestore();
		}
	});

	// protects=a callbackURL that is not an on-origin path is never put into a
	// link that mints a session; fails_when=an absolute or protocol-relative URL
	// reaches Better Auth or a mail; no_claim=Better Auth's own origin check.
	it("refuses an off-origin callbackURL and sends nothing", async () => {
		for (const bad of ["https://evil.example/", "//evil.example", ""]) {
			const result = await sendSignInEmail(
				{ email: addr("bad"), callbackURL: bad, surface: "signin" },
				headersFor(),
			);
			expect(result.ok).toBe(false);
		}
		expect(sent).not.toHaveBeenCalled();
	});
});
