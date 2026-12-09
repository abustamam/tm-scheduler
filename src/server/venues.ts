// Venue server fns (#1703, part of #1700). `createServerFn` wrappers. The four
// WRITE fns delegate to `venue-admin-logic.ts`, which holds their gates and takes
// the caller's user id (so the Start compiler strips it from the client bundle
// and a test can call the gated function directly). The two LIST fns are reads:
// they gate in their own handler, with the READ guards (a read-only
// impersonation session may list), then call `loadClubVenues`.
//
//  - `createVenue` / `updateVenue` / `archiveVenue` / `unarchiveVenue`: officer
//    writes (admin or VPE), club-scoped by the venue's own row.
//  - `listClubVenues`: the session arm. Any active member, active venues only;
//    `includeArchived` is officer-only.
//  - `listMeetingVenues`: the meta dialog's arm. A meeting's editor (an admin or
//    the self-asserted TMOD) names `meetingId` and gets that meeting's club's
//    active venues; the club comes from the meeting, never from the client.
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { db } from "#/db";
import { MEETING_LIMITS } from "#/lib/meeting-limits";
import { markVenueField } from "#/lib/venue-limits";
import {
	requireClubAdminView,
	requireClubViewAccess,
	requireMeetingAgendaEditor,
	requireUser,
} from "./guards";
import {
	applyArchiveVenue,
	applyCreateVenue,
	applyUnarchiveVenue,
	applyUpdateVenue,
} from "./venue-admin-logic";
import {
	loadClubVenues,
	VENUE_ADDRESS_MAX,
	VenueFieldError,
} from "./venue-logic";

const uuid = z.string().uuid();

/** A server fn's error loses its fields on the wire, so a refusal tied to one
 *  input is re-thrown with the field in front of the message (read back by
 *  `parseVenueFieldError` in the Venues section). */
async function withFieldMarker<T>(run: () => Promise<T>): Promise<T> {
	try {
		return await run();
	} catch (err) {
		if (err instanceof VenueFieldError) {
			throw new Error(markVenueField(err.field, err.message));
		}
		throw err;
	}
}

const nameField = z.string().max(MEETING_LIMITS.location).nullable().optional();
const addressField = z.string().max(VENUE_ADDRESS_MAX).nullable().optional();

const createVenueSchema = z.object({
	clubId: uuid,
	name: nameField,
	address: addressField,
});

const updateVenueSchema = z.object({
	venueId: uuid,
	name: nameField,
	address: addressField,
});

const venueIdSchema = z.object({ venueId: uuid });

const listSchema = z.object({
	clubId: uuid,
	includeArchived: z.boolean().optional(),
});

const listMeetingSchema = z.object({
	meetingId: uuid,
	/** Self-asserted TMOD member id (public page). Null for an authed caller. */
	selfMemberId: uuid.nullable().optional(),
});

/** Officer (admin/VPE): add a venue. AUTHED. */
export const createVenue = createServerFn({ method: "POST" })
	.validator((input: unknown) => createVenueSchema.parse(input))
	.handler(async ({ data }) => {
		const user = await requireUser();
		return withFieldMarker(() => applyCreateVenue(user.id, data));
	});

/** Officer (admin/VPE): rename a venue or change its address. AUTHED. */
export const updateVenue = createServerFn({ method: "POST" })
	.validator((input: unknown) => updateVenueSchema.parse(input))
	.handler(async ({ data }) => {
		const user = await requireUser();
		return withFieldMarker(() => applyUpdateVenue(user.id, data));
	});

/** Officer (admin/VPE): archive a venue the club default and schedule do not use. AUTHED. */
export const archiveVenue = createServerFn({ method: "POST" })
	.validator((input: unknown) => venueIdSchema.parse(input))
	.handler(async ({ data }) => {
		const user = await requireUser();
		return withFieldMarker(() => applyArchiveVenue(user.id, data));
	});

/** Officer (admin/VPE): bring an archived venue back. AUTHED. */
export const unarchiveVenue = createServerFn({ method: "POST" })
	.validator((input: unknown) => venueIdSchema.parse(input))
	.handler(async ({ data }) => {
		const user = await requireUser();
		return withFieldMarker(() => applyUnarchiveVenue(user.id, data));
	});

/** The pickers' venues for a signed-in caller: any active member (active
 *  venues), an officer with `includeArchived`. AUTHED. */
export const listClubVenues = createServerFn({ method: "GET" })
	.validator((input: unknown) => listSchema.parse(input))
	.handler(async ({ data }) => {
		const user = await requireUser();
		if (data.includeArchived) {
			await requireClubAdminView(user.id, data.clubId);
		} else {
			await requireClubViewAccess(user.id, data.clubId);
		}
		return loadClubVenues(db, data.clubId, {
			includeArchived: data.includeArchived,
		});
	});

/** The meta dialog's venues: active venues of the meeting's own club, for the
 *  meeting's editor (an admin, or the self-asserted TMOD). AUTHED or self-assert. */
export const listMeetingVenues = createServerFn({ method: "GET" })
	.validator((input: unknown) => listMeetingSchema.parse(input))
	.handler(async ({ data }) => {
		const authz = await requireMeetingAgendaEditor({
			meetingId: data.meetingId,
			selfMemberId: data.selfMemberId,
		});
		return loadClubVenues(db, authz.clubId);
	});
