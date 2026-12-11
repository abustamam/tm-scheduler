/**
 * `get_attendance` — one meeting's PLANNED attendance and RSVP'd guests (#1745).
 *
 * Officer audience, authorized against the club derived FROM THE MEETING
 * (`authorizeTokenForMeeting`), like every meeting-scoped tool. Read-only.
 *
 * It returns the PLAN (who said coming / not coming, who was asked), never the
 * roll: who actually came is a different record and is not read here.
 *
 * Precedence and counts are computed by `buildPlanPanel`, the function the
 * officer's attendance panel runs, so the two cannot disagree. This tool only
 * narrows its rows: the panel's row type carries phone, email and preferred
 * contact, so rows are rebuilt field by field below, and the roster is read
 * without any contact column in the first place.
 */
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "#/db";
import { members } from "#/db/schema";
import { buildPanelRoleMap, buildPlanPanel } from "#/lib/attendance-panel";
import { listPlanForMeetings } from "#/server/attendance-plan-logic";
import { loadMeetingGuestRsvps } from "#/server/guest-rsvp-logic";
import { loadMeetingSlots } from "#/server/meeting-slots-logic";
import { authorizeTokenForMeeting } from "../authz-logic";
import type { McpToolDefinition } from "../tool";

const inputSchema = { meetingId: z.string().uuid() };

export const getAttendanceTool: McpToolDefinition = {
	name: "get_attendance",
	audience: "officer",
	annotations: { readOnlyHint: true },
	config: {
		title: "Get planned attendance",
		description:
			"One meeting's PLANNED attendance, as the officer's attendance panel shows it: " +
			"every active member with `status` (coming, not_coming, reached_out, or null for no answer), " +
			"`assumed` (true when coming is inferred from a confirmed role and nobody answered), " +
			"`storedStatus` (what is actually stored, e.g. reached_out under an assumed coming), " +
			"and `role` (the role they hold on this meeting, or null). " +
			"`guests` are the guests who RSVP'd, with their visit number. " +
			"`counts` are coming, notComing, reachedOut, noAnswer and guests. " +
			"This is the plan, not who attended: the roll is not returned. " +
			"No phone numbers or emails are returned; use find_people for who to contact.",
		inputSchema,
	},
	handler: async (input, ctx) => {
		const args = z.object(inputSchema).parse(input);
		const { club } = await authorizeTokenForMeeting(ctx, args.meetingId);

		const [rosterRows, plan, slots, guestRsvps] = await Promise.all([
			// No contact column is selected: the roster never carries one here.
			db
				.select({ id: members.id, name: members.name })
				.from(members)
				.where(
					and(eq(members.clubId, club.clubId), eq(members.status, "active")),
				),
			listPlanForMeetings(db, [args.meetingId]),
			loadMeetingSlots(args.meetingId),
			loadMeetingGuestRsvps(args.meetingId, club.clubId, club.timezone),
		]);

		const panel = buildPlanPanel({
			roster: rosterRows.map((m) => ({ ...m, phone: null, email: null })),
			plan: plan.map(({ memberId, status }) => ({ memberId, status })),
			roleByMemberId: buildPanelRoleMap(slots),
			guestCount: guestRsvps.length,
		});

		return {
			meetingId: args.meetingId,
			clubId: club.clubId,
			counts: { ...panel.counts, guests: guestRsvps.length },
			members: panel.rows.map((r) => ({
				memberId: r.id,
				name: r.name,
				status: r.status,
				assumed: r.assumed,
				// Only when it differs from `status`, so an agent reads the rung the
				// officer set under an assumed coming without a second field for the
				// common case.
				storedStatus: r.storedStatus !== r.status ? r.storedStatus : null,
				role: r.role ? r.role.roleName : null,
			})),
			guests: guestRsvps.map((g) => ({
				guestId: g.guestId,
				name: g.name,
				visitNumber: g.visitNumber,
			})),
		};
	},
};
