/**
 * Venues (#1702, part of #1700): the migration's backfill, the database's own
 * guards, the one resolver and the writers that put the pair AND the old text
 * column on a row. Against the test database.
 *
 * Run with (in a worktree, nothing exported):
 *   bunx vitest run src/server/venue-logic.integration.test.ts
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { eq, inArray, sql } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clubMeetingRecurrence, clubs, meetings, venues } from "#/db/schema";
import { hasTestDb, testDb } from "#/test/db";

vi.mock("#/db", async () => ({ db: (await import("#/test/db")).testDb }));

const { applyBatchCreateMeetings } = await import("./batch-meetings-logic");
const { applyClubProfileUpdate } = await import("./clubs-logic");
const { applyCreateMeeting } = await import("./meetings-logic");
const { saveRecurrenceRule } = await import("./recurrence-rule-logic");
const { loadPublicUpcomingMeetings } = await import("./meetings-logic");
const { loadPastMeetings } = await import("./past-meetings-logic");
const { loadPublicFlyer } = await import("./promo-logic");
const { ensureScheduleToppedUp } = await import("./schedule-topup-logic");
const {
	joinedLocation,
	resolveVenueText,
	resolveVenueWrite,
	resolveVenueWriteKeeping,
	VenueValidationError,
} = await import("./venue-logic");

const made: string[] = [];

async function club(over: Partial<typeof clubs.$inferInsert> = {}) {
	const id = randomUUID();
	made.push(id);
	await testDb
		.insert(clubs)
		.values({ id, name: "Venue Club", slug: `venue-club-${id}`, ...over });
	return id;
}

afterEach(async () => {
	if (made.length === 0) return;
	await testDb.delete(clubs).where(inArray(clubs.id, made.splice(0)));
});

/**
 * The migration's backfill statements, read from the shipped SQL and scoped to
 * the given clubs, so rows other suites leave in the shared test database can
 * neither join the backfill nor trip its unique index.
 */
function backfillStatements(clubIds: string[]): string[] {
	const ids = clubIds.map((c) => `'${c}'`).join(", ");
	const sqlText = readFileSync(
		new URL("../../drizzle/0135_quiet_loa.sql", import.meta.url),
		"utf8",
	);
	let tail = sqlText.slice(sqlText.indexOf("-- Backfill (#1702)"));
	const scope = (from: string, to: string) => {
		if (!tail.includes(from)) throw new Error(`backfill SQL changed: ${from}`);
		tail = tail.replace(from, to);
	};
	scope('FROM "clubs"\n', `FROM "clubs" WHERE "id" IN (${ids})\n`);
	scope(
		'FROM "club_meeting_recurrence"\n',
		`FROM "club_meeting_recurrence" WHERE "club_id" IN (${ids})\n`,
	);
	scope(
		'FROM "meetings"\n) AS',
		`FROM "meetings" WHERE "club_id" IN (${ids})\n) AS`,
	);
	for (const [t, c] of [
		["clubs", "id"],
		["club_meeting_recurrence", "club_id"],
		["meetings", "club_id"],
	]) {
		scope(
			`WHERE "venues"."club_id" = "${t}"."${c}"`,
			`WHERE "venues"."club_id" IN (${ids}) AND "venues"."club_id" = "${t}"."${c}"`,
		);
	}
	return tail
		.split("--> statement-breakpoint")
		.map((x) => x.trim())
		.filter(Boolean);
}

type Tx = Parameters<Parameters<typeof testDb.transaction>[0]>[0];

class Rollback extends Error {}

/** Runs the backfill over rows written with ONLY the old columns, then reads. */
async function backfilled<T>(
	clubIds: string[],
	seed: (tx: Tx) => Promise<void>,
	read: (tx: Tx) => Promise<T>,
): Promise<T> {
	let out!: T;
	try {
		await testDb.transaction(async (tx) => {
			await seed(tx);
			for (const stmt of backfillStatements(clubIds)) {
				await tx.execute(sql.raw(stmt));
			}
			out = await read(tx);
			throw new Rollback();
		});
	} catch (e) {
		if (!(e instanceof Rollback)) throw e;
	}
	return out;
}

