// Venue server fns (#1703, part of #1700). Thin `createServerFn` wrappers ONLY:
// the gates and the db logic live in `venue-admin-logic.ts`, which takes the
// caller's user id (so the Start compiler strips it from the client bundle and
// a test can call the gated function directly).
//
//  - `createVenue` / `updateVenue` / `archiveVenue` / `unarchiveVenue`: officer
//    writes (admin or VPE), club-scoped by the venue's own row.
//  - `listClubVenues`: the pickers' data source. Any active member, active
//    venues only; `includeArchived` is officer-only; a meeting's editor (an
//    admin or the self-asserted TMOD) names `meetingId` and gets that meeting's
//    club's active venues.
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { MEETING_LIMITS } from "#/lib/meeting-limits";
import { getSessionUser, requireUser } from "./guards";
import {
	applyArchiveVenue,
	applyCreateVenue,
	applyUnarchiveVenue,
	applyUpdateVenue,
	listClubVenuesFor,
} from "./venue-admin-logic";
import { VENUE_ADDRESS_MAX } from "./venue-logic";

const uuid = z.string().uuid();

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
	/** The meeting being edited, for the meta dialog's TMOD arm. */
	meetingId: uuid.nullable().optional(),
	/** Self-asserted TMOD member id (public page). Null for an authed caller. */
	selfMemberId: uuid.nullable().optional(),
});

/** Officer (admin/VPE): add a venue. AUTHED. */
export const createVenue = createServerFn({ method: "POST" })
	.validator((input: unknown) => createVenueSchema.parse(input))
	.handler(async ({ data }) => {
		const user = await requireUser();
		return applyCreateVenue(user.id, data);
	});

/** Officer (admin/VPE): rename a venue or change its address. AUTHED. */
export const updateVenue = createServerFn({ method: "POST" })
	.validator((input: unknown) => updateVenueSchema.parse(input))
	.handler(async ({ data }) => {
		const user = await requireUser();
		return applyUpdateVenue(user.id, data);
	});

/** Officer (admin/VPE): archive a venue the club default and schedule do not use. AUTHED. */
export const archiveVenue = createServerFn({ method: "POST" })
	.validator((input: unknown) => venueIdSchema.parse(input))
	.handler(async ({ data }) => {
		const user = await requireUser();
		return applyArchiveVenue(user.id, data);
	});

/** Officer (admin/VPE): bring an archived venue back. AUTHED. */
export const unarchiveVenue = createServerFn({ method: "POST" })
	.validator((input: unknown) => venueIdSchema.parse(input))
	.handler(async ({ data }) => {
		const user = await requireUser();
		return applyUnarchiveVenue(user.id, data);
	});

/** The pickers' venues. Any active member (active venues), an officer (with
 *  `includeArchived`), or a meeting's editor via `meetingId`. AUTHED or
 *  self-assert (the meeting arm only). */
export const listClubVenues = createServerFn({ method: "GET" })
	.validator((input: unknown) => listSchema.parse(input))
	.handler(async ({ data }) => {
		const user = await getSessionUser();
		return listClubVenuesFor({ userId: user?.id ?? null, ...data });
	});
