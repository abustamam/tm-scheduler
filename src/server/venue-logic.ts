// Venues, the database half (#1702, part of #1700). The pure rules (labels, the
// short and full renderings, `effectiveVenue`) are in `#/lib/venue`. This file
// holds the ONE resolver that turns typed text into a `(venueId, room)` pair,
// and the helpers every writer and reader of `meetings.location` shares.
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { db } from "#/db";
import { VENUE_LABEL_SQL, venues } from "#/db/schema";
import { MEETING_LIMITS } from "#/lib/meeting-limits";
import {
	trimVenueText,
	type VenueNames,
	type VenueRef,
	venueLabel,
	venueShort,
} from "#/lib/venue";
import { VENUE_ADDRESS_MAX } from "#/lib/venue-limits";

export type VenueConn =
	| typeof db
	| Parameters<Parameters<(typeof db)["transaction"]>[0]>[0];

/** Who typed the text. Officers (admin/vpe) may mint a venue; a TMOD may only pick one. */
export type VenueActor = "officer" | "tmod";

/** A TMOD's text that names no active venue. Callers surface it as `VALIDATION`. */
export class VenueValidationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "VenueValidationError";
	}
}

const EMPTY: VenueRef = { venueId: null, room: null };

/**
 * The columns a reader selects from a left-joined `venues` row, beside the
 * pointing table's own `room`. Spread it into a select and read the result with
 * {@link joinedLocation}.
 */
export const VENUE_JOIN_COLUMNS = {
	venueName: venues.name,
	venueAddress: venues.address,
} as const;

/**
 * The legacy `location` string for a row read with {@link VENUE_JOIN_COLUMNS}
 * and a left join: the short rendering, null with no venue. Every payload that
 * returned `meetings.location` returns this under the same field name.
 */
export function joinedLocation(row: {
	venueName: string | null;
	venueAddress: string | null;
	room: string | null;
}): string | null {
	if (row.venueName === null && row.venueAddress === null) return null;
	return venueShort(
		{ name: row.venueName, address: row.venueAddress },
		row.room,
	);
}

/** Active venues' labels for one club, for the TMOD's refusal. */
async function activeLabels(
	conn: VenueConn,
	clubId: string,
): Promise<string[]> {
	const rows = await conn
		.select({ name: venues.name, address: venues.address })
		.from(venues)
		.where(and(eq(venues.clubId, clubId), isNull(venues.archivedAt)))
		.orderBy(asc(VENUE_LABEL_SQL(venues.name, venues.address)));
	return rows.map(venueLabel);
}

/** `text` is already normalised with {@link trimVenueText} (both callers do). */
async function findActive(conn: VenueConn, clubId: string, text: string) {
	const [row] = await conn
		.select({ id: venues.id })
		.from(venues)
		.where(
			and(
				eq(venues.clubId, clubId),
				isNull(venues.archivedAt),
				sql`${VENUE_LABEL_SQL(venues.name, venues.address)} = lower(${text})`,
			),
		)
		.limit(1);
	return row ?? null;
}

/**
 * The one resolver (Q11). Blank text is no venue. Text equal (ignoring case) to
 * an active venue's label is that venue. Otherwise an officer's text creates a
 * venue named with it, and a TMOD's is a {@link VenueValidationError} naming the
 * active venues. The room is always null from text.
 */
export async function resolveVenueText(
	conn: VenueConn,
	clubId: string,
	text: string | null | undefined,
	actor: VenueActor,
): Promise<VenueRef> {
	const trimmed = trimVenueText(text ?? "");
	if (!trimmed) return EMPTY;
	const known = await findActive(conn, clubId, trimmed);
	if (known) return { venueId: known.id, room: null };
	if (actor === "tmod") {
		const labels = await activeLabels(conn, clubId);
		throw new VenueValidationError(
			labels.length > 0
				? `Pick one of the club's venues: ${labels.join(", ")}.`
				: "This club has no venues yet. Ask an officer to add one.",
		);
	}
	if (trimmed.length > MEETING_LIMITS.location) {
		throw new VenueValidationError(
			`A location must be ${MEETING_LIMITS.location} characters or fewer.`,
		);
	}
	// A concurrent writer may mint the same label first; the unique index makes
	// the second insert a no-op, and the re-read below then finds it.
	await conn
		.insert(venues)
		.values({ clubId, name: trimmed })
		.onConflictDoNothing();
	const created = await findActive(conn, clubId, trimmed);
	if (!created) throw new Error("Could not save the venue.");
	return { venueId: created.id, room: null };
}