describe.skipIf(!hasTestDb)("venues backfill (#1702)", () => {
	// protects=every non-blank location text across the three old columns becomes
	//   one venue per club per case-folded, trimmed value, and every row that had
	//   one points at it;
	// fails_when=case variants make two venues, a padded value makes its own
	//   venue, a blank/null row gets a venue, or a row is left unpointed;
	// no_claim=prod data shapes (the PR's Prod check reads those); rooms are never
	//   parsed, so every room is null.
	it("collapses case, trims, skips blanks and points every row", async () => {
		const a = await club({ defaultLocation: " Hall " });
		const b = await club({ defaultLocation: "Hall" });
		const res = await backfilled(
			[a, b],
			async (tx) => {
				await tx.insert(clubMeetingRecurrence).values({
					clubId: a,
					mode: "interval",
					weekday: 2,
					intervalWeeks: 1,
					anchorDate: "2026-01-06",
					timeOfDay: "19:00",
					location: "hall",
				});
				const at = (d: number) => new Date(Date.UTC(2030, 0, d, 19));
				await tx.insert(meetings).values([
					{ clubId: a, scheduledAt: at(1), location: "Hall" },
					{ clubId: a, scheduledAt: at(2), location: "HALL  " },
					{ clubId: a, scheduledAt: at(3), location: "Library" },
					{ clubId: a, scheduledAt: at(4), location: "   " },
					{ clubId: a, scheduledAt: at(5), location: null },
					{ clubId: b, scheduledAt: at(1), location: "Hall" },
				]);
			},
			async (tx) => {
				const vs = await tx
					.select({ clubId: venues.clubId, name: venues.name })
					.from(venues)
					.where(inArray(venues.clubId, [a, b]));
				const ms = await tx
					.select({
						clubId: meetings.clubId,
						location: meetings.location,
						venueId: meetings.venueId,
						room: meetings.room,
						name: venues.name,
					})
					.from(meetings)
					.leftJoin(venues, eq(venues.id, meetings.venueId))
					.where(inArray(meetings.clubId, [a, b]));
				const [clubA] = await tx
					.select({ id: clubs.defaultVenueId })
					.from(clubs)
					.where(eq(clubs.id, a));
				const [rule] = await tx
					.select({ id: clubMeetingRecurrence.venueId })
					.from(clubMeetingRecurrence)
					.where(eq(clubMeetingRecurrence.clubId, a));
				return { vs, ms, clubA, rule };
			},
		);

		const namesA = res.vs.filter((v) => v.clubId === a).map((v) => v.name);
		expect(namesA.map((n) => n?.toLowerCase()).sort()).toEqual([
			"hall",
			"library",
		]);
		// Trimmed: no venue name carries padding.
		expect(res.vs.every((v) => v.name === v.name?.trim())).toBe(true);
		// Club B has its own "Hall": venues are per club.
		expect(res.vs.filter((v) => v.clubId === b)).toHaveLength(1);
		const aRows = res.ms.filter((m) => m.clubId === a);
		const pointed = aRows.filter((m) => m.venueId !== null);
		expect(pointed).toHaveLength(3);
		expect(
			aRows.filter((m) => m.location === null || m.location.trim() === ""),
		).toSatisfy((rows: typeof aRows) => rows.every((r) => r.venueId === null));
		expect(res.ms.every((m) => m.room === null)).toBe(true);
		// The two Hall meetings, the default and the rule all share ONE venue.
		const hallIds = new Set(
			aRows
				.filter((m) => m.name?.toLowerCase() === "hall")
				.map((m) => m.venueId),
		);
		expect(hallIds.size).toBe(1);
		expect(res.clubA?.id).toBe([...hallIds][0]);
		expect(res.rule?.id).toBe([...hallIds][0]);
	});

	// protects=a meeting whose old text was padded or differently cased renders
	//   the venue's (trimmed) name afterwards; the old column is not rewritten;
	// fails_when=the backfill rewrites `location`, or the join renders the padded text;
	// no_claim=that every changed rendering is intended: the Prod check lists them.
	it("renders the trimmed name and leaves the old column as it was", async () => {
		const a = await club();
		const res = await backfilled(
			[a],
			async (tx) => {
				await tx.insert(meetings).values({
					clubId: a,
					scheduledAt: new Date(Date.UTC(2030, 1, 1, 19)),
					location: " Hall ",
				});
			},
			async (tx) => {
				const [m] = await tx
					.select({
						location: meetings.location,
						room: meetings.room,
						venueName: venues.name,
						venueAddress: venues.address,
					})
					.from(meetings)
					.leftJoin(venues, eq(venues.id, meetings.venueId))
					.where(eq(meetings.clubId, a));
				return m!;
			},
		);
		expect(res.location).toBe(" Hall ");
		expect(joinedLocation(res)).toBe("Hall");
	});

	// protects=the database refuses a row that points at another club's venue, on
	//   all three tables;
	// fails_when=any of the three foreign keys is single-column (club not in the key);
	// no_claim=a null venue_id is allowed (MATCH SIMPLE), by design.
	it("refuses another club's venue on a meeting, a schedule and a club default", async () => {
		const a = await club();
		const b = await club();
		const [vb] = await testDb
			.insert(venues)
			.values({ clubId: b, name: "B Hall" })
			.returning({ id: venues.id });
		await expect(
			testDb.insert(meetings).values({
				clubId: a,
				scheduledAt: new Date(Date.UTC(2030, 2, 1, 19)),
				venueId: vb!.id,
			}),
		).rejects.toThrow();
		await expect(
			testDb.insert(clubMeetingRecurrence).values({
				clubId: a,
				mode: "interval",
				weekday: 2,
				intervalWeeks: 1,
				anchorDate: "2026-01-06",
				timeOfDay: "19:00",
				venueId: vb!.id,
			}),
		).rejects.toThrow();
		await expect(
			testDb
				.update(clubs)
				.set({ defaultVenueId: vb!.id })
				.where(eq(clubs.id, a)),
		).rejects.toThrow();
		// The same pair under its own club is fine.
		await testDb
			.update(clubs)
			.set({ defaultVenueId: vb!.id })
			.where(eq(clubs.id, b));
	});

	// protects=a room never exists without its venue;
	// fails_when=the `*_room_needs_venue` check is dropped;
	// no_claim=what a room means (free text, nothing parses it).
	it("refuses a room with no venue", async () => {
		const a = await club();
		await expect(
			testDb.insert(meetings).values({
				clubId: a,
				scheduledAt: new Date(Date.UTC(2030, 3, 1, 19)),
				room: "100",
			}),
		).rejects.toThrow();
	});

	// protects=two ACTIVE venues of one club cannot share a label (case-folded),
	//   while an archived one, or another club's, can;
	// fails_when=the partial unique index loses its WHERE or its lower();
	// no_claim=the label is coalesce(name, address), so a nameless venue collides on address.
	it("keeps active labels unique per club", async () => {
		const a = await club();
		const b = await club();
		await testDb.insert(venues).values({ clubId: a, name: "Hall" });
		await expect(
			testDb.insert(venues).values({ clubId: a, name: "hall" }),
		).rejects.toThrow();
		await testDb.insert(venues).values({ clubId: b, name: "Hall" });
		await testDb
			.update(venues)
			.set({ archivedAt: new Date() })
			.where(eq(venues.clubId, a));
		await testDb.insert(venues).values({ clubId: a, name: "Hall" });
	});

	// protects=a club with venues, pointers and a default still deletes in one
	//   statement (#914), taking its venues with it;
	// fails_when=a pointer FK is RESTRICT, or the club->venue cascade is gone;
	// no_claim=the other tables of the club delete (their own suites).
	it("deletes a club whose meetings, schedule and default point at venues", async () => {
		const a = await club();
		const [v] = await testDb
			.insert(venues)
			.values({ clubId: a, name: "Hall" })
			.returning({ id: venues.id });
		await testDb
			.update(clubs)
			.set({ defaultVenueId: v!.id, defaultRoom: "1" })
			.where(eq(clubs.id, a));
		await testDb.insert(meetings).values({
			clubId: a,
			scheduledAt: new Date(Date.UTC(2030, 4, 1, 19)),
			venueId: v!.id,
		});
		await testDb.delete(clubs).where(eq(clubs.id, a));
		expect(
			await testDb.select().from(venues).where(eq(venues.clubId, a)),
		).toHaveLength(0);
		made.splice(made.indexOf(a), 1);
	});
});

