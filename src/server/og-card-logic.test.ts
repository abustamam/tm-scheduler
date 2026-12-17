/**
 * Generated og:image cards (#1411): the version hash, the input builders, the
 * privacy allow-list and the renderer. Builders run against the real schema
 * (`TEST_DATABASE_URL`); the version, allow-list and render tests need none.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { PNG } from "pngjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { INK, MINT, SAND } from "#/components/agenda/print-theme";
import { clubLogos, clubs, meetings } from "#/db/schema";
import {
	cleanup,
	hasTestDb,
	type SeededClub,
	seedClub,
	testDb,
} from "#/test/db";
import { readSource } from "#/test/guard-source";

vi.mock("#/db", async () => ({ db: (await import("#/test/db")).testDb }));

const {
	CLUB_CARD_KEYS,
	FAILED_RENDER_TTL_MS,
	LRU_MAX,
	MEETING_CARD_KEYS,
	OG_RENDERER_REVISION,
	clearOgCardCache,
	ogCardCacheSize,
	respondOgCard,
	loadPublicClubCardInput,
	loadPublicMeetingCardInput,
	OG_PAGE_LABELS,
	ogCardVersion,
	renderOgCard,
} = await import("#/server/og-card-logic");
type MeetingCardInput = import("#/server/og-card-logic").MeetingCardInput;
type ClubCardInput = import("#/server/og-card-logic").ClubCardInput;

const CLUB_ID = "11111111-1111-4111-8111-111111111111";
const meetingInput: MeetingCardInput = {
	kind: "meeting",
	clubId: CLUB_ID,
	meetingId: "22222222-2222-4222-8222-222222222222",
	clubName: "Demo Club",
	logoVersion: null,
	scheduledAt: "2026-11-05T19:00:00.000Z",
	timezone: "America/Los_Angeles",
	theme: "Finding your voice",
	word: "resilient",
	location: "Room 12",
	online: false,
	status: "scheduled",
	page: null,
};
const clubInput: ClubCardInput = {
	kind: "club",
	clubId: CLUB_ID,
	clubName: "Demo Club",
	logoVersion: null,
	timezone: "America/Los_Angeles",
	nextScheduledAt: "2026-11-05T19:00:00.000Z",
	nextTheme: "Finding your voice",
};

function pngSize(png: Buffer): { w: number; h: number } {
	expect(png.subarray(1, 4).toString()).toBe("PNG");
	return { w: png.readUInt32BE(16), h: png.readUInt32BE(20) };
}

describe("ogCardVersion", () => {
	// protects=the ?v= and ETag are stable for an unchanged card;
	// fails_when=the hash depends on key order or the clock;
	// no_claim=says nothing about which fields the builders include.
	it("gives equal versions for equal inputs, whatever the key order", () => {
		const reordered = Object.fromEntries(
			Object.entries(meetingInput).reverse(),
		) as MeetingCardInput;
		expect(ogCardVersion(reordered)).toBe(ogCardVersion({ ...meetingInput }));
		expect(ogCardVersion(meetingInput)).toMatch(/^[0-9a-f]{12}$/);
	});

	// protects=a share link's image refreshes when any displayed field changes,
	// and a meeting card never shares a version with a club card;
	// fails_when=a field (kind included) is dropped from the hash;
	// no_claim=does not show the endpoint serves the new bytes.
	it("changes when any one field changes, kind included", () => {
		const base = ogCardVersion(meetingInput);
		const changes: Partial<MeetingCardInput>[] = [
			{ clubId: "33333333-3333-4333-8333-333333333333" },
			{ meetingId: "44444444-4444-4444-8444-444444444444" },
			{ clubName: "Other" },
			{ logoVersion: "1" },
			{ scheduledAt: "2026-11-06T19:00:00.000Z" },
			{ timezone: "UTC" },
			{ theme: "Other theme" },
			{ word: "other" },
			{ location: "Room 13" },
			{ online: true },
			{ status: "cancelled" },
			{ page: "agenda" },
		];
		for (const change of changes) {
			expect(ogCardVersion({ ...meetingInput, ...change })).not.toBe(base);
		}
		const sameShape = { ...clubInput, clubName: "Demo Club" };
		expect(ogCardVersion(sameShape)).not.toBe(base);
		expect(
			ogCardVersion({
				...clubInput,
				kind: "meeting",
			} as unknown as MeetingCardInput),
		).not.toBe(ogCardVersion(clubInput));
	});
});

describe("privacy allow-list", () => {
	// protects=a card input can never carry a person, role or count;
	// fails_when=a key is added to either input type or builder output;
	// no_claim=does not read the PNG; the imports test covers the reads.
	it("pins the exact input keys", () => {
		expect(Object.keys(meetingInput).sort()).toEqual(
			[...MEETING_CARD_KEYS].sort(),
		);
		expect(Object.keys(clubInput).sort()).toEqual([...CLUB_CARD_KEYS].sort());
		expect([...MEETING_CARD_KEYS].sort()).toEqual([
			"clubId",
			"clubName",
			"kind",
			"location",
			"logoVersion",
			"meetingId",
			"online",
			"page",
			"scheduledAt",
			"status",
			"theme",
			"timezone",
			"word",
		]);
		expect([...CLUB_CARD_KEYS].sort()).toEqual([
			"clubId",
			"clubName",
			"kind",
			"logoVersion",
			"nextScheduledAt",
			"nextTheme",
			"timezone",
		]);
	});

	// protects=the roll stays out of the card's reads: only clubs, meetings and
	// the club-logo table, and not the summary that names people;
	// fails_when=the module imports a people/slot/attendance table or
	// next-meeting-summary-logic;
	// no_claim=a static check of this module, not of the modules it calls.
	it("imports no people, slot or attendance source", () => {
		// Comment-blind: a comment naming a forbidden import neither fails nor
		// satisfies this.
		const src = readSource("src/server/og-card-logic.ts");
		const specifiers = [
			...src.matchAll(/(?:import|export)\s[^;]*?from\s+["']([^"']+)["']/g),
		].map((m) => m[1]);
		expect(specifiers.some((f) => /next-meeting-summary-logic/.test(f))).toBe(
			false,
		);
		// The schema may be reached by alias OR relative path, named or `* as`.
		const schemaStmts = [
			...src.matchAll(
				/(?:import|export)\s[^;]*?from\s+["'](?:#\/db\/schema|(?:\.{1,2}\/)+db\/schema)["']/g,
			),
		].map((m) => m[0]);
		expect(schemaStmts.every((t) => !/\*\s*as\s/.test(t))).toBe(true);
		const named = schemaStmts
			.flatMap((t) => /\{([^}]*)\}/.exec(t)?.[1].split(",") ?? [])
			.map((n) => n.replace(/^\s*type\s+/, "").trim())
			.filter(Boolean);
		expect(named.sort()).toEqual(["clubs", "meetingStatusEnum"]);
		for (const forbidden of [
			"people",
			"attendance",
			"slot",
			"assign",
			"rsvp",
			"guest",
		]) {
			expect(specifiers.some((f) => f.includes(forbidden))).toBe(false);
		}
	});
});

describe.skipIf(!hasTestDb)("input builders", () => {
	let seed: SeededClub;
	beforeEach(async () => {
		seed = await seedClub();
	});
	afterEach(async () => {
		await cleanup(seed.clubId, [seed.adminUserId, seed.memberUserId]);
	});

	// protects=every key of the meeting input comes from the club and meeting;
	// fails_when=a key is missing or the status/theme are not the row's own;
	// no_claim=does not render.
	it("meeting: no theme reads as null, a blank theme too", async () => {
		await testDb
			.update(meetings)
			.set({ theme: "   " })
			.where(eq(meetings.id, seed.meetingId));
		const input = await loadPublicMeetingCardInput(seed.clubId, seed.meetingId);
		expect(input?.theme).toBeNull();
		expect(Object.keys(input ?? {}).sort()).toEqual(
			[...MEETING_CARD_KEYS].sort(),
		);
	});

	// protects=an unknown or absent page is "no label", never an error, and a
	// known one is kept; fails_when=bogus or prototype keys pass the allowlist;
	// no_claim=says nothing about the rendered chip.
	it("meeting: page is allowlisted, anything else is null", async () => {
		const at = (page?: string | null) =>
			loadPublicMeetingCardInput(seed.clubId, seed.meetingId, page);
		expect((await at("agenda"))?.page).toBe("agenda");
		expect((await at("guest-book"))?.page).toBe("guest-book");
		for (const bad of ["bogus", "", "toString", "__proto__", "AGENDA", null]) {
			expect((await at(bad))?.page).toBeNull();
		}
		expect((await at())?.page).toBeNull();
	});

	// protects=a cancelled meeting's card can say so; fails_when=status lost.
	it("meeting: cancelled", async () => {
		await testDb
			.update(meetings)
			.set({ status: "cancelled" })
			.where(eq(meetings.id, seed.meetingId));
		expect(
			(await loadPublicMeetingCardInput(seed.clubId, seed.meetingId))?.status,
		).toBe("cancelled");
	});

	// protects=no logo means the GavelUp mark; fails_when=a stale version leaks.
	it("meeting: no logo has a null logo version", async () => {
		expect(
			(await loadPublicMeetingCardInput(seed.clubId, seed.meetingId))
				?.logoVersion,
		).toBeNull();
	});

	// protects=online is a boolean and the join link never enters the input;
	// fails_when=the link's value is in the input.
	it("meeting: online, without the join link", async () => {
		const room = "https://zoom.example/j/secret-room";
		await testDb
			.update(meetings)
			.set({ joinUrl: room })
			.where(eq(meetings.id, seed.meetingId));
		const input = await loadPublicMeetingCardInput(seed.clubId, seed.meetingId);
		expect(input?.online).toBe(true);
		expect(JSON.stringify(input)).not.toContain(room);
	});

	// protects=a club with nothing scheduled still gets a card; with a logo the
	// version follows it; fails_when=nextScheduledAt is not null.
	it("club: no upcoming meeting, then a logo", async () => {
		await testDb
			.update(meetings)
			.set({ status: "cancelled" })
			.where(eq(meetings.clubId, seed.clubId));
		const none = await loadPublicClubCardInput(seed.clubId);
		expect(none?.nextScheduledAt).toBeNull();
		expect(none?.nextTheme).toBeNull();
		expect(none?.logoVersion).toBeNull();
		await testDb.insert(clubLogos).values({
			clubId: seed.clubId,
			bytes: readFileSync("public/logo192.png"),
			mime: "image/png",
			updatedAt: new Date(1_700_000_000_000),
			attestedBy: seed.adminUserId,
			attestedAt: new Date(),
		});
		expect((await loadPublicClubCardInput(seed.clubId))?.logoVersion).toBe(
			"1700000000000",
		);
		expect(
			Object.keys((await loadPublicClubCardInput(seed.clubId)) ?? {}).sort(),
		).toEqual([...CLUB_CARD_KEYS].sort());
	});

	// protects=an archived or non-uuid club yields no card input;
	// fails_when=the gate is skipped.
	it("club and meeting: archived or malformed ids are null", async () => {
		await testDb
			.update(clubs)
			.set({ archivedAt: new Date() })
			.where(eq(clubs.id, seed.clubId));
		expect(await loadPublicClubCardInput(seed.clubId)).toBeNull();
		expect(
			await loadPublicMeetingCardInput(seed.clubId, seed.meetingId),
		).toBeNull();
		expect(await loadPublicClubCardInput("not-a-uuid")).toBeNull();
	});
});

describe("renderOgCard", () => {
	// protects=an over-long theme still renders a 1200x630 card;
	// fails_when=satori throws or the canvas grows; no_claim=not the pixels.
	it("renders a 200-character theme at 1200x630", async () => {
		const png = await renderOgCard({ ...meetingInput, theme: "T".repeat(200) });
		expect(pngSize(png)).toEqual({ w: 1200, h: 630 });
	});

	// protects=no logo renders (the GavelUp mark); fails_when=the mark fails.
	it("renders with no logo, meeting and club", async () => {
		expect(pngSize(await renderOgCard(meetingInput))).toEqual({
			w: 1200,
			h: 630,
		});
		expect(pngSize(await renderOgCard(clubInput))).toEqual({ w: 1200, h: 630 });
		expect(
			pngSize(
				await renderOgCard({
					...clubInput,
					nextScheduledAt: null,
					nextTheme: null,
				}),
			),
		).toEqual({ w: 1200, h: 630 });
	});

	// protects=the longest label ("Printable agenda") over a 3-line theme is
	// drawn as a pill above the headline and nothing of the card (chip, theme,
	// date, place, word) reaches the outer margin of the content column: the
	// right 50px and the top and bottom 40px stay background;
	// fails_when=the chip is dropped, sits below the headline, is wider than the
	// column, or the content grows past the margin (a huge chip font, a longer
	// stack); no_claim=measures the rendered pixels of one fixture (this theme,
	// "Room 12", no logo): not longer text, which the cross-field fixtures below
	// cover.
	it("renders 'Printable agenda' over a 3-line theme inside the margin", async () => {
		const theme = "Finding your voice together ".repeat(2).trim();
		const png = PNG.sync.read(
			await renderOgCard({ ...meetingInput, theme, page: "print" }),
		);
		expect(OG_PAGE_LABELS.print).toBe("Printable agenda");
		expect({ w: png.width, h: png.height }).toEqual({ w: 1200, h: 630 });
		const px = (x: number, y: number): [number, number, number] => {
			const i = (y * png.width + x) * 4;
			return [png.data[i] ?? 0, png.data[i + 1] ?? 0, png.data[i + 2] ?? 0];
		};
		const near = (c: [number, number, number], hex: string, tol: number) => {
			const want = [1, 3, 5].map((o) =>
				Number.parseInt(hex.slice(o, o + 2), 16),
			);
			return c.every((v, k) => Math.abs(v - (want[k] ?? 0)) <= tol);
		};
		// The content column starts after the 400px brand panel (its edge is
		// anti-aliased, so start 30px in).
		const COLUMN_X = 430;
		const off: Array<[number, number]> = [];
		let sandTop = -1;
		let sandRight = -1;
		let inkTop = -1;
		for (let y = 0; y < png.height; y++) {
			for (let x = COLUMN_X; x < png.width; x++) {
				const c = px(x, y);
				if (!near(c, MINT, 3)) off.push([x, y]);
				if (near(c, SAND, 2)) {
					if (sandTop < 0) sandTop = y;
					if (x > sandRight) sandRight = x;
				}
				if (inkTop < 0 && near(c, INK, 40)) inkTop = y;
			}
		}
		const inBand = off.filter(([x, y]) => x >= 1150 || y < 40 || y >= 590);
		expect(inBand).toEqual([]);
		// Something is drawn, the pill is above the headline, and inside 1150.
		expect(off.length).toBeGreaterThan(1000);
		expect(sandTop).toBeGreaterThan(40);
		expect(sandTop).toBeLessThan(inkTop);
		expect(sandRight).toBeLessThan(1150);
	});

	// The cross-field fixtures (CODING_STANDARDS "A fixture that spans ONE axis"):
	// every unbounded field long at once, at its cap, with and without the chip.
	// `where` and `theme` cap at MEETING_LIMITS (200), the word at WOD_LIMITS (60).
	const rep = (s: string, n: number) =>
		s.repeat(Math.ceil(n / s.length)).slice(0, n);
	const contentColumn = async (input: MeetingCardInput) => {
		const png = PNG.sync.read(await renderOgCard(input));
		const bg = [1, 3, 5].map((o) => Number.parseInt(MINT.slice(o, o + 2), 16));
		let top = Number.POSITIVE_INFINITY;
		let bottom = -1;
		let right = -1;
		for (let y = 0; y < png.height; y++) {
			for (let x = 430; x < png.width; x++) {
				const i = (y * png.width + x) * 4;
				const c = [
					png.data[i] ?? 0,
					png.data[i + 1] ?? 0,
					png.data[i + 2] ?? 0,
				];
				if (c.every((v, k) => Math.abs(v - (bg[k] ?? 0)) <= 3)) continue;
				top = Math.min(top, y);
				bottom = Math.max(bottom, y);
				right = Math.max(right, x);
			}
		}
		return { top, bottom, right };
	};
	const hostile: Record<string, Partial<MeetingCardInput>> = {
		"theme and venue at their caps (words)": {
			theme: rep("Finding your voice together ", 200).trim(),
			location: rep("Community Hall room ", 200).trim(),
			word: rep("W", 60),
		},
		"the 96-character theme and 62-character venue Codex rendered": {
			theme: rep("Finding your voice together ", 96).trim(),
			location: rep("Community Hall room ", 62).trim(),
		},
		"theme and venue at their caps, no break points": {
			theme: "W".repeat(200),
			location: "W".repeat(200),
			word: "W".repeat(60),
		},
	};
	for (const [name, over] of Object.entries(hostile)) {
		for (const page of [null, "print"] as const) {
			// protects=the stack of chip, theme, date, venue and Word of the Day stays
			// inside the content column's margin (right 50px, top and bottom 40px) for
			// the widest valid text, with and without the chip, and the Word of the Day
			// (the lowest element) is still drawn, so a fix that drops it fails;
			// fails_when=lineClamp stops clamping (the Line goes back to a flex box),
			// a clamp is raised so the stack grows, or the word is dropped;
			// no_claim=ASCII glyphs only (emoji and CJK draw as the missing-glyph box),
			// no logo (the brand panel is a separate 400px column), and the cancelled
			// stamp is a deliberate centred overlay, not measured here.
			it(`keeps ${name} inside the margin ${page ? "with the chip" : "with no chip"}`, async () => {
				const input = { ...meetingInput, word: "resilient", ...over, page };
				const withWord = await contentColumn(input);
				const noWord = await contentColumn({ ...input, word: null });
				expect(withWord.top).toBeGreaterThanOrEqual(40);
				expect(withWord.bottom).toBeLessThan(590);
				expect(withWord.right).toBeLessThan(1150);
				// The word is drawn: it extends the ink below the card without it.
				expect(withWord.bottom).toBeGreaterThan(noWord.bottom + 10);
			});
		}
	}

	// protects=the renderer revision moved with the chip (cached cards refresh);
	// fails_when=the layout changes without a bump.
	it("is at renderer revision 2", () => {
		expect(OG_RENDERER_REVISION).toBe(2);
	});

	// protects=the cancelled card renders and differs from the live one;
	// fails_when=the stamp is not drawn; no_claim=not that it reads "Cancelled".
	it("renders a cancelled card that differs from the live card", async () => {
		const live = await renderOgCard(meetingInput);
		const cancelled = await renderOgCard({
			...meetingInput,
			status: "cancelled",
		});
		expect(pngSize(cancelled)).toEqual({ w: 1200, h: 630 });
		expect(cancelled.equals(live)).toBe(false);
	});
});

describe("OG_PAGE_LABELS", () => {
	// protects=the label text is a fixed constant per key (never user input);
	// fails_when=a key or text drifts from the issue's table;
	// no_claim=does not show routes use the keys.
	it("is the fixed allowlist", () => {
		expect(OG_PAGE_LABELS).toEqual({
			agenda: "Agenda",
			print: "Printable agenda",
			present: "Slides",
			word: "Word of the Day",
			rsvp: "RSVP",
			vote: "Vote",
			feedback: "Feedback",
			"guest-book": "Guest book",
		});
	});
});

describe("ogCardVersion includes the renderer revision", () => {
	// protects=a layout/font/locale change invalidates every cached card and
	// ETag; fails_when=the revision is left out of the hash;
	// no_claim=does not prove anyone bumps it.
	it("hashes the revision, not just the input", () => {
		const keys = Object.entries(meetingInput).sort(([a], [b]) =>
			a < b ? -1 : 1,
		);
		const without = createHash("sha256")
			.update(JSON.stringify(Object.fromEntries(keys)))
			.digest("hex")
			.slice(0, 12);
		const withRev = createHash("sha256")
			.update(
				JSON.stringify(
					Object.fromEntries(
						Object.entries({
							rendererRevision: OG_RENDERER_REVISION,
							...meetingInput,
						}).sort(([a], [b]) => (a < b ? -1 : 1)),
					),
				),
			)
			.digest("hex")
			.slice(0, 12);
		expect(ogCardVersion(meetingInput)).toBe(withRev);
		expect(ogCardVersion(meetingInput)).not.toBe(without);
	});
});

describe("respondOgCard cache and single-flight", () => {
	const png = (n: number) => Buffer.from(`png-${n}`);
	const withName = (n: number | string): MeetingCardInput => ({
		...meetingInput,
		clubName: `Club ${n}`,
	});
	const get = (
		input: MeetingCardInput,
		render: (i: import("#/server/og-card-logic").OgCardInput) => Promise<{
			png: Buffer;
			version: string;
		}>,
	) =>
		respondOgCard(
			async () => input,
			new Request("http://x/api/og/meeting/a/b.png"),
			render,
		);
	beforeEach(() => clearOgCardCache());

	// protects=N concurrent requests for one cold card render it ONCE, and all
	// get the same bytes; fails_when=each request rasterises on its own, which
	// on one Node process is an event-loop exhaustion vector;
	// no_claim=says nothing about distinct cards.
	it("renders a cold card exactly once for 25 concurrent requests", async () => {
		let release: () => void = () => {};
		const gate = new Promise<void>((r) => {
			release = r;
		});
		const render = vi.fn(async (i: { clubName: string }) => {
			await gate;
			return { png: png(1), version: `v-${i.clubName}` };
		});
		const inflight = Array.from({ length: 25 }, () =>
			get(withName("one"), render),
		);
		// Let every request reach the pending render before it resolves.
		await new Promise((r) => setTimeout(r, 20));
		release();
		const res = await Promise.all(inflight);
		expect(render).toHaveBeenCalledTimes(1);
		for (const r of res) {
			expect(r.status).toBe(200);
			expect(Buffer.from(await r.arrayBuffer()).equals(png(1))).toBe(true);
		}
		// And the next request is a cache hit.
		await get(withName("one"), render);
		expect(render).toHaveBeenCalledTimes(1);
	});

	// protects=the LRU holds at most LRU_MAX cards and evicts the OLDEST;
	// fails_when=the cap is lost (unbounded memory) or the newest is evicted;
	// no_claim=the constant's value is not pinned, only its meaning.
	it("never holds more than LRU_MAX cards and evicts the oldest", async () => {
		const render = vi.fn(async (i: { clubName: string }) => ({
			png: png(0),
			version: i.clubName,
		}));
		for (let n = 0; n < LRU_MAX + 1; n++) await get(withName(n), render);
		expect(render).toHaveBeenCalledTimes(LRU_MAX + 1);
		expect(ogCardCacheSize()).toBe(LRU_MAX);
		await get(withName(LRU_MAX), render); // newest: still cached
		expect(render).toHaveBeenCalledTimes(LRU_MAX + 1);
		await get(withName(0), render); // oldest: evicted, renders again
		expect(render).toHaveBeenCalledTimes(LRU_MAX + 2);
	});

	// protects=a card that fails to render is not retried on every hit for
	// FAILED_RENDER_TTL_MS, and recovers after it;
	// fails_when=every request re-runs the failing render;
	// no_claim=says nothing about what the fallback looks like.
	it("serves the fallback without re-rendering inside the failure window", async () => {
		const spy = vi.spyOn(console, "error").mockImplementation(() => {});
		vi.useFakeTimers();
		try {
			const render = vi.fn(async () => {
				throw new Error("boom");
			});
			for (let i = 0; i < 3; i++) {
				const r = await get(withName("bad"), render);
				expect(r.status).toBe(200);
				expect(r.headers.get("etag")).toBeNull();
			}
			expect(render).toHaveBeenCalledTimes(1);
			vi.advanceTimersByTime(FAILED_RENDER_TTL_MS + 1);
			await get(withName("bad"), render);
			expect(render).toHaveBeenCalledTimes(2);
		} finally {
			vi.useRealTimers();
			spy.mockRestore();
		}
	});
});

describe("renderOgCard stress (every unbounded field long at once)", () => {
	// The caps: the club name's is `AREA_CLUB_NAME_MAX` (120); theme, word and
	// location have no server-side cap, so 500 characters stands in for "very
	// long". Bound: 8 s per render on a dev laptop (measured ~0.5 s).
	const BOUND_MS = 8000;
	const mixed = (n: number) =>
		"Wörld 世界の挨拶 😀🎤 ".repeat(Math.ceil(n / 14)).slice(0, n);

	// protects=no combination of long text, emoji and CJK makes satori throw or
	// grows the canvas; fails_when=a glyph or a long field breaks the layout
	// engine; no_claim=not how it looks: emoji and CJK are not in the woff
	// subset, so they draw as satori's missing-glyph box, never an error.
	it("renders 1200x630 within the bound, meeting and club", async () => {
		const meeting = {
			...meetingInput,
			clubName: mixed(120),
			theme: mixed(500),
			word: mixed(500),
			location: mixed(500),
		};
		const club = {
			...clubInput,
			clubName: mixed(120),
			nextTheme: mixed(500),
		};
		for (const input of [meeting, club]) {
			const t0 = performance.now();
			const png = await renderOgCard(input);
			const ms = performance.now() - t0;
			console.info(`[og stress] ${input.kind}: ${Math.round(ms)} ms`);
			expect(pngSize(png)).toEqual({ w: 1200, h: 630 });
			expect(ms).toBeLessThan(BOUND_MS);
		}
	});
});
