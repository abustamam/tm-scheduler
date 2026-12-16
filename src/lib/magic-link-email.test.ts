import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
	buildInviteEmail,
	buildMagicLinkEmail,
	buildSignInEmail,
	SIGN_IN_EXPIRY_SECONDS,
} from "./magic-link-email";

describe("buildMagicLinkEmail", () => {
	const url =
		"https://gavelup.app/api/auth/magic-link/verify?token=abc123&callbackURL=/";
	const built = buildMagicLinkEmail(url);

	it("uses the GavelUp subject", () => {
		expect(built.subject).toBe("Your GavelUp sign-in link");
	});

	it("includes the url in both html and text", () => {
		expect(built.html).toContain(url);
		expect(built.text).toContain(url);
	});

	it("states the 15-minute expiry and an ignore note in both parts", () => {
		expect(built.text).toContain("expires in 15 minutes");
		expect(built.text.toLowerCase()).toContain("ignore");
		expect(built.html).toContain("expires in 15 minutes");
		expect(built.html.toLowerCase()).toContain("ignore");
	});
});

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

describe("buildMagicLinkEmail is unchanged by the invite recovery sentence", () => {
	// protects=the sign-in email keeps its exact pre-#1782 bytes; fails_when=the
	// recovery sentence (or any other edit) leaks into the sign-in builder;
	// no_claim=says nothing about invite copy. The hashes were taken from the
	// builder at the pre-#1782 commit, when the lifetime was 5 minutes; #1861
	// made it 15, so the duration is put back to "5" before hashing and the
	// comparison stays against the ORIGINAL bytes (every other byte unchanged).
	it("matches the pre-change text and html byte for byte", () => {
		const built = buildMagicLinkEmail(
			"https://example.test/api/auth/magic-link/verify?token=t",
		);
		const asBefore = (s: string) =>
			s.replaceAll("expires in 15 minutes", "expires in 5 minutes");
		expect(sha256(asBefore(built.text))).toBe(
			"f3fa0d90a8cf6a9cb8461be87da1acf4d2dcadc7a8015457eb7367af2029626f",
		);
		expect(sha256(asBefore(built.html))).toBe(
			"0ac9d1cba61ff38d360376bddc0dcb62aa771eb8df03d510434f2b568f887c03",
		);
	});
});

describe("buildInviteEmail", () => {
	const url = "https://example.test/api/auth/magic-link/verify?token=t";
	const built = buildInviteEmail(url, "Harbor City");

	// protects=an expired invite tells the member how to get a new link;
	// fails_when=the sentence or the origin-derived /signin address is dropped;
	// no_claim=does not prove a /signin link signs an invited member in.
	it("tells the member in the text body where to get a new link", () => {
		expect(built.text).toContain(
			"If it has expired, go to https://example.test/signin and enter this email address to get a new one.",
		);
	});

	// protects=the HTML body links the sign-in page; fails_when=the anchor is
	// missing or points at another origin; no_claim=says nothing about styling.
	it("links the sign-in page in the html body", () => {
		expect(built.html).toContain('href="https://example.test/signin"');
	});

	// protects=the expiry sentence the issue leaves unchanged (15 minutes since
	// #1861: invites share the sign-in lifetime);
	// fails_when=the recovery sentence replaces rather than follows it;
	// no_claim=does not test the TTL itself.
	it("keeps the expiry sentence in both bodies, before the recovery sentence", () => {
		for (const body of [built.text, built.html]) {
			expect(body).toContain("This link expires in 15 minutes");
			expect(body.indexOf("This link expires in 15 minutes")).toBeLessThan(
				body.indexOf("If it has expired"),
			);
		}
	});

	// protects=club-name escaping in the HTML body; fails_when=the name is
	// interpolated raw; no_claim=does not cover the plain-text body, which is
	// not markup.
	it("still escapes a club name containing markup", () => {
		const evil = buildInviteEmail(url, "<b>Evil</b>");
		expect(evil.html).not.toContain("<b>Evil</b>");
		expect(evil.html).toContain("&lt;b&gt;Evil&lt;/b&gt;");
	});
});

describe("buildSignInEmail", () => {
	const continueUrl =
		"https://gavelup.app/signin/continue?token=abc123&callbackURL=%2Fofficers";
	const built = buildSignInEmail(continueUrl, "493027");

	// protects=the one sign-in email carries the code, exactly one link, and a
	// duration read from the constant; fails_when=the code is missing from the
	// text or html, a second link appears (for example the verify URL), the
	// duration is typed rather than read, or the code comes after the link;
	// no_claim=the mail is delivered, or that the link is the continue page (the
	// integration suite asserts that on the captured transport).
	it("has the code first, exactly one link, and the lifetime from the constant", () => {
		expect(built.text).toContain("493027");
		expect(built.html).toContain("493027");
		expect(built.subject).toContain("493027");
		expect(built.text.match(/https?:\/\//g)).toHaveLength(1);
		expect(built.html.match(/href="/g)).toHaveLength(1);
		expect(built.text.indexOf("493027")).toBeLessThan(
			built.text.indexOf(continueUrl),
		);
		const minutes = SIGN_IN_EXPIRY_SECONDS / 60;
		expect(minutes).toBe(15);
		expect(built.text).toContain(`expire in ${minutes} minutes`);
		expect(built.html).toContain(`expire in ${minutes} minutes`);
	});
});