describe.skipIf(!hasTestDb)("the venue resolver (#1702)", () => {
	// protects=an officer's text creates a venue named with it, and the same text
	//   in another case reuses it;
	// fails_when=a second venue is minted, or the room is not null;
	// no_claim=concurrency (the unique index covers it).
	it("officer text creates once and reuses ignoring case", async () => {
		const a = await club();
		const one = await resolveVenueText(testDb, a, "  Library ", "officer");
		const two = await resolveVenueText(testDb, a, "library", "officer");
		expect(two).toEqual(one);
		expect(one.room).toBeNull();
		const rows = await testDb
			.select({ name: venues.name })
			.from(venues)
			.where(eq(venues.clubId, a));
		expect(rows).toEqual([{ name: "Library" }]);
	});

	// protects=blank and null text are no venue and create nothing;
	// fails_when=blank text mints a venue named "";
	// no_claim=n/a.
	it("blank text is no venue", async () => {
		const a = await club();
		for (const t of ["", "   ", null, undefined]) {
			expect(await resolveVenueText(testDb, a, t, "officer")).toEqual({
				venueId: null,
				room: null,
			});
		}
		expect(
			await testDb.select().from(venues).where(eq(venues.clubId, a)),
		).toHaveLength(0);
	});

	// protects=a TMOD's text that names no active venue is refused with the list
	//   of venues, and creates nothing;
	// fails_when=the TMOD branch mints a venue (an officer-only power);
	// no_claim=that the caller maps the error to its own code.
	it("refuses a TMOD's unknown text and lists the active venues", async () => {
		const a = await club();
		await testDb.insert(venues).values({ clubId: a, name: "Hall" });
		const err = await resolveVenueText(testDb, a, "Nowhere", "tmod").catch(
			(e) => e,
		);
		expect(err).toBeInstanceOf(VenueValidationError);
		expect((err as Error).message).toContain("Hall");
		expect(
			await testDb.select().from(venues).where(eq(venues.clubId, a)),
		).toHaveLength(1);
	});

	// protects=a TMOD may pick an existing venue by its label;
	// fails_when=the TMOD branch refuses a known venue;
	// no_claim=that an archived venue is pickable (it is not).
	it("lets a TMOD pick an existing venue, but not an archived one", async () => {
		const a = await club();
		const [v] = await testDb
			.insert(venues)
			.values({ clubId: a, name: "Hall" })
			.returning({ id: venues.id });
		expect(await resolveVenueText(testDb, a, "HALL", "tmod")).toEqual({
			venueId: v!.id,
			room: null,
		});
		await testDb
			.update(venues)
			.set({ archivedAt: new Date() })
			.where(eq(venues.id, v!.id));
		await expect(resolveVenueText(testDb, a, "Hall", "tmod")).rejects.toThrow(
			VenueValidationError,
		);
	});

	// protects=text over the location limit is refused, not truncated;
	// fails_when=the length check is dropped (the venue would be saved over 200);
	// no_claim=the history importer, which caps before calling.
	it("refuses an over-long officer text", async () => {
		const a = await club();
		await expect(
			resolveVenueText(testDb, a, "x".repeat(201), "officer"),
		).rejects.toThrow(VenueValidationError);
	});

	// protects=a form that round-trips "Hall · 100" keeps its pair, room included,
	//   while changed text goes through the resolver;
	// fails_when=the round trip mints a venue named "Hall · 100" and drops the room;
	// no_claim=a room typed by hand (rooms are only ever kept, never parsed).
	it("keeps the current pair when the text is its own short label", async () => {
		const a = await club();
		const [v] = await testDb
			.insert(venues)
			.values({ clubId: a, name: "Hall" })
			.returning({ id: venues.id });
		const current = { venueId: v!.id, room: "100" };
		const kept = await resolveVenueWriteKeeping(
			testDb,
			a,
			"Hall · 100",
			"officer",
			current,
		);
		expect(kept).toEqual({
			venueId: v!.id,
			room: "100",
			location: "Hall · 100",
		});
		const changed = await resolveVenueWriteKeeping(
			testDb,
			a,
			"Library",
			"officer",
			current,
		);
		expect(changed).toMatchObject({ room: null, location: "Library" });
		expect(changed.venueId).not.toBe(v!.id);
	});
});