/** The values a write puts on a row: the pair AND the old text column (until #1706). */
export type VenueWrite = {
	venueId: string | null;
	room: string | null;
	location: string | null;
};

/**
 * Turns a pair into the three columns a writer sets. The old `location` text is
 * the short label, so a revert of #1702 stays lossless.
 */
export async function venueWriteValues(
	conn: VenueConn,
	ref: VenueRef,
	opts: { lock?: boolean } = {},
): Promise<VenueWrite> {
	if (!ref.venueId) return { venueId: null, room: null, location: null };
	const q = conn
		.select({ name: venues.name, address: venues.address })
		.from(venues)
		.where(eq(venues.id, ref.venueId))
		.limit(1);
	// A write path reads the venue FOR SHARE (callers pass their transaction):
	// a concurrent rename or archive waits for this write to commit, so the text
	// written beside the pair is the venue's current one. A pure read passes
	// `lock: false` (a read-only transaction refuses a locking read).
	const [v] = await (opts.lock === false ? q : q.for("share"));
	return {
		venueId: ref.venueId,
		room: ref.room,
		location: v ? venueShort(v, ref.room) : null,
	};
}

/** Resolves typed text and returns the columns to write. */
export async function resolveVenueWrite(
	conn: VenueConn,
	clubId: string,
	text: string | null | undefined,
	actor: VenueActor,
): Promise<VenueWrite> {
	return venueWriteValues(
		conn,
		await resolveVenueText(conn, clubId, text, actor),
	);
}

/**
 * Like {@link resolveVenueWrite}, for a form that round-trips the short label
 * it was shown. When the text equals the CURRENT pair's short label, the pair is
 * kept as it is, room included: the resolver would read "Hall · 100" as a new
 * venue's name. Anything else is typed text and goes through the resolver.
 */
export async function resolveVenueWriteKeeping(
	conn: VenueConn,
	clubId: string,
	text: string | null | undefined,
	actor: VenueActor,
	current: VenueRef | null,
): Promise<VenueWrite> {
	if (current?.venueId) {
		const kept = await venueWriteValues(conn, current);
		if (kept.location !== null && trimVenueText(text ?? "") === kept.location) {
			return kept;
		}
	}
	return resolveVenueWrite(conn, clubId, text, actor);
}

/** The short rendering of a pair, for a reader that holds the ids already. */
export async function loadVenueShort(
	conn: VenueConn,
	ref: VenueRef,
): Promise<string | null> {
	return (await venueWriteValues(conn, ref, { lock: false })).location;
}

/** The names of the given venues by id (nulls ignored), for a caller that renders pairs. */
export async function loadVenueNames(
	conn: VenueConn,
	ids: readonly (string | null | undefined)[],
): Promise<Map<string, VenueNames>> {
	const wanted = [...new Set(ids.filter((i): i is string => !!i))];
	if (wanted.length === 0) return new Map();
	const rows = await conn
		.select({ id: venues.id, name: venues.name, address: venues.address })
		.from(venues)
		.where(inArray(venues.id, wanted));
	return new Map(rows.map((r) => [r.id, { name: r.name, address: r.address }]));
}

/**
 * The label a typed location WILL have once saved, without saving anything: the
 * matching active venue's label (so a case variant reads as the stored one),
 * else the trimmed text, else null. For a plan that previews what a write will
 * store; the write itself is {@link resolveVenueWrite}.
 */
