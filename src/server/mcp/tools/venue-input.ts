/**
 * The venue inputs the location tools share (#1705, part 4 of #1700).
 *
 * `create_meetings`, `edit_meeting` and `update_meeting_schedule` take a venue
 * as `venueId` (+ `room`) beside the text field they already had. This file
 * holds the checks and the plan half they all use:
 *
 *   - {@link assertTextOrPick}: text and a pick in one call is `VALIDATION`.
 *   - {@link planVenuePick}: resolves the pair the write WILL store from what
 *     was sent and what is stored now, reads the venue so the plan can show its
 *     short label and carry a snapshot of it (the planHash then covers the
 *     venue's name, address and archived state), and records an archived venue
 *     that is not the row's current one as `rejected` rather than throwing, so
 *     an archive between preview and apply reaches the caller as `PLAN_STALE`
 *     with the fresh plan.
 *
 * The WRITE is each tool's own existing writer (`resolveVenuePick` runs again
 * there, under the row's lock); nothing here writes.
 */
import { eq } from "drizzle-orm";
import { z } from "zod";
import { venues } from "#/db/schema";
import { MEETING_LIMITS } from "#/lib/meeting-limits";
import { trimVenueText, type VenueRef, venueShort } from "#/lib/venue";
import {
	normalizeRoom,
	type VenueConn,
	VenueValidationError,
} from "#/server/venue-logic";
import { McpError } from "../errors";

/** A venue id, `null` for "no venue" (which clears the room too). */
export const VENUE_ID_INPUT = z
	.string()
	.uuid()
	.nullable()
	.optional()
	.describe(
		"A venue id from list_venues. null clears the venue and its room. Do not send it with the matching free-text location.",
	);

/** A room beside the venue; null clears only the room. */
export const ROOM_INPUT = z
	.string()
	.max(MEETING_LIMITS.location)
	.nullable()
	.optional()
	.describe(
		"The room within the venue. null clears only the room. Needs a venue (sent, or already set).",
	);

/** What a caller sent for one pair. `undefined` is "not sent". */
export type VenueInput = {
	venueId?: string | null;
	room?: string | null;
};

/** A venue as the plan snapshots it, so a rename, address edit or archive changes the hash. */
export type VenueSnapshot = {
	venueId: string;
	name: string | null;
	address: string | null;
	archived: boolean;
};

/** One resolved pick, as a plan carries it. */
export type PickPlan = {
	/** The pair the write will store. */
	next: VenueRef;
	/** Whether `next` differs from the stored pair. */
	changed: boolean;
	/** `next`'s short label (`name · room`), null with no venue. */
	label: string | null;
	venue: VenueSnapshot | null;
	/** Set when the venue may not be picked (archived and not the current one). */
	rejected: string | null;
};

export const NOT_THIS_CLUBS_VENUE_MESSAGE =
	"That venue is not one of this club's venues.";
export const ARCHIVED_VENUE_MESSAGE =
	"That venue is archived. Pick one of the club's active venues (list_venues).";

/** Whether the caller sent either half of the pair. */
export function pickSent(input: VenueInput): boolean {
	return input.venueId !== undefined || input.room !== undefined;
}

/**
 * Text naming a venue and a venue pick are two ways to say the same thing, so
 * sending both is `VALIDATION`: which one wins is not a guess the tool makes.
 */
export function assertTextOrPick(
	names: { text: string; venueId: string; room: string },
	text: unknown,
	input: VenueInput,
): void {
	if (text !== undefined && pickSent(input)) {
		throw new McpError(
			"VALIDATION",
			`Send either ${names.text} (free text) or ${names.venueId} / ${names.room} (a venue from list_venues), not both.`,
		);
	}
}

/**
 * Resolves one pick against the stored pair, mirroring the writers: a bare
 * `room` edits the current venue's room, a new venue drops the old room unless
 * a room is sent, `venueId: null` clears both. A room with no resulting venue,
 * and a venue of another club, are `VALIDATION`.
 */
export async function planVenuePick(
	conn: VenueConn,
	clubId: string,
	current: VenueRef,
	input: VenueInput,
	names: { venueId: string; room: string },
	opts: {
		lock: boolean;
		/**
		 * The row's stored legacy `location` text. A row with text but no venue
		 * (the forms can no longer make one) is cleared by `venueId: null`, as the
		 * writer compares that text when there is no venue.
		 */
		currentText?: string | null;
	},
): Promise<PickPlan> {
	const venueId = input.venueId === undefined ? current.venueId : input.venueId;
	const roomSent =
		input.room !== undefined &&
		input.room !== null &&
		trimVenueText(input.room) !== "";
	if (venueId === null) {
		if (roomSent) {
			throw new McpError(
				"VALIDATION",
				`${names.room} needs a venue: send ${names.venueId} too, or set a venue first.`,
			);
		}
		return {
			next: { venueId: null, room: null },
			changed:
				current.venueId !== null ||
				current.room !== null ||
				(opts.currentText ?? null) !== null,
			label: null,
			venue: null,
			rejected: null,
		};
	}

	const q = conn
		.select({
			clubId: venues.clubId,
			name: venues.name,
			address: venues.address,
			archivedAt: venues.archivedAt,
		})
		.from(venues)
		.where(eq(venues.id, venueId))
		.limit(1);
	const [venue] = await (opts.lock ? q.for("share") : q);
	if (!venue || venue.clubId !== clubId) {
		throw new McpError("VALIDATION", NOT_THIS_CLUBS_VENUE_MESSAGE);
	}
	let room: string | null;
	try {
		room = normalizeRoom(
			input.room === undefined
				? venueId === current.venueId
					? current.room
					: null
				: input.room,
			venueId,
		);
	} catch (err) {
		if (err instanceof VenueValidationError) {
			throw new McpError("VALIDATION", err.message);
		}
		throw err;
	}
	const archived = venue.archivedAt !== null;
	return {
		next: { venueId, room },
		changed: venueId !== current.venueId || room !== current.room,
		label: venueShort({ name: venue.name, address: venue.address }, room),
		venue: { venueId, name: venue.name, address: venue.address, archived },
		rejected:
			archived && current.venueId !== venueId ? ARCHIVED_VENUE_MESSAGE : null,
	};
}

/** A rejected pick ends a PREVIEW (and an apply whose hash matched): it is the caller's input that is wrong. */
export function assertPickAllowed(pick: PickPlan | null | undefined): void {
	if (pick?.rejected) throw new McpError("VALIDATION", pick.rejected);
}