describe.skipIf(!hasTestDb)(
	"writers put the pair and the old column (#1702)",
	() => {
		// protects=the top-up writes the pair AND `location` (the short label) for a
		//   schedule with its own venue, a revert-safe copy;
		// fails_when=the old column is no longer written, or the pair is dropped;
		// no_claim=the room is always null in this PR.
		it("the schedule top-up copies the schedule's venue", async () => {
			const [v] = await (async () => {
				const a = await club({ timezone: "UTC" });
				const [v] = await testDb
					.insert(venues)
					.values({ clubId: a, name: "Hall" })
					.returning({ id: venues.id });
				await testDb.insert(clubMeetingRecurrence).values({
					clubId: a,
					mode: "interval",
					weekday: 2,
					intervalWeeks: 1,
					anchorDate: "2026-01-06",
					timeOfDay: "19:00",
					keepAhead: 2,
					venueId: v!.id,
					location: "Hall",
				});
				return [{ id: v!.id, clubId: a }];
			})();
			const r = await ensureScheduleToppedUp(v!.clubId, new Date());
			expect(r.created).toBeGreaterThan(0);
			const rows = await testDb
				.select({
					location: meetings.location,
					venueId: meetings.venueId,
					room: meetings.room,
				})
				.from(meetings)
				.where(eq(meetings.clubId, v!.clubId));
			expect(rows.length).toBe(r.created);
			for (const m of rows) {
				expect(m).toEqual({ location: "Hall", venueId: v!.id, room: null });
			}
		});

		// protects=a manual batch create resolves typed text as an officer and writes
		//   the pair and the old column on each meeting;
		// fails_when=the batch writes only `location`, or one venue per meeting;
		// no_claim=a TMOD path (batch create is officer-only).
		it("a batch create resolves its text once and writes both", async () => {
			const a = await club({ timezone: "UTC" });
			const res = await applyBatchCreateMeetings({
				clubId: a,
				wallTimes: ["2030-06-04T19:00", "2030-06-11T19:00"],
				location: "  Town Hall ",
			});
			expect(res.createdCount).toBe(2);
			const vs = await testDb.select().from(venues).where(eq(venues.clubId, a));
			expect(vs).toHaveLength(1);
			const ms = await testDb
				.select({
					location: meetings.location,
					venueId: meetings.venueId,
				})
				.from(meetings)
				.where(eq(meetings.clubId, a));
			expect(ms).toEqual([
				{ location: "Town Hall", venueId: vs[0]!.id },
				{ location: "Town Hall", venueId: vs[0]!.id },
			]);
		});

		// protects=resolveVenueWrite returns the old text column beside the pair;
		// fails_when=`location` comes back null for a venue (a revert would lose it);
		// no_claim=n/a.
		it("resolveVenueWrite returns pair plus old column", async () => {
			const a = await club();
			const w = await resolveVenueWrite(testDb, a, "Hall", "officer");
			expect(w.location).toBe("Hall");
			expect(w.venueId).not.toBeNull();
		});
	},
);

