import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildInviteEmail, buildMagicLinkEmail } from "./magic-link-email";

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

	it("states the 5-minute expiry and an ignore note in both parts", () => {
		expect(built.text).toContain("expires in 5 minutes");
		expect(built.text.toLowerCase()).toContain("ignore");
		expect(built.html).toContain("expires in 5 minutes");
		expect(built.html.toLowerCase()).toContain("ignore");
	});
});

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

describe("buildMagicLinkEmail is unchanged by the invite recovery sentence", () => {
	// protects=the sign-in email keeps its exact pre-#1782 bytes; fails_when=the
	// recovery sentence (or any other edit) leaks into the sign-in builder;
	// no_claim=says nothing about invite copy. The hashes were taken from the
	// builder at the parent commit.
	it("matches the pre-change text and html byte for byte", () => {
		const built = buildMagicLinkEmail(
			"https://example.test/api/auth/magic-link/verify?token=t",
		);
		expect(sha256(built.text)).toBe(
			"f3fa0d90a8cf6a9cb8461be87da1acf4d2dcadc7a8015457eb7367af2029626f",
		);
		expect(sha256(built.html)).toBe(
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

	// protects=the 5-minute sentence the issue leaves unchanged;
	// fails_when=the recovery sentence replaces rather than follows it;
	// no_claim=does not test the TTL itself.
	it("keeps the expiry sentence in both bodies, before the recovery sentence", () => {
		for (const body of [built.text, built.html]) {
			expect(body).toContain("This link expires in 5 minutes");
			expect(body.indexOf("This link expires in 5 minutes")).toBeLessThan(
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
