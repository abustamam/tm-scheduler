// Venue management and the pickers' data source (#1703, part 2 of #1700). Every
// function here is gated: it takes the caller's `userId` and asks the guards,
// so the check is in the logic a test can call, not only in the server fn.
// Kept apart from `venue-logic.ts` because that file is imported by ~15 payload
// builders and must not pull `guards` (and the auth stack behind it) with it.
import { and, eq, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { db } from "#/db";
import {
	clubMeetingRecurrence,
	clubs,
	meetings,
	VENUE_LABEL_SQL,
	venues,
} from "#/db/schema";
import { MEETING_LIMITS } from "#/lib/meeting-limits";
import { NO_PERMISSION_MESSAGE } from "#/lib/permission-message";
import {
	trimVenueText,
	type VenueNames,
	venueLabel,
	venueShort,
} from "#/lib/venue";
import { requireClubRole, requireMembership } from "./guards";
import { resolveMeetingAgendaAuthz } from "./meeting-authz-logic";
import { isUniqueViolation } from "./pg-errors";
import {
	type ClubVenue,
	loadClubVenues,
	VENUE_ADDRESS_MAX,
	type VenueConn,
	VenueFieldError,
	VenueValidationError,
} from "./venue-logic";

export type VenueFieldsInput = {
	name?: string | null;
	address?: string | null;
};

/** Trims both fields, caps them, and requires at least one. */
function cleanVenueFields(input: VenueFieldsInput): {
	name: string | null;
	address: string | null;
} {
	const name = trimVenueText(input.name ?? "") || null;
	const address = trimVenueText(input.address ?? "") || null;
	if (name && name.length > MEETING_LIMITS.location) {
		throw new VenueFieldError(
			"name",
			`A venue name must be ${MEETING_LIMITS.location} characters or fewer.`,
		);
	}
	if (address && address.length > VENUE_ADDRESS_MAX) {
		throw new VenueFieldError(
			"address",
			`An address must be ${VENUE_ADDRESS_MAX} characters or fewer.`,
		);
	}
	if (!name && !address) {
		throw new VenueFieldError("name", "Give the venue a name or an address.");
	}
	return { name, address };
}

const clashMessage = (label: string) =>
	`The club already has an active venue called "${label}".`;

/** The field a label clash is shown on: the name when there is one. */
const clashField = (f: { name: string | null }) =>
	f.name ? ("name" as const) : ("address" as const);

/** Another ACTIVE venue of the club with this label, ignoring case. */
async function findClash(
	conn: VenueConn,
	clubId: string,
	label: string,
	exceptId?: string,
) {
	const [row] = await conn
		.select({ id: venues.id })
		.from(venues)
		.where(
			and(
				eq(venues.clubId, clubId),
				isNull(venues.archivedAt),
				sql`${VENUE_LABEL_SQL(venues.name, venues.address)} = lower(${label})`,
				exceptId ? ne(venues.id, exceptId) : undefined,
			),
		)
		.limit(1);
	return row ?? null;
}

/** Runs a venue write; the unique index is the backstop for a concurrent clash. */
async function withClashBackstop<T>(
	f: { name: string | null; address: string | null },
	run: () => Promise<T>,
): Promise<T> {
	try {
		return await run();
	} catch (err) {
		if (isUniqueViolation(err)) {
			throw new VenueFieldError(clashField(f), clashMessage(venueLabel(f)));
		}
		throw err;
	}
}

/** Officer-gated (admin or VPE): a venue, from its name and/or address. */
export async function applyCreateVenue(
	userId: string,
	input: { clubId: string } & VenueFieldsInput,
): Promise<{ id: string }> {
	await requireClubRole(userId, input.clubId, ["admin"]);
	const f = cleanVenueFields(input);
	const label = venueLabel(f);
	return withClashBackstop(f, () =>
		db.transaction(async (tx) => {
			if (await findClash(tx, input.clubId, label)) {
				throw new VenueFieldError(clashField(f), clashMessage(label));
			}
			const [row] = await tx
				.insert(venues)
				.values({ clubId: input.clubId, ...f })
				.returning({ id: venues.id });
			return { id: row.id };
		}),
	);
}

/**
 * Rewrites the legacy text column (until #1706 drops it) on every club default,
 * schedule and meeting row that points at the venue, each with its OWN room, so
 * a revert of #1702 still shows the venue's current label. Only rows that point
 * at it are touched.
 */
async function rewriteLegacyText(
	tx: VenueConn,
	venueId: string,
	names: VenueNames,
) {
	const clubRooms = await tx
		.selectDistinct({ room: clubs.defaultRoom })
		.from(clubs)
		.where(eq(clubs.defaultVenueId, venueId));
	for (const { room } of clubRooms) {
		await tx
			.update(clubs)
			.set({ defaultLocation: venueShort(names, room) })
			.where(
				and(
					eq(clubs.defaultVenueId, venueId),
					room === null
						? isNull(clubs.defaultRoom)
						: eq(clubs.defaultRoom, room),
				),
			);
	}
	const ruleRooms = await tx
		.selectDistinct({ room: clubMeetingRecurrence.room })
		.from(clubMeetingRecurrence)
		.where(eq(clubMeetingRecurrence.venueId, venueId));
	for (const { room } of ruleRooms) {
		await tx
			.update(clubMeetingRecurrence)
			.set({ location: venueShort(names, room) })
			.where(
				and(
					eq(clubMeetingRecurrence.venueId, venueId),
					room === null
						? isNull(clubMeetingRecurrence.room)
						: eq(clubMeetingRecurrence.room, room),
				),
			);
	}
	const meetingRooms = await tx
		.selectDistinct({ room: meetings.room })
		.from(meetings)
		.where(eq(meetings.venueId, venueId));
	for (const { room } of meetingRooms) {
		await tx
			.update(meetings)
			.set({ location: venueShort(names, room) })
			.where(
				and(
					eq(meetings.venueId, venueId),
					room === null ? isNull(meetings.room) : eq(meetings.room, room),
				),
			);
	}
}

/** The club a venue belongs to, or a refusal that does not say whether it exists. */
async function venueClub(venueId: string): Promise<string> {
	const [row] = await db
		.select({ clubId: venues.clubId })
		.from(venues)
		.where(eq(venues.id, venueId))
		.limit(1);
	if (!row) throw new Error(NO_PERMISSION_MESSAGE);
	return row.clubId;
}

/**
 * Officer-gated, club-scoped BY THE VENUE'S OWN ROW (the club id is read off it,
 * never taken from the caller). Changing the name or address rewrites the legacy
 * text on every row that points at the venue, in the same transaction. Meetings
 * read the venue live, so a new address shows on past meetings too.
 */
export async function applyUpdateVenue(
	userId: string,
	input: { venueId: string } & VenueFieldsInput,
): Promise<{ ok: true }> {
	const clubId = await venueClub(input.venueId);
	await requireClubRole(userId, clubId, ["admin"]);
	const f = cleanVenueFields(input);
	const label = venueLabel(f);
	await withClashBackstop(f, () =>
		db.transaction(async (tx) => {
			const [current] = await tx
				.select({ archivedAt: venues.archivedAt })
				.from(venues)
				.where(eq(venues.id, input.venueId))
				.for("update");
			if (!current) throw new Error(NO_PERMISSION_MESSAGE);
			if (current.archivedAt !== null) {
				throw new VenueValidationError(
					"Unarchive this venue before editing it.",
				);
			}
			if (await findClash(tx, clubId, label, input.venueId)) {
				throw new VenueFieldError(clashField(f), clashMessage(label));
			}
			await tx
				.update(venues)
				.set({ ...f, updatedAt: new Date() })
				.where(eq(venues.id, input.venueId));
			await rewriteLegacyText(tx, input.venueId, f);
		}),
	);
	return { ok: true };
}

/**
 * Officer-gated. Refused while the club default or the schedule points at the
 * venue, and the refusal names which. Meetings may point at an archived venue.
 */
export async function applyArchiveVenue(
	userId: string,
	input: { venueId: string },
): Promise<{ ok: true }> {
	const clubId = await venueClub(input.venueId);
	await requireClubRole(userId, clubId, ["admin"]);
	await db.transaction(async (tx) => {
		// The pointing rows hold a key-share lock on the venue, so this lock waits
		// for a writer that is in the middle of pointing at it.
		const [venue] = await tx
			.select({ archivedAt: venues.archivedAt })
			.from(venues)
			.where(eq(venues.id, input.venueId))
			.for("update");
		if (!venue) throw new Error(NO_PERMISSION_MESSAGE);
		if (venue.archivedAt !== null) return;
		const [asDefault] = await tx
			.select({ id: clubs.id })
			.from(clubs)
			.where(and(eq(clubs.id, clubId), eq(clubs.defaultVenueId, input.venueId)))
			.limit(1);
		if (asDefault) {
			throw new VenueValidationError(
				"This is the club's default meeting location. Change the club default first, then archive it.",
			);
		}
		const [asSchedule] = await tx
			.select({ id: clubMeetingRecurrence.id })
			.from(clubMeetingRecurrence)
			.where(
				and(
					eq(clubMeetingRecurrence.clubId, clubId),
					eq(clubMeetingRecurrence.venueId, input.venueId),
				),
			)
			.limit(1);
		if (asSchedule) {
			throw new VenueValidationError(
				"This is the recurring schedule's location. Change the schedule's location first, then archive it.",
			);
		}
		await tx
			.update(venues)
			.set({ archivedAt: new Date(), updatedAt: new Date() })
			.where(eq(venues.id, input.venueId));
	});
	return { ok: true };
}

/** Officer-gated. Refused when an active venue now has the same label. */
export async function applyUnarchiveVenue(
	userId: string,
	input: { venueId: string },
): Promise<{ ok: true }> {
	const clubId = await venueClub(input.venueId);
	await requireClubRole(userId, clubId, ["admin"]);
	const [venue] = await db
		.select({ name: venues.name, address: venues.address })
		.from(venues)
		.where(eq(venues.id, input.venueId))
		.limit(1);
	if (!venue) throw new Error(NO_PERMISSION_MESSAGE);
	await withClashBackstop(venue, () =>
		db.transaction(async (tx) => {
			if (await findClash(tx, clubId, venueLabel(venue), input.venueId)) {
				throw new VenueFieldError(
					clashField(venue),
					`${clashMessage(venueLabel(venue))} Rename or archive that one first.`,
				);
			}
			await tx
				.update(venues)
				.set({ archivedAt: null, updatedAt: new Date() })
				.where(and(eq(venues.id, input.venueId), isNotNull(venues.archivedAt)));
		}),
	);
	return { ok: true };
}

/**
 * The pickers' data source. `userId` is null for the signed-out self-asserted
 * TMOD. Three readers:
 *  - an officer, with or without `includeArchived`;
 *  - any active member, active venues only (addresses are already public on
 *    meetings);
 *  - the meeting's own editor (an admin, or the self-asserted TMOD), named by
 *    `meetingId`: active venues of THAT meeting's club only, decided by the same
 *    seam the meta patch uses. `includeArchived` is never granted on this path.
 */
export async function listClubVenuesFor(input: {
	userId: string | null;
	clubId: string;
	includeArchived?: boolean;
	meetingId?: string | null;
	selfMemberId?: string | null;
}): Promise<ClubVenue[]> {
	if (input.meetingId) {
		if (input.includeArchived) throw new Error(NO_PERMISSION_MESSAGE);
		const authz = await resolveMeetingAgendaAuthz({
			meetingId: input.meetingId,
			sessionUserId: input.userId,
			selfMemberId: input.selfMemberId ?? null,
		});
		if (!authz.allowed || authz.clubId !== input.clubId) {
			throw new Error(NO_PERMISSION_MESSAGE);
		}
		return loadClubVenues(db, authz.clubId);
	}
	if (!input.userId) throw new Error(NO_PERMISSION_MESSAGE);
	if (input.includeArchived) {
		await requireClubRole(input.userId, input.clubId, ["admin"]);
	} else {
		await requireMembership(input.userId, input.clubId);
	}
	return loadClubVenues(db, input.clubId, {
		includeArchived: input.includeArchived,
	});
}