describe.skipIf(!hasTestDb)(
	"manual create and the club and schedule saves (#1702)",
	() => {
		// protects=a manual create with no location stores a null venue even when the
		//   club has a default venue (the server applies no club default), and with
		//   typed text stores the pair plus the old column;
		// fails_when=the create inherits the club default, or writes only `location`;
		// no_claim=the browser form's prefill (it copies the default client-side).
		it("manual create stores null with no text and the pair with text", async () => {
			const a = await club({ timezone: "UTC" });
			const [dv] = await testDb
				.insert(venues)
				.values({ clubId: a, name: "Default Hall" })
				.returning({ id: venues.id });
			await testDb
				.update(clubs)
				.set({ defaultVenueId: dv!.id, defaultRoom: "Rm 1" })
				.where(eq(clubs.id, a));
			const none = await applyCreateMeeting({
				clubId: a,
				scheduledAt: "2031-03-04T19:00",
			});
			const typed = await applyCreateMeeting({
				clubId: a,
				scheduledAt: "2031-03-11T19:00",
				location: " Annex ",
			});
			const read = async (id: string) =>
				(
					await testDb
						.select({
							location: meetings.location,
							venueId: meetings.venueId,
							room: meetings.room,
						})
						.from(meetings)
						.where(eq(meetings.id, id))
				)[0];
			expect(await read(none.meetingId)).toEqual({
				location: null,
				venueId: null,
				room: null,
			});
			const annex = await testDb
				.select({ id: venues.id })
				.from(venues)
				.where(eq(venues.clubId, a));
			expect(annex).toHaveLength(2);
			const typedRow = await read(typed.meetingId);
			expect(typedRow).toMatchObject({ location: "Annex", room: null });
			expect(typedRow?.venueId).not.toBe(dv!.id);
			expect(typedRow?.venueId).not.toBeNull();
		});

		// protects=the club-settings save resolves the typed default as an officer and
		//   writes the pair AND the old column; an omitted field leaves all three;
		// fails_when=only `default_location` is written, the room is not cleared by
		//   new text, or an omitted field wipes the pair;
		// no_claim=a TMOD path (the save is admin-only).
		it("the club-settings save writes pair and old column, and omitting leaves them", async () => {
			const a = await club();
			await applyClubProfileUpdate({
				clubId: a,
				defaultLocation: "  Library ",
			} as Parameters<typeof applyClubProfileUpdate>[0]);
			const read = async () =>
				(
					await testDb
						.select({
							text: clubs.defaultLocation,
							venueId: clubs.defaultVenueId,
							room: clubs.defaultRoom,
						})
						.from(clubs)
						.where(eq(clubs.id, a))
				)[0];
			const first = await read();
			expect(first).toMatchObject({ text: "Library", room: null });
			expect(first?.venueId).not.toBeNull();
			await applyClubProfileUpdate({
				clubId: a,
			} as Parameters<typeof applyClubProfileUpdate>[0]);
			expect(await read()).toEqual(first);
			await applyClubProfileUpdate({
				clubId: a,
				defaultLocation: null,
			} as Parameters<typeof applyClubProfileUpdate>[0]);
			expect(await read()).toEqual({ text: null, venueId: null, room: null });
		});

		// protects=the schedule save resolves its text as an officer and writes the
		//   pair AND the old column on the rule, reusing the club's venue of the
		//   same name;
		// fails_when=the rule keeps only `location`, or a second venue is minted for
		//   a name the club already has;
		// no_claim=top-up output (its own test).
		it("the schedule save writes pair and old column", async () => {
			const a = await club({ timezone: "UTC" });
			const [v] = await testDb
				.insert(venues)
				.values({ clubId: a, name: "Hall" })
				.returning({ id: venues.id });
			await saveRecurrenceRule(a, {
				mode: "interval",
				weekday: 2,
				intervalWeeks: 1,
				anchorDate: "2026-01-06",
				ordinals: null,
				timeOfDay: "19:00",
				location: " hall ",
				keepAhead: 1,
				enabled: false,
			});
			const [rule] = await testDb
				.select({
					text: clubMeetingRecurrence.location,
					venueId: clubMeetingRecurrence.venueId,
					room: clubMeetingRecurrence.room,
				})
				.from(clubMeetingRecurrence)
				.where(eq(clubMeetingRecurrence.clubId, a));
			expect(rule).toEqual({ text: "Hall", venueId: v!.id, room: null });
			expect(
				await testDb.select().from(venues).where(eq(venues.clubId, a)),
			).toHaveLength(1);
		});
	},
);

