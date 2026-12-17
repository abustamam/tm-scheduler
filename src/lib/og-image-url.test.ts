import { describe, expect, it } from "vitest";
import {
	meetingOgImage,
	meetingPageShare,
	OG_PAGE_LABELS,
	ogPageKeyOf,
} from "./og-image-url";

const U = "11111111-1111-4111-8111-111111111111";

describe("meetingOgImage", () => {
	// protects=the card URL's query: page first, then v, no stray `?`;
	// fails_when=the order flips, a `?` is left behind or a part is dropped;
	// no_claim=says nothing about what the endpoint does with them.
	it("builds page only, v only, both, neither", () => {
		const base = `/api/og/meeting/${U}/2026-11-04.png`;
		expect(meetingOgImage(U, "2026-11-04", null, "agenda")).toBe(
			`${base}?page=agenda`,
		);
		expect(meetingOgImage(U, "2026-11-04", "abc")).toBe(`${base}?v=abc`);
		expect(meetingOgImage(U, "2026-11-04", "abc", "agenda")).toBe(
			`${base}?page=agenda&v=abc`,
		);
		expect(meetingOgImage(U, "2026-11-04", undefined)).toBe(base);
		expect(meetingOgImage(undefined, "2026-11-04", "abc")).toBeUndefined();
	});
});

describe("ogPageKeyOf", () => {
	// protects=only the allowlist reaches the card; fails_when=a prototype key
	// or a wrong-case key passes; no_claim=none beyond protects.
	it("accepts the allowlist and nulls everything else", () => {
		for (const k of Object.keys(OG_PAGE_LABELS)) {
			expect(ogPageKeyOf(k)).toBe(k);
		}
		for (const bad of ["bogus", "", "AGENDA", "constructor", null, undefined]) {
			expect(ogPageKeyOf(bad)).toBeNull();
		}
	});
});

describe("meetingPageShare", () => {
	// protects=a lookup failure keeps the card and a club-led title;
	// fails_when=the head throws or loses the image; no_claim=none beyond that.
	it("without share info: card without v, no date", () => {
		const m = meetingPageShare({
			clubName: "Acme",
			meetingKey: "k",
			og: { clubUuid: U, page: "agenda", info: null },
			noun: "agenda",
			path: "/club/acme/meeting/k/agenda",
			title: "Agenda — Acme",
		});
		expect(m.find((t) => "title" in t)).toEqual({ title: "Agenda — Acme" });
		expect(m.find((t) => t.property === "og:title")?.content).toBe(
			"Acme agenda",
		);
		expect(m.find((t) => t.property === "og:image")?.content).toBe(
			`https://gavelup.app/api/og/meeting/${U}/k.png?page=agenda`,
		);
	});

	// protects=a missing `og` (pending loader) keeps the static image;
	// fails_when=`/api/og/meeting/undefined/...` is emitted.
	it("without og: default image", () => {
		const m = meetingPageShare({
			clubName: "Acme",
			meetingKey: "k",
			og: undefined,
			noun: "flyer",
			path: "/p",
			title: "Flyer",
		});
		expect(m.find((t) => t.property === "og:image")?.content).toBe(
			"https://gavelup.app/og/default.png",
		);
	});
});
