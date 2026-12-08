/**
 * Venues (#1702), the review fix round: what the first round's tests left
 * uncovered. One transaction for a meeting edit, whitespace normalisation,
 * the history-import cut by code point, the schedule's room riding along,
 * `defaultsDiffer` on the pair, and the web and agenda-apply writers putting
 * the pair AND the old column on a row.
 *
 * Run with (in a worktree, nothing exported):
 *   bunx vitest run src/server/venue-fix-round.integration.test.ts
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	activityLog,
	apiTokens,
	clubMeetingRecurrence,
	clubs,
	meetings,
	venues,
} from "#/db/schema";
import {
	cleanup,
	hasTestDb,
	type SeededClub,
	seedClub,
	testDb,
} from "#/test/db";

vi.mock("#/db", async () => ({ db: (await import("#/test/db")).testDb }));

const { applyMeetingMetaPatch } = await import("./meetings-logic");
const { classifyMeetings } = await import("./recurrence-rule-logic");
const { ensureScheduleToppedUp } = await import("./schedule-topup-logic");
const { upsertAgendasTool } = await import("./mcp/tools/upsert-agendas");
const { hashApiToken } = await import("./api-tokens-logic");
const { applyPendingPlan, loadPendingPlan } = await import(
	"./agenda-plan-pending-logic"
);
const { previewVenueLabel, resolveVenueText, VenueValidationError } =
	await import("./venue-logic");
const { importVenueFor } = await import("./history-import-logic");

async function venueRows(clubId: string) {
	return testDb
		.select({ id: venues.id, name: venues.name })
		.from(venues)
		.where(eq(venues.clubId, clubId));
}

async function venueNamed(clubId: string, name: string) {
	const [v] = await testDb
		.insert(venues)
		.values({ clubId, name })
		.returning({ id: venues.id });
	return v!.id;
}

describe.skipIf(!hasTestDb)("a meeting edit is one transaction (#1702)", () => {
	let seed: SeededClub;
	beforeEach(async () => {
		seed = await seedClub();
	});
	afterEach(async () => {
		await cleanup(seed.clubId, [seed.adminUserId, seed.memberUserId]);
	});

	// protects=an officer's edit with NEW venue text that then fails (a meeting
	//   number another meeting holds) leaves no venue behind;
	// fails_when=the venue is resolved on the pool before the UPDATE's transaction,
	//   so the failed edit leaves an active venue row;
	// no_claim=the message a caller sees for the taken number.
	it("a taken meeting number rolls back the venue the edit would mint", async () => {
		await testDb.insert(meetings).values({
			clubId: seed.clubId,
			scheduledAt: new Date(Date.UTC(2031, 0, 5, 19)),
			meetingNumber: 7,
		});
		await expect(
			applyMeetingMetaPatch({
				meetingId: seed.meetingId,
				actorMemberId: seed.adminMemberId,
				location: "Brand New Hall",
				meetingNumber: 7,
			}),
		).rejects.toThrow();
		expect(await venueRows(seed.clubId)).toEqual([]);
		const [m] = await testDb
			.select({ venueId: meetings.venueId })
			.from(meetings)
			.where(eq(meetings.id, seed.meetingId));
		expect(m?.venueId).toBeNull();
	});

	// protects=a refused edit of a cancelled meeting leaves no venue either;
	// fails_when=the venue is minted before the cancelled-meeting refusal;
	// no_claim=n/a.
	it("a cancelled meeting's refusal rolls back the venue too", async () => {
		await testDb
			.update(meetings)
			.set({ status: "cancelled" })
			.where(eq(meetings.id, seed.meetingId));
		await expect(
			applyMeetingMetaPatch({
				meetingId: seed.meetingId,
				actorMemberId: seed.adminMemberId,
				location: "Another New Hall",
			}),
		).rejects.toThrow();
		expect(await venueRows(seed.clubId)).toEqual([]);
	});

	// protects=the web Edit dialog's officer path writes the pair, the old column
	//   (the short label) and an activity entry naming the text;
	// fails_when=the pair or the old column is missing, or the entry is not written
	//   for a text change;
	// no_claim=the room (always null here).
	it("an officer edit with text writes pair, old column and the entry", async () => {
		await applyMeetingMetaPatch({
			meetingId: seed.meetingId,
			actorMemberId: seed.adminMemberId,
			location: "  Annex ",
		});
		const [m] = await testDb
			.select({
				location: meetings.location,
				venueId: meetings.venueId,
				room: meetings.room,
			})
			.from(meetings)
			.where(eq(meetings.id, seed.meetingId));
		const vs = await venueRows(seed.clubId);
		expect(vs).toHaveLength(1);
		expect(m).toEqual({ location: "Annex", venueId: vs[0]!.id, room: null });
		const [entry] = await testDb
			.select({ detail: activityLog.detail })
			.from(activityLog)
			.where(
				and(
					eq(activityLog.targetId, seed.meetingId),
					eq(activityLog.action, "meeting_edit"),
				),
			)
			.orderBy(desc(activityLog.createdAt))
			.limit(1);
		expect(entry?.detail).toEqual({
			before: { location: null },
			after: { location: "Annex" },
		});
	});

	// protects=a save that moves only the pair (the text beside it is already what
	//   is stored) writes the pair and NO meeting_edit entry; a save that changes
	//   the text writes one (both sides of the `logged.length > 0` guard);
	// fails_when=the guard is dropped (an empty entry is written) or inverted (a
	//   text change is not logged);
	// no_claim=the entry's content for the text change (the test above pins it).
	it("writes no entry when only the pair moved", async () => {
		await testDb
			.update(meetings)
			.set({ location: "Hall" })
			.where(eq(meetings.id, seed.meetingId));
		await applyMeetingMetaPatch({
			meetingId: seed.meetingId,
			actorMemberId: seed.adminMemberId,
			location: "Hall",
		});
		const [m] = await testDb
			.select({ venueId: meetings.venueId, location: meetings.location })
			.from(meetings)
			.where(eq(meetings.id, seed.meetingId));
		expect(m?.venueId).not.toBeNull();
		expect(m?.location).toBe("Hall");
		const entries = await testDb
			.select({ id: activityLog.id })
			.from(activityLog)
			.where(
				and(
					eq(activityLog.targetId, seed.meetingId),
					eq(activityLog.action, "meeting_edit"),
				),
			);
		expect(entries).toEqual([]);
	});

	// protects=the web self-asserted TMOD (canReschedule false) may only name an
	//   active venue: unknown text is refused and mints nothing;
	// fails_when=the TMOD's text creates a venue or is stored;
	// no_claim=how the server function maps the error for the browser.
	it("a TMOD's unknown text is refused and creates no venue", async () => {
		await expect(
			applyMeetingMetaPatch({
				meetingId: seed.meetingId,
				actorMemberId: seed.memberId,
				canReschedule: false,
				location: "Somewhere Invented",
			}),
		).rejects.toBeInstanceOf(VenueValidationError);
		expect(await venueRows(seed.clubId)).toEqual([]);
		const [m] = await testDb
			.select({ venueId: meetings.venueId })
			.from(meetings)
			.where(eq(meetings.id, seed.meetingId));
		expect(m?.venueId).toBeNull();
	});
});

describe.skipIf(!hasTestDb)("venue labels ignore tabs and newlines", () => {
	const made: string[] = [];
	async function club() {
		const id = randomUUID();
		made.push(id);
		await testDb
			.insert(clubs)
			.values({ id, name: "Venue Club", slug: `venue-club-${id}` });
		return id;
	}
	afterEach(async () => {
		if (made.length === 0) return;
		await testDb.delete(clubs).where(inArray(clubs.id, made.splice(0)));
	});

	// The migration's backfill, scoped to the given clubs (as the first round's
	// suite does), run inside a rolled-back transaction.
	function statements(clubId: string): string[] {
		let tail = readFileSync(
			new URL("../../drizzle/0135_quiet_loa.sql", import.meta.url),
			"utf8",
		);
		tail = tail.slice(tail.indexOf("-- Backfill (#1702)"));
		const id = `'${clubId}'`;
		const scope = (from: string, to: string) => {
			if (!tail.includes(from)) throw new Error(`backfill changed: ${from}`);
			tail = tail.replace(from, to);
		};
		scope('FROM "clubs"\n', `FROM "clubs" WHERE "id" = ${id}\n`);
		scope(
			'FROM "club_meeting_recurrence"\n',
			`FROM "club_meeting_recurrence" WHERE "club_id" = ${id}\n`,
		);
		scope(
			'FROM "meetings"\n) AS',
			`FROM "meetings" WHERE "club_id" = ${id}\n) AS`,
		);
		for (const [t, c] of [
			["clubs", "id"],
			["club_meeting_recurrence", "club_id"],
			["meetings", "club_id"],
		]) {
			scope(
				`WHERE "venues"."club_id" = "${t}"."${c}"`,
				`WHERE "venues"."club_id" = ${id} AND "venues"."club_id" = "${t}"."${c}"`,
			);
		}
		return tail
			.split("--> statement-breakpoint")
			.map((x) => x.trim())
			.filter(Boolean);
	}

	// protects=a location of only a newline is no venue, and "\tHall\t" with
	//   "Hall" is ONE venue, every meeting pointing at it;
	// fails_when=the backfill trims spaces only (a blank-label venue appears, or
	//   two Halls);
	// no_claim=prod data shapes.
	it("the backfill makes no blank venue and one Hall", async () => {
		const a = await club();
		const at = (d: number) => new Date(Date.UTC(2031, 0, d, 19));
		await testDb.insert(meetings).values([
			{ clubId: a, scheduledAt: at(1), location: "\n" },
			{ clubId: a, scheduledAt: at(2), location: "\tHall\t" },
			{ clubId: a, scheduledAt: at(3), location: "Hall" },
			{ clubId: a, scheduledAt: at(4), location: " \r\n " },
		]);
		for (const stmt of statements(a)) await testDb.execute(sql.raw(stmt));
		const vs = await venueRows(a);
		expect(vs.map((v) => v.name)).toEqual(["Hall"]);
		const ms = await testDb
			.select({ location: meetings.location, venueId: meetings.venueId })
			.from(meetings)
			.where(eq(meetings.clubId, a));
		const pointed = ms.filter((m) => m.venueId !== null);
		expect(pointed).toHaveLength(2);
		expect(
			ms
				.filter((m) => m.venueId === null)
				.every((m) => /^[ \r\n]*$/.test(m.location ?? "")),
		).toBe(true);
	});

	// protects=the database refuses a venue whose name is only tabs/newlines, and
	//   refuses a second active "Hall" spelled with tabs;
	// fails_when=the CHECK or the label index trims spaces only;
	// no_claim=the resolver (it never inserts these).
	it("the CHECK and the unique label index use the same trim", async () => {
		const a = await club();
		await expect(
			testDb.insert(venues).values({ clubId: a, name: "\n" }),
		).rejects.toThrow();
		await testDb.insert(venues).values({ clubId: a, name: "Hall" });
		await expect(
			testDb.insert(venues).values({ clubId: a, name: "\tHALL\n" }),
		).rejects.toThrow();
	});

	// protects=a TMOD typing "Hall" matches a venue stored as "\tHall\t" (and the
	//   padded form of an officer's text matches the stored one); the label the
	//   preview renders is the stored label;
	// fails_when=findActive compares with a spaces-only trim or no trim;
	// no_claim=n/a.
	it("a TMOD's text matches a venue stored with tabs, and an officer's reuses it", async () => {
		const a = await club();
		// A venue the table already holds in the stored spelling (CHECK allows it).
		const [v] = await testDb
			.insert(venues)
			.values({ clubId: a, name: "\tHall\t" })
			.returning({ id: venues.id });
		const tmod = await resolveVenueText(testDb, a, "Hall", "tmod");
		expect(tmod.venueId).toBe(v!.id);
		const officer = await resolveVenueText(testDb, a, "\nhall ", "officer");
		expect(officer.venueId).toBe(v!.id);
		expect(await venueRows(a)).toHaveLength(1);
		// "\n" alone is no venue.
		expect(await resolveVenueText(testDb, a, "\n", "officer")).toEqual({
			venueId: null,
			room: null,
		});
	});

	// protects=a venue whose NAME is only tabs but has an address is labelled by
	//   its address in SQL (the resolver's match) as in `venueLabel`;
	// fails_when=the SQL label's inner trim is spaces-only, so the blank name wins
	//   and the address text matches nothing;
	// no_claim=n/a.
	it("a tab-only name falls back to the address for matching", async () => {
		const a = await club();
		const [v] = await testDb
			.insert(venues)
			.values({ clubId: a, name: "\t", address: "12 Main St" })
			.returning({ id: venues.id });
		const r = await resolveVenueText(testDb, a, "12 main st", "tmod");
		expect(r.venueId).toBe(v!.id);
	});

	// protects=the TMOD's refusal for a club with NO venues says so, and for one
	//   with venues lists them;
	// fails_when=the empty-club branch reads as a pick list of nothing;
	// no_claim=the exact punctuation.
	it("a TMOD in a club with no venues is told to ask an officer", async () => {
		const a = await club();
		await expect(resolveVenueText(testDb, a, "Hall", "tmod")).rejects.toThrow(
			/no venues yet/,
		);
		await venueNamed(a, "Library");
		await expect(resolveVenueText(testDb, a, "Hall", "tmod")).rejects.toThrow(
			/Pick one of the club's venues: Library/,
		);
	});

	// protects=previewVenueLabel shows a case variant as the stored label, an
	//   unknown text as its trimmed self, and blank as null;
	// fails_when=it echoes the typed case, or skips the trim;
	// no_claim=it writes nothing (asserted).
	it("previewVenueLabel renders the stored label and writes nothing", async () => {
		const a = await club();
		await venueNamed(a, "Hall");
		expect(await previewVenueLabel(testDb, a, " hALL\t")).toBe("Hall");
		expect(await previewVenueLabel(testDb, a, "  New Place ")).toBe(
			"New Place",
		);
		expect(await previewVenueLabel(testDb, a, " \n")).toBeNull();
		expect(await previewVenueLabel(testDb, a, null)).toBeNull();
		expect(await venueRows(a)).toHaveLength(1);
	});
});

describe.skipIf(!hasTestDb)("history import cuts by code point (#1702)", () => {
	const made: string[] = [];
	afterEach(async () => {
		if (made.length === 0) return;
		await testDb.delete(clubs).where(inArray(clubs.id, made.splice(0)));
	});

	// protects=an emoji straddling the 200 limit is dropped whole, never split into
	//   a lone surrogate, and the stored name is valid UTF-16 within the limit;
	// fails_when=the cut is `slice` on UTF-16 units (a lone high surrogate is left,
	//   which Postgres rejects, failing the meeting's transaction);
	// no_claim=the import's other fields.
	it("does not split an emoji at the limit", async () => {
		const id = randomUUID();
		made.push(id);
		await testDb
			.insert(clubs)
			.values({ id, name: "Import Club", slug: `import-club-${id}` });
		// 199 ASCII units, then an emoji (2 units) straddling the 200 limit.
		const text = `${"a".repeat(199)}😀tail`;
		const out = await testDb.transaction((tx) => importVenueFor(tx, id, text));
		const name = out?.location ?? "";
		expect(name).toBe("a".repeat(199));
		expect(name).not.toMatch(
			/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/,
		);
		const [v] = await venueRows(id);
		expect(v?.name).toBe("a".repeat(199));
		// An emoji wholly inside the limit is kept.
		const ok = await testDb.transaction((tx) =>
			importVenueFor(tx, id, `${"b".repeat(198)}😀tail`),
		);
		expect(ok?.location).toBe(`${"b".repeat(198)}😀`);
	});
});

describe.skipIf(!hasTestDb)("the schedule's room rides along (#1702)", () => {
	let seed: SeededClub;
	beforeEach(async () => {
		seed = await seedClub();
		await testDb.delete(meetings).where(eq(meetings.clubId, seed.clubId));
	});
	afterEach(async () => {
		await cleanup(seed.clubId, [seed.adminUserId, seed.memberUserId]);
	});

	async function ruleWith(venueId: string, room: string | null) {
		await testDb.insert(clubMeetingRecurrence).values({
			clubId: seed.clubId,
			mode: "interval",
			weekday: 2,
			intervalWeeks: 1,
			anchorDate: "2027-03-02",
			timeOfDay: "19:00",
			keepAhead: 2,
			venueId,
			room,
			location: room ? `Hall · ${room}` : "Hall",
		});
	}

	// protects=AC 7: a top-up from a rule with venue V and room "100" makes a
	//   meeting with V, "100" and the short label "Hall · 100";
	// fails_when=the room is dropped, or the old column is not the short label;
	// no_claim=the club default's room (the pair rule has its own unit tests).
	it("the top-up copies venue and room", async () => {
		const v = await venueNamed(seed.clubId, "Hall");
		await ruleWith(v, "100");
		const r = await ensureScheduleToppedUp(seed.clubId, new Date());
		expect(r.created).toBeGreaterThan(0);
		const rows = await testDb
			.select({
				location: meetings.location,
				venueId: meetings.venueId,
				room: meetings.room,
			})
			.from(meetings)
			.where(eq(meetings.clubId, seed.clubId));
		expect(rows.length).toBe(r.created);
		for (const m of rows) {
			expect(m).toEqual({ location: "Hall · 100", venueId: v, room: "100" });
		}
	});

	async function apply(
		entries: { date: string; theme?: string; location?: string | null }[],
	) {
		const raw = `tmk_${randomUUID().replaceAll("-", "")}`;
		await testDb
			.insert(apiTokens)
			.values({ userId: seed.adminUserId, tokenHash: hashApiToken(raw) });
		const preview = (await upsertAgendasTool.handler(
			{ clubId: seed.clubId, meetings: entries },
			{ rawToken: raw },
		)) as unknown as { pendingId: string };
		const view = await loadPendingPlan({
			pendingId: preview.pendingId,
			userId: seed.adminUserId,
		});
		if (view.status !== "editable") throw new Error(`got ${view.status}`);
		return applyPendingPlan({
			pendingId: preview.pendingId,
			userId: seed.adminUserId,
			planHash: view.planHash,
		});
	}

	// protects=AC 7 and AC 11: an agenda-plan create line that sends no location
	//   gets the inherited pair, room included, AND the old column; a create with
	//   text resolves it as an officer (pair + old column); an update with text
	//   moves a meeting's pair and old column;
	// fails_when=the create drops the room, writes only one of pair/old column, or
	//   an update writes only the text;
	// no_claim=the plan's preview rendering (agenda-plan.integration covers it).
	it("agenda apply: inherited pair with room, typed text on create and update", async () => {
		const v = await venueNamed(seed.clubId, "Hall");
		await ruleWith(v, "100");
		await testDb
			.update(clubMeetingRecurrence)
			.set({ enabled: false })
			.where(eq(clubMeetingRecurrence.clubId, seed.clubId));
		const result = await apply([
			{ date: "2027-03-02", theme: "Inherit" },
			{ date: "2027-03-09", theme: "Typed", location: "Annex" },
		]);
		expect(result.applied).toMatchObject({ created: 2 });
		const rows = await testDb
			.select({
				theme: meetings.theme,
				location: meetings.location,
				venueId: meetings.venueId,
				room: meetings.room,
			})
			.from(meetings)
			.where(eq(meetings.clubId, seed.clubId));
		const inherit = rows.find((r) => r.theme === "Inherit");
		const typed = rows.find((r) => r.theme === "Typed");
		expect(inherit).toEqual({
			theme: "Inherit",
			location: "Hall · 100",
			venueId: v,
			room: "100",
		});
		const annex = (await venueRows(seed.clubId)).find(
			(x) => x.name === "Annex",
		);
		expect(annex).toBeDefined();
		expect(typed).toEqual({
			theme: "Typed",
			location: "Annex",
			venueId: annex!.id,
			room: null,
		});
		// An update with text on the first meeting.
		const updated = await apply([{ date: "2027-03-02", location: "Library" }]);
		expect(updated.applied).toMatchObject({ updated: 1 });
		const [after] = await testDb
			.select({
				location: meetings.location,
				venueId: meetings.venueId,
				room: meetings.room,
			})
			.from(meetings)
			.where(
				and(eq(meetings.clubId, seed.clubId), eq(meetings.theme, "Inherit")),
			);
		const library = (await venueRows(seed.clubId)).find(
			(x) => x.name === "Library",
		);
		expect(after).toEqual({
			location: "Library",
			venueId: library!.id,
			room: null,
		});
	});
});

describe.skipIf(!hasTestDb)("defaultsDiffer compares the pair (#1702)", () => {
	let seed: SeededClub;
	let v1: string;
	let v2: string;
	let counter = 0;
	beforeEach(async () => {
		seed = await seedClub();
		await testDb.delete(meetings).where(eq(meetings.clubId, seed.clubId));
		v1 = await venueNamed(seed.clubId, "Hall");
		v2 = await venueNamed(seed.clubId, "Annex");
		await testDb
			.update(clubs)
			.set({ defaultVenueId: v1, defaultRoom: null, defaultLocation: "Hall" })
			.where(eq(clubs.id, seed.clubId));
	});
	afterEach(async () => {
		await cleanup(seed.clubId, [seed.adminUserId, seed.memberUserId]);
	});

	async function pristine(venueId: string | null, room: string | null) {
		const [club] = await testDb
			.select({ minutes: clubs.defaultMeetingMinutes })
			.from(clubs)
			.where(eq(clubs.id, seed.clubId));
		const [m] = await testDb
			.insert(meetings)
			.values({
				clubId: seed.clubId,
				scheduledAt: new Date(Date.UTC(2031, 0, 1 + counter++, 19)),
				lengthMinutes: club!.minutes,
				venueId,
				room,
			})
			.returning({ id: meetings.id });
		return m!.id;
	}

	// protects=an untouched meeting carrying EXACTLY what the top-up would give it
	//   is not "defaults_differ"; a different venue differs; the same venue with a
	//   different room differs;
	// fails_when=the comparison drops the room, or compares the old text column;
	// no_claim=the other override signals (length, link: their own suites).
	it("equal pair is untouched; different venue or room differs", async () => {
		const same = await pristine(v1, null);
		const otherVenue = await pristine(v2, null);
		const otherRoom = await pristine(v1, "100");
		const res = await classifyMeetings([same, otherVenue, otherRoom]);
		expect(res.get(same)).toBeNull();
		expect(res.get(otherVenue)).toBe("defaults_differ");
		expect(res.get(otherRoom)).toBe("defaults_differ");
	});

	// protects=with a schedule that has a venue, the default is the SCHEDULE's
	//   pair (room included), not the club's;
	// fails_when=the club default is compared even when the schedule has a venue;
	// no_claim=n/a.
	it("a schedule's pair replaces the club default as the baseline", async () => {
		await testDb.insert(clubMeetingRecurrence).values({
			clubId: seed.clubId,
			mode: "interval",
			weekday: 2,
			intervalWeeks: 1,
			anchorDate: "2027-03-02",
			timeOfDay: "19:00",
			venueId: v2,
			room: "7",
			location: "Annex · 7",
		});
		const matches = await pristine(v2, "7");
		const clubOnly = await pristine(v1, null);
		const res = await classifyMeetings([matches, clubOnly]);
		expect(res.get(matches)).toBeNull();
		expect(res.get(clubOnly)).toBe("defaults_differ");
	});
});