describe.skipIf(!hasTestDb)("payloads across the backfill (#1702)", () => {
	// protects=AC 2: across the backfill every public reader returns, under the
	//   same field `location`, EXACTLY what the old text column rendered with two
	//   allowed differences (trim of spaces, tabs and newlines; case variants
	//   collapsed to the group's min(value) spelling). The expected value is
	//   computed in SQL from the OLD column before the backfill, per row, over two
	//   clubs and rows like " Hall ", "hall", "Hall", "\tHall\t", a whitespace-only
	//   value and null; any other difference fails;
	// fails_when=a reader still selects the old column (the padded or lower-case
	//   spelling comes back), the join drops a venue row, a null becomes "", or a
	//   blank becomes a label;
	// no_claim=the other readers (my-activity, summary, export: their own suites);
	//   BEFORE the backfill there is no venue yet, so every reader returns null.
	it("every reader returns the old text, normalised, and nothing else", async () => {
		const a = await club({ timezone: "UTC" });
		const b = await club({ timezone: "UTC" });
		const day = 24 * 60 * 60 * 1000;
		const texts = [
			" Hall ",
			"hall",
			"Hall",
			"\tHall\t",
			"Library",
			"  Fancy\tRoom ",
			"\n",
			null,
		];
		const stamp = (i: number, dir: 1 | -1) =>
			new Date(Date.now() + dir * (10 + i) * day);
		for (const c of [a, b]) {
			await testDb.insert(meetings).values([
				...texts.map((location, i) => ({
					clubId: c,
					scheduledAt: stamp(i, 1),
					location,
				})),
				...texts.map((location, i) => ({
					clubId: c,
					scheduledAt: stamp(i, -1),
					location,
					status: "completed" as const,
				})),
			]);
		}
		// Before: legacy text only, so no reader has a venue to show yet.
		expect(
			(await loadPublicUpcomingMeetings(a)).map((m) => m.location),
		).toEqual(texts.map(() => null));

		// The expected rendering of every row, from the OLD column: the trimmed
		// text, spelled as the minimum of its case-folded group within the club.
		const ws = sql.raw("E' \\t\\r\\n'");
		const expectedRows = await testDb.execute<{
			id: string;
			expected: string | null;
		}>(sql`
			SELECT id,
				CASE WHEN btrim(location, ${ws}) = '' THEN NULL
				ELSE min(btrim(location, ${ws})) OVER (
					PARTITION BY club_id, lower(btrim(location, ${ws}))
				) END AS expected
			FROM meetings WHERE club_id IN (${a}, ${b})`);
		const expected = new Map(expectedRows.rows.map((r) => [r.id, r.expected]));
		expect(expected.size).toBe(texts.length * 4);
		// Sanity: the expectation is not trivially all-null.
		expect([...expected.values()].filter((v) => v !== null).length).toBe(6 * 4);

		for (const c of [a, b]) {
			for (const stmt of backfillStatements([c])) {
				await testDb.execute(sql.raw(stmt));
			}
		}

		for (const c of [a, b]) {
			const upcoming = await loadPublicUpcomingMeetings(c);
			expect(upcoming).toHaveLength(texts.length);
			for (const m of upcoming) {
				expect(m.location).toBe(expected.get(m.id));
			}
			const past = await loadPastMeetings({ clubId: c });
			expect(past.meetings).toHaveLength(texts.length);
			for (const m of past.meetings) {
				expect(m.location).toBe(expected.get(m.id));
			}
			for (const m of upcoming) {
				const flyer = await loadPublicFlyer(c, m.urlKey);
				expect(flyer?.meeting.location).toBe(expected.get(m.id));
			}
		}
		// The old column is untouched: it is still what a revert would read.
		const stored = await testDb
			.select({ location: meetings.location })
			.from(meetings)
			.where(inArray(meetings.clubId, [a, b]));
		expect(stored.map((r) => r.location).sort()).toEqual(
			[...texts, ...texts, ...texts, ...texts].sort(),
		);
	});
});