export async function previewVenueLabel(
	conn: VenueConn,
	clubId: string,
	text: string | null | undefined,
): Promise<string | null> {
	const trimmed = trimVenueText(text ?? "");
	if (!trimmed) return null;
	const known = await findActive(conn, clubId, trimmed);
	if (!known) return trimmed;
	return (
		(await loadVenueShort(conn, { venueId: known.id, room: null })) ?? trimmed
	);
}

// ---------------------------------------------------------------------------
// Venue management and the pickers (#1703, part 2 of #1700).
// ---------------------------------------------------------------------------

/** A venue's address is one free-text field, capped here (the column has no cap). */
export { VENUE_ADDRESS_MAX };

/** A refusal tied to one input, so a form can show it beside that input. */
export class VenueFieldError extends VenueValidationError {
	constructor(
		readonly field: "name" | "address" | "room",
		message: string,
	) {
		super(message);
		this.name = "VenueFieldError";
	}
}

/** A venue as the pickers and the Venues section read it. */
export type ClubVenue = {
	id: string;
	name: string | null;
	address: string | null;
	/** `venueLabel`: the name, else the address. */
	label: string;
	archived: boolean;
};

/**
 * The room a form sent, as a column value: trimmed, blank is null, at most
 * `MEETING_LIMITS.location` characters, and always null with no venue (a room
 * never exists without its venue; the table CHECKs say so too).
 */
export function normalizeRoom(
	room: string | null | undefined,
	venueId: string | null,
): string | null {
	if (!venueId) return null;
	const trimmed = trimVenueText(room ?? "");
	if (!trimmed) return null;
	if (trimmed.length > MEETING_LIMITS.location) {
		throw new VenueFieldError(
			"room",
			`A room must be ${MEETING_LIMITS.location} characters or fewer.`,
		);
	}
	return trimmed;
}

/**
 * Resolves what a picker sent (`{ venueId, room }`) to the columns to write.
 * The venue must belong to THIS club, and an archived venue is accepted only
 * when it is the row's CURRENT one (a form that opened on it and saved without
 * moving it). `venueId: null` is "No venue": the room goes with it. Callers
 * run this for officers and for the self-asserted TMOD alike; the TMOD gets no
 * way to mint a venue because nothing here creates one.
 */
export async function resolveVenuePick(
	conn: VenueConn,
	clubId: string,
	pick: { venueId: string | null; room?: string | null },
	current: VenueRef | null,
): Promise<VenueWrite> {
	if (pick.venueId === null) {
		return { venueId: null, room: null, location: null };
	}
	// FOR SHARE: an archive (FOR UPDATE) cannot slip between this check and the
	// write that follows in the caller's transaction.
	const [venue] = await conn
		.select({ clubId: venues.clubId, archivedAt: venues.archivedAt })
		.from(venues)
		.where(eq(venues.id, pick.venueId))
		.limit(1)
		.for("share");
	if (!venue || venue.clubId !== clubId) {
		throw new VenueValidationError(
			"That venue is not one of this club's venues.",
		);
	}
	if (venue.archivedAt !== null && current?.venueId !== pick.venueId) {
		throw new VenueValidationError(
			"That venue is archived. Pick one of the club's active venues.",
		);
	}
	return venueWriteValues(conn, {
		venueId: pick.venueId,
		room: normalizeRoom(pick.room, pick.venueId),
	});
}

/** Every venue of a club, active first by label. Archived only when asked for. */
export async function loadClubVenues(
	conn: VenueConn,
	clubId: string,
	opts: { includeArchived?: boolean } = {},
): Promise<ClubVenue[]> {
	const rows = await conn
		.select({
			id: venues.id,
			name: venues.name,
			address: venues.address,
			archivedAt: venues.archivedAt,
		})
		.from(venues)
		.where(
			and(
				eq(venues.clubId, clubId),
				opts.includeArchived ? undefined : isNull(venues.archivedAt),
			),
		)
		.orderBy(
			sql`${venues.archivedAt} IS NOT NULL`,
			asc(VENUE_LABEL_SQL(venues.name, venues.address)),
		);
	return rows.map((r) => ({
		id: r.id,
		name: r.name,
		address: r.address,
		label: venueLabel(r),
		archived: r.archivedAt !== null,
	}));
}
