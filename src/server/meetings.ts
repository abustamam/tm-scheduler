import { createServerFn } from "@tanstack/react-start";
import { and, asc, eq, gte, inArray, ne, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import { db } from "#/db";
import {
	clubs,
	meetings,
	pathwaysProjects,
	roleDefinitions,
	roleSlots,
	speeches,
	venues,
} from "#/db/schema";
import { resolveEvaluatorLinks } from "#/lib/agenda";
import { isDigitalVotingOn } from "#/lib/digital-voting";
import {
	JOIN_URL_FIELD,
	MEETING_FIELDS,
	MEETING_LIMITS,
	MEETING_UPDATE_FIELDS,
} from "#/lib/meeting-limits";
import { pairedRoleIds } from "#/lib/meeting-roles";
import { officerPositionLabel } from "#/lib/officers";
import { PROMO_LIMITS } from "#/lib/promo-template";
import { nonMemberMeetingRow } from "#/lib/public-meeting-payload";
import { venueParts } from "#/lib/venue";
import { WOD_FIELDS, WOD_UPDATE_FIELDS } from "#/lib/wod-limits";
import {
	listNotComingWithNames,
	listPlanForMeetings,
	listUnavailableWithNames,
} from "./attendance-plan-logic";
import {
	isReadableClubForMeeting,
	isReadableClubForMember,
} from "./club-readable-logic";
import { loadMeetingCoverRequests } from "./cover-logic";
import { firstTimeRoleHoldersFor } from "./first-time-toastmaster-logic";
import {
	canManageClub,
	getActiveMembership,
	getSessionUser,
	requireClubAdminView,
	requireClubRole,
	requireClubViewAccess,
	requireMeetingAgendaEditor,
	requireTableTopicsNotesEditor,
	requireUser,
	requireWordOfTheDayEditor,
} from "./guards";
import {
	countMeetingGuestRsvps,
	loadMeetingGuestRsvps,
} from "./guest-rsvp-logic";
import { listClubGuests } from "./guests-logic";
import {
	type Contact,
	contactKey,
	loadHolderContacts,
	loadRosterWithContact,
} from "./meeting-contacts-logic";
import { resolveMeetingNumber } from "./meeting-number-logic";
import {
	applyRangeCancel,
	clubLocalToday,
	planRangeCancel,
	rangePlanHash,
} from "./meeting-range-cancel-logic";
import { resolvePublicMeetingKey } from "./meeting-resolve-logic";
import { loadMeetingSlots } from "./meeting-slots-logic";
import {
	loadMeetingShapeDefs,
	loadTemplateContent,
	loadTemplateKey,
} from "./meeting-templates-logic";
import {
	keyOfFrom,
	resolveMeetingUrlKey,
	urlKeysForClubMeetings,
} from "./meeting-url-key-logic";
import {
	applyCancelMeeting,
	applyCompleteMeeting,
	applyCreateMeeting,
	applyMeetingDigitalVoting,
	applyMeetingMetaPatch,
	applyReopenMeeting,
	applyRestoreMeeting,
	applyTableTopicsNotesUpdate,
	applyWordOfTheDayUpdate,
	loadCancelledMeetings,
	loadPublicNextMeetingKey,
	loadPublicUpcomingMeetings,
	loadTmodPanelData,
} from "./meetings-logic";
import { loadMyCommitments } from "./my-activity-logic";
import { loadNextMeetingSummary } from "./next-meeting-summary-logic";
import { currentOfficersForClub } from "./officer-terms-logic";
import { loadPastMeetings } from "./past-meetings-logic";
import { listRoleDefinitions } from "./role-definitions-logic";
import { indexRoleRecency, loadRoleRecency } from "./role-recency-logic";
import { joinedLocation, VENUE_JOIN_COLUMNS } from "./venue-logic";

const uuid = z.string().uuid();

// Re-exported so the schedule route can type its loader without importing a
// `*-logic.ts` module (server-modules guard: a server-fn module may export
// `createServerFn`s and TYPES, and client code imports only from here).
export type { CancelledMeetingRow } from "./meetings-logic";

/** Upcoming, non-cancelled meetings for a club, each with an open-slot count.
 *  PUBLIC — no session required, but NOT ungated: an archived club yields `[]`.
 *  The query and its archive gate live in `loadPublicUpcomingMeetings` because a
 *  `createServerFn` body is unreachable from a test (#544). */
export const listUpcomingMeetings = createServerFn({ method: "GET" })
	.validator((clubId: unknown) => uuid.parse(clubId))
	.handler(async ({ data: clubId }) => loadPublicUpcomingMeetings(clubId));

/** The club's slug and the URL key of the meeting it holds next, or a null key
 *  when nothing is scheduled today or later. PUBLIC — no session required, but
 *  NOT ungated: an archived or unknown club yields `null`. Backs both
 *  `/club/:clubId/next` and `/next`, so the two can never name different
 *  meetings. "Next" is the phase rule, so today's meeting stays next until its
 *  club-local day ends. The query and its archive gate live in
 *  `loadPublicNextMeetingKey` (#544). */
export const getPublicNextMeetingKey = createServerFn({ method: "GET" })
	.validator((clubId: unknown) => uuid.parse(clubId))
	.handler(async ({ data: clubId }) =>
		loadPublicNextMeetingKey(clubId, new Date()),
	);

const tmodPlanInput = z.object({
	meetingId: uuid,
	/** The caller's self-asserted member id, verified against the meeting's TMOD
	 *  slot inside `loadTmodPanelData`. Never trusted here. */
	memberId: uuid,
});

/**
 * The plan ladder AND the contact-bearing roster for this meeting's Toastmaster
 * (#576). Separate from `getMeetingDetail` on purpose — see `loadTmodPanelData`
 * for why neither may ride the public payload behind a client flag, and for the
 * privacy widening the roster half represents.
 *
 * The route calls this ONLY when the viewer is the TMOD and not already an
 * officer (an officer gets both on the payload). Returns empty arrays for
 * anyone else, so calling it speculatively leaks nothing.
 */
export const getTmodPanelData = createServerFn({ method: "GET" })
	.validator((i: unknown) => tmodPlanInput.parse(i))
	.handler(async ({ data }) => {
		// The session is read HERE and passed down, so `loadTmodPanelData` stays
		// callable from vitest with no request context. It gates the contact half
		// only; the ladder rides the self-asserted `memberId`.
		const user = await getSessionUser();
		return loadTmodPanelData({ ...data, sessionUserId: user?.id ?? null });
	});

const pastMeetingsInput = z.object({
	clubId: uuid,
	/** ISO instant; rows STRICTLY before it. Defaults to now. */
	before: z.string().min(1).optional(),
	/** ISO instant; rows at or after it, oldest first (#1158). Still `< now`
	 *  unless `before` says otherwise. */
	after: z.string().min(1).optional(),
	limit: z.number().int().positive().max(100).optional(),
	offset: z.number().int().min(0).optional(),
});

/**
 * Past, non-cancelled meetings for a club, newest first — the archive behind
 * `/meetings` (#375) and the nav strip's backward paging.
 *
 * PUBLIC — no session required, exactly like `listUpcomingMeetings`, which it
 * mirrors. It carries the same non-PII columns (date, theme, location, status,
 * slot counts) and every page it links to is already public (#317/#327), so it
 * exposes nothing new; making it authed would leave the nav strip forward-only
 * for the anonymous visitor the strip fix is for.
 *
 * NOTE: the issue asked for a "minutes sent" flag per row. No such record
 * exists — `meetings` has no sent timestamp, and since #903 the officer sends
 * the minutes from their own mail app, so the app cannot know. The row reports
 * `hasMinutes` (minutes actually recorded) instead.
 */
export const listPastMeetings = createServerFn({ method: "GET" })
	.validator((input: unknown) => pastMeetingsInput.parse(input))
	.handler(async ({ data }) =>
		loadPastMeetings({
			clubId: data.clubId,
			before: data.before ? new Date(data.before) : undefined,
			after: data.after ? new Date(data.after) : undefined,
			limit: data.limit,
			offset: data.offset,
		}),
	);

/**
 * Load a meeting plus its ordered slots, assignees, speaker details, and
 * evaluator→speaker links. Shared by `getMeeting` (public) and `getNextMeeting` (authed).
 *
 * `currentUserId` is optional: when null/undefined, canManage is false.
 * When set, the user's membership is checked for admin status.
 */
async function loadMeetingDetail(
	meetingId: string,
	currentUserId?: string | null,
) {
	// The WHOLE row, no column projection — and that is deliberate, because this
	// one builder serves the agenda editor, the canonical meeting page and the
	// in-room artifacts alike, and narrowing it here would take the video-call
	// link off the page it exists for (`club.$clubId.meeting.$meetingId.tsx`
	// renders it for members, who are its entire audience).
	//
	// The consequence, and #754's bug: every column lands on the payload of
	// every consumer, and a route loader that returns `{ ...data }` DEHYDRATES
	// it into the served document whether or not a component draws it. So a
	// consumer that must not carry a column narrows it ITSELF, at its loader —
	// `#/lib/in-room-meeting-payload` for the three print/present/word routes,
	// and `vote.tsx`'s own four-field projection. Adding a column here adds it
	// to every payload; it reaches an in-room artifact only if someone puts it
	// in `IN_ROOM_MEETING_FIELDS` on purpose.
	const found = await db.query.meetings.findFirst({
		where: eq(meetings.id, meetingId),
	});
	if (!found) {
		throw new Error("Meeting not found.");
	}
	// `location` is the short venue label (#1702), read through the venue the
	// meeting points at under the same field name, so every consumer and
	// allowlist is unchanged. `address` and `venueName` (#1704) ride beside it.
	const [venueRow] = found.venueId
		? await db
				.select({ venueName: venues.name, venueAddress: venues.address })
				.from(venues)
				.where(eq(venues.id, found.venueId))
		: [];
	const venue = venueRow
		? { name: venueRow.venueName, address: venueRow.venueAddress }
		: null;
	const meeting = {
		...found,
		location: venueRow
			? joinedLocation({ ...venueRow, room: found.room })
			: null,
		...venueParts(venue, found.room),
	};

	// canManage: only resolve when a session user is present; else false. A real
	// admin OR a superadmin with an active read_write impersonation session (#246)
	// manages the meeting; read_only impersonation does not surface write controls.
	let canManage = false;
	if (currentUserId) {
		canManage = await canManageClub(currentUserId, meeting.clubId);
	}

	// ONE loader, shared with the agenda editor (`meeting-slots-logic.ts`). The
	// editor computes its running clock from these same slots, so a second
	// query scoped to what it reads is how the two surfaces would come to
	// disagree about when the meeting ends.
	const slots = await loadMeetingSlots(meetingId);

	const club = await db.query.clubs.findFirst({
		where: eq(clubs.id, meeting.clubId),
		columns: {
			timezone: true,
			name: true,
			slug: true,
			clubNumber: true,
			district: true,
			mission: true,
			meetingSchedule: true,
			// The club's run-of-show variant (#367) — both renderers of this
			// payload (printed run sheet and projected deck) need it.
			geIntroducesFunctionaries: true,
			// The club's Table Topics window (#443), for the same reason and the
			// same two renderers: the Timer's marks on the printed row and the
			// "Speaker time:" line on the deck are derived from these two numbers,
			// so a club that states its own rule stops being contradicted by ours.
			tableTopicsMinSeconds: true,
			tableTopicsMaxSeconds: true,
			// Digital voting (#770): every renderer of this payload decides from
			// it whether a ballot QR, a vote panel or a ballot exists at all.
			digitalVotingEnabled: true,
		},
	});

	// Canonical date URL key for THIS meeting: club-local date, suffixed with
	// -HHmm only when the club has 2+ meetings that local day (date-urls feature).
	const tz = club?.timezone ?? "UTC";
	const urlKey = await resolveMeetingUrlKey(
		meeting.clubId,
		meeting.scheduledAt,
		tz,
	);

	// Officers for the printable agenda's officer grid (#100). The full agenda
	// line-up (President → Sergeant at Arms; Immediate Past President is left off
	// the agenda), in canonical order — a vacant office comes back as name: null
	// and prints as "Open" so every seat is visible. A member holding two offices
	// shows once per office. The grid shows human labels.
	const officerRows = await currentOfficersForClub(meeting.clubId);
	const officers = officerRows.map((o) => ({
		office: officerPositionLabel(o.position),
		name: o.name ?? "Open",
	}));

	// Members who cannot take a role at this meeting, with names, so the VPE can
	// see who NOT to chase when filling open roles. Two readings (#1257):
	//  - an ACTIVE member of this club (an admin, or a read_write impersonator,
	//    implies it) gets the roll-wins rule: Absent is unavailable, Present is
	//    available even after Not coming. A membership that is not active counts
	//    as no membership here.
	//  - everyone else, signed out included, gets the PLAN-only `not_coming` list.
	// The roll-aware list is for active members only: the roll is members-only,
	// while `answeredRungs` below is public and carries the plan.
	let viewerIsMember = canManage;
	// The viewer's member row in this club when they are NOT an officer (null
	// for an officer), for the Toastmaster's first-time list below (#1686).
	let nonOfficerMemberId: string | null = null;
	if (!viewerIsMember && currentUserId) {
		const membership = await getActiveMembership(currentUserId, meeting.clubId);
		viewerIsMember = membership !== null;
		nonOfficerMemberId = membership?.id ?? null;
	}
	const unavailableMembers = viewerIsMember
		? await listUnavailableWithNames(db, meetingId)
		: await listNotComingWithNames(db, meetingId);

	// Speakers' written introductions (#1480): MEMBER-WRITTEN text, so members
	// only, like the roll above. A non-member gets `null` (not `{}`), so the
	// payload does not even reveal whether any introduction exists. One query,
	// non-blank only. `loadMeetingSlots` is deliberately not widened: it has
	// other callers that are not members-only.
	const speechIntroductions: Record<string, string> | null = viewerIsMember
		? Object.fromEntries(
				(
					await db
						.select({
							slotId: roleSlots.id,
							introduction: speeches.introduction,
						})
						.from(roleSlots)
						.innerJoin(speeches, eq(speeches.id, roleSlots.speechId))
						.where(
							and(
								eq(roleSlots.meetingId, meetingId),
								sql`btrim(coalesce(${speeches.introduction}, '')) <> ''`,
							),
						)
				).map((r) => [r.slotId, r.introduction as string]),
			)
		: null;

	// ACTIVE members' rows only (#1342): `answeredRungs` is public, and a plan
	// row of a member who left must not tell a signed-out reader who they were.
	const allRungs = (
		await listPlanForMeetings(db, [meetingId], {
			activeOnly: true,
		})
	).map(({ memberId, status }) => ({ memberId, status }));
	// The whole ladder for the officer's panel. Admin-only: `reached_out` is the
	// officer's private record of having asked, and it now shares one array with
	// the member's own answer.
	const plan = canManage ? allRungs : [];
	// The members' OWN answers, public. The personal strip must show a member the
	// answer they gave, and the server cannot resolve "my" — the viewer is known
	// only on the client (route:288), which is why the route derives its own
	// per-member ids by filtering this array locally, rather than the server
	// resolving a "my status" field. `reached_out` is filtered out HERE, once,
	// rather than at each consumer.
	const answeredRungs = allRungs.filter(
		(r): r is { memberId: string; status: "coming" | "not_coming" } =>
			r.status !== "reached_out",
	);

	// Roster for the VPE assign/recruit picker — active members with contact for
	// tap-to-nudge (#37). Management-only: contact is never fetched for a public
	// caller (loadRosterWithContact isn't called when !canManage).
	const roster = canManage ? await loadRosterWithContact(meeting.clubId) : [];

	// The meeting's template content (#agenda-templates). One extra round trip
	// only when `template_id` is set (its three reads run in parallel — see
	// `loadTemplateContent`), so a standard meeting pays nothing.
	//
	// THROW rather than fall through. `resolveAgendaRows` reads `template: null`
	// as "standard meeting", so a templated meeting whose content failed to load
	// would silently render the STANDARD beats against CONTEST slots — and since
	// no contest slot matches `toastmaster_of_the_day` or `speaker`, nearly every
	// beat gates out and the officer gets a near-empty agenda with no error at
	// all. A loud failure beats a blank sheet on contest night.
	let template = null;
	// The current template's `key` (not its id — see `loadTemplateKey`), for
	// the "Current" badge in the change-meeting-type dialog. A private copy's
	// id is fresh every conversion and matches no picker choice; its `key` is
	// what's stable.
	let templateKey: string | null = null;
	if (meeting.templateId) {
		[template, templateKey] = await Promise.all([
			loadTemplateContent(meeting.templateId),
			loadTemplateKey(meeting.templateId),
		]);
		if (!template) {
			throw new Error(
				`Meeting ${meeting.id} references template ${meeting.templateId}, which does not exist.`,
			);
		}
	}

	// Club role bank for the "+ Add role" picker — management-only, like the
	// roster. Ordered like the roles page. Disabled roles (#368) are excluded via
	// `listRoleDefinitions`'s `onlyEnabled` — this picker OFFERS a role to be
	// filled, which is exactly what a "skeleton crew" club turned a role off to
	// stop; the roles admin page is where a disabled role stays visible. Routed
	// through the same helper `getPublicClubRoles` uses so "only enabled" is one
	// tested rule, not a second SQL filter that could drift from it.
	//
	// The WHOLE bank since #801, standing and non-standing alike, where this
	// used to be scoped to the meeting's own shape. That scoping was forced by
	// the old model — role identity was per (club, template), so a contest's
	// Contestant was only visible under the contest's id — and it cost the
	// mirror case exactly: on a templated meeting the picker could not reach the
	// club's own Timer, which is the reported bug. One bank now, so a contest
	// offers the club's standard roles alongside its own.
	//
	// WHICH roles are the paired Speaker/Evaluator pair is answered HERE, against
	// the meeting's declared SHAPE, and shipped beside the bank (#801).
	//
	// `club.$clubId.meeting.$meetingId.tsx` used to answer it itself, by running
	// `pairedRoleIds` over `clubRoles`. That worked only while `clubRoles` WAS
	// the meeting's shape. It is the club's whole bank now, so the heuristic —
	// lowest-`sortOrder` `isSpeakerRole` role, evaluator-category role with the
	// most places — answers for the CLUB: on a contest it names the standard
	// Speaker rather than Contestant. Two things then go wrong, and only the
	// first is about the picker. `addableRoles` offers Contestant, which
	// `applyAddRoleSlot` refuses; and `<MeetingAgenda pairedRoleIds>` marks the
	// wrong slots, so the evaluator rows that drive "who evaluates whom" lose
	// their affordance and unrelated rows gain it. Filtering the bank here
	// instead would fix the first and leave the second, because the client would
	// still be computing its own answer from a set the real pair had just been
	// removed from.
	//
	// So the server sends the ANSWER, not a set to re-derive it from — the same
	// set `applyAddRoleSlot` and `applyRemoveRoleSlot` check against, so the
	// picker, the agenda's affordances and the refusal cannot disagree. An ARRAY
	// because a `Set` does not survive the server-fn boundary.
	//
	// Gated on `canManage` exactly like `clubRoles`, so a non-manager's payload
	// carries neither and the consumer's own `effectiveCanManage` gate sees the
	// empty set it saw before.
	const [clubRoles, pairedRoleDefinitionIds] = canManage
		? await (async () => {
				const [bank, shape] = await Promise.all([
					listRoleDefinitions(meeting.clubId, { onlyEnabled: true }),
					loadMeetingShapeDefs(db, meeting.clubId, meeting.templateId),
				]);
				return [
					bank.map((r) => ({
						id: r.id,
						name: r.name,
						category: r.category,
						defaultCount: r.defaultCount,
						sortOrder: r.sortOrder,
						isSpeakerRole: r.isSpeakerRole,
					})),
					[...pairedRoleIds(shape)],
				] as const;
			})()
		: ([[], []] as const);

	// Club guests for the admin assign picker (#151) — pick-an-existing-guest.
	// Management-only, like the roster; guests never appear on the public view.
	//
	// Through `listClubGuests`, NOT an inline query (#637). This was its own
	// `select ... where club_id = ?` with no stage filter, so the picker offered
	// every guest in the club — including `joined` ones. Assigning one of those
	// puts `assigned_guest_id` on a slot for somebody who is a MEMBER, splitting
	// a human whose two records were just joined up (#635), and nothing refuses
	// it because assigning a guest to a slot is an ordinary operation.
	//
	// The seam had the correct filter and a comment saying exactly why converted
	// guests must be excluded. It survived because `loadMeetingDetail` is a
	// module-private function in a `createServerFn` module: unreachable from
	// vitest, so the copy had no coverage while the seam beside it did.
	//
	// Projected to `{ id, name, preferredName, stage }` deliberately. `listClubGuests` also selects
	// `email` and `phone` for the VP-Membership board, and the meeting payload
	// has never carried guest contact details — passing its rows straight
	// through would widen PII on this page as a side effect of a bug fix.
	const clubGuests = canManage
		? (await listClubGuests(meeting.clubId)).map((g) => ({
				id: g.id,
				name: g.name,
				// A display name, not contact data: the roll picker shows "goes by".
				preferredName: g.preferredName,
				stage: g.stage,
			}))
		: [];

	// Role recency for the assign picker (#146): per role, when each member last
	// held it in a prior non-cancelled meeting. Management-only, like the roster.
	const roleRecency = canManage
		? indexRoleRecency(
				await loadRoleRecency({
					clubId: meeting.clubId,
					before: meeting.scheduledAt,
				}),
			)
		: {};

	// Holder contact for filled-slot confirm nudges (#37). Gated: only queried
	// when the caller manages the club. `holderPhone`/`holderEmail` are null on
	// the public payload.
	const holderContacts = canManage
		? await loadHolderContacts(
				meeting.clubId,
				slots.flatMap((s) => (s.assigneeId ? [s.assigneeId] : [])),
				slots.flatMap((s) => (s.assigneeGuestId ? [s.assigneeGuestId] : [])),
			)
		: new Map<string, Contact>();

	const slotsWithContact = slots.map((s) => {
		const key = s.assigneeGuestId
			? contactKey("guest", s.assigneeGuestId)
			: s.assigneeId
				? contactKey("member", s.assigneeId)
				: null;
		const c = key ? holderContacts.get(key) : undefined;
		return {
			...s,
			holderPhone: c?.phone ?? null,
			holderEmail: c?.email ?? null,
			holderPreferredName: c?.preferredName ?? null,
			holderPreferredContact: c?.preferredContact ?? null,
		};
	});

	// Re-resolve each evaluator's `evaluates` over the rows that now carry the
	// holder's preferred name (#1163). `loadMeetingSlots` resolves it first, from
	// rows that cannot have one, and the manager's nudge drafts greet the speaker
	// by it. The project is the one the personal page uses
	// (`loadPublicPersonalMeetingView`): the catalog name first, then the free
	// text, so the agenda, the rail and the page name the same form. The slot's
	// own `projectName` is left alone: the agenda card still shows the free text.
	const catalogProjectIds = [
		...new Set(
			slotsWithContact.flatMap((s) => (s.projectId ? [s.projectId] : [])),
		),
	];
	const catalogNames = new Map(
		catalogProjectIds.length === 0
			? []
			: (
					await db
						.select({ id: pathwaysProjects.id, name: pathwaysProjects.name })
						.from(pathwaysProjects)
						.where(inArray(pathwaysProjects.id, catalogProjectIds))
				).map((p) => [p.id, p.name] as const),
	);
	const evaluatesBySlotId = new Map(
		resolveEvaluatorLinks(
			slotsWithContact.map((s) => ({
				...s,
				projectName:
					(s.projectId ? catalogNames.get(s.projectId) : undefined) ??
					s.projectName,
			})),
		).map((r) => [r.id, r.evaluates] as const),
	);
	const slotsWithEvaluates = slotsWithContact.map((s) => ({
		...s,
		evaluates: evaluatesBySlotId.get(s.id) ?? null,
	}));

	// The number to DISPLAY (#358): the stored one, or derived by counting held
	// meetings forward from the club's most recent numbered meeting. Null when
	// the club has never numbered one. Renderers use THIS, not
	// `meeting.meetingNumber` (which is the raw stored column, often null).
	const meetingNumber = await resolveMeetingNumber(meetingId);

	// The club's next non-cancelled meeting strictly after this one (spec: relative
	// to the presented meeting, not wall-clock now), summarised for the deck's
	// "What's on tap for next meeting" slide (#932) — date, place, theme, and every
	// role with its holders' names. It also backs the Thank-You slide's date, so
	// the two slides are one read. Names only; an in-room artifact still narrows
	// it through `inRoomMeetingPayload` like everything else on this payload.
	const nextMeeting = await loadNextMeetingSummary(meeting, tz);

	// Cover requests (#1438): who handed a role off, and who covered it. Names
	// only, like the assignee names the public page already shows. Read off
	// `slotsWithEvaluates` so a covered row is hidden once the holder changes.
	const coverRequests = await loadMeetingCoverRequests(
		meetingId,
		slotsWithEvaluates,
	);

	// RSVP'd guests (#1444): the COUNT is public ("14 coming · 2 guests"), the
	// names and visit numbers are the officer's.
	const [guestRsvpCount, guestRsvps] = await Promise.all([
		countMeetingGuestRsvps(meetingId),
		canManage
			? loadMeetingGuestRsvps(meetingId, meeting.clubId, tz)
			: Promise.resolve([]),
	]);

	// The video link goes to a MEMBER only (#1444, D6). Everyone else gets a flag
	// saying one exists, so the page can offer "RSVP to get the video link"; the
	// URL itself rides the RSVP confirmation. An allowlist, not a delete: see
	// `#/lib/public-meeting-payload`.
	const meetingOut: Omit<
		typeof meeting,
		"joinUrl" | "slotDate" | "venueId" | "room"
	> & {
		joinUrl?: string | null;
		slotDate?: string | null;
		venueId?: string | null;
		room?: string | null;
	} = viewerIsMember ? meeting : nonMemberMeetingRow(meeting);

	return {
		meeting: meetingOut,
		hasJoinLink: Boolean(meeting.joinUrl),
		guestRsvpCount,
		guestRsvps,
		meetingNumber,
		slots: slotsWithEvaluates,
		canManage,
		roleRecency,
		nextMeetingAt: nextMeeting?.scheduledAt ?? null,
		nextMeeting,
		timezone: club?.timezone ?? "UTC",
		clubName: club?.name ?? "",
		clubNumber: club?.clubNumber ?? null,
		clubSlug: club?.slug ?? "",
		urlKey,
		clubDistrict: club?.district ?? null,
		clubMission: club?.mission ?? null,
		clubMeetingSchedule: club?.meetingSchedule ?? null,
		// MCF's variant (#367): the General Evaluator, not the Toastmaster of the
		// Day, introduces the functionaries. Feeds `buildRunOfShow` (print) and
		// `buildSlideDeck` (deck) so the two never disagree.
		geIntroducesFunctionaries: club?.geIntroducesFunctionaries ?? false,
		// Null means "not stated" and every surface falls back to the standard
		// 1–2 minute window — see `#/lib/table-topics-limits` (#443).
		tableTopicsMinSeconds: club?.tableTopicsMinSeconds ?? null,
		tableTopicsMaxSeconds: club?.tableTopicsMaxSeconds ?? null,
		// #770. `digitalVoting` is the RESOLVED answer every surface reads — the
		// print QR, the deck's vote slides, the Ballot Counter panel and the
		// public ballot. `clubDigitalVotingEnabled` is the club's half alone, so
		// the meeting page can tell an admin WHICH switch is off.
		digitalVoting: isDigitalVotingOn(
			{ digitalVotingEnabled: club?.digitalVotingEnabled ?? true },
			meeting,
		),
		clubDigitalVotingEnabled: club?.digitalVotingEnabled ?? true,
		// The meeting's template content (#agenda-templates), or null for a
		// standard meeting. Feeds `resolveAgendaRows` on both the screen and the
		// print route so the two cannot disagree about what the meeting is.
		template,
		// The current template's `key`, or null for a standard meeting — see
		// `loadTemplateKey`. Feeds the "Current" badge in the change-meeting-type
		// dialog; NOT the same value as `meeting.templateId`.
		templateKey,
		officers,
		unavailableMembers,
		plan,
		answeredRungs,
		roster,
		clubGuests,
		clubRoles,
		pairedRoleDefinitionIds,
		coverRequests,
		speechIntroductions,
		// The "first time in a role" list (#1481, #1679, #1686): who gets it, and
		// how, is `firstTimeRoleHoldersFor`'s policy. Null for everyone else: it
		// names a person's inexperience.
		firstTimeRoleHolders: await firstTimeRoleHoldersFor(
			meetingId,
			canManage,
			nonOfficerMemberId,
			slots,
		),
	};
}

/** A meeting plus its ordered slots, assignees, speaker details, and evaluator→speaker links.
 *  PUBLIC — uses an optional session only to resolve canManage.
 *
 *  Archive-gated by MEETING id (#544). This one is easy to miss and the most
 *  costly to: it takes a bare `meetingId`, so the `resolvePublicMeetingKey` seam
 *  that gates the two key-based readers never applies, and it calls the SAME
 *  `loadMeetingDetail` they do. Leaving it open would have let the legacy
 *  `/meetings/:id` UUID — every pre-takedown bookmark is a working key — serve
 *  an archived club's full agenda straight around the gate on its sibling. */
export const getMeeting = createServerFn({ method: "GET" })
	.validator((meetingId: unknown) => uuid.parse(meetingId))
	.handler(async ({ data: meetingId }) => {
		if (!(await isReadableClubForMeeting(meetingId))) {
			throw new Error("Meeting not found.");
		}
		// Optional session: may be null (no-session callers get canManage=false).
		const sessionUser = await getSessionUser();
		return loadMeetingDetail(meetingId, sessionUser?.id ?? null);
	});

const meetingKeyInput = z.object({ clubId: uuid, key: z.string().min(1) });

/**
 * Public meeting detail resolved by URL key (club-local date / date-HHmm / uuid),
 * session-aware `canManage`. Mirrors `getMeeting` but keyed by the pretty URL
 * segment. Throws "Meeting not found." (recognized by `isMeetingNotFoundError`)
 * when the key resolves to nothing, so route loaders render `notFound()`.
 */
export const getMeetingByKey = createServerFn({ method: "GET" })
	.validator((input: unknown) => meetingKeyInput.parse(input))
	.handler(async ({ data }) => {
		const meetingId = await resolvePublicMeetingKey(data.clubId, data.key);
		if (!meetingId) throw new Error("Meeting not found.");
		const sessionUser = await getSessionUser();
		return loadMeetingDetail(meetingId, sessionUser?.id ?? null);
	});

/**
 * Public meeting detail resolved by URL key (share link, present, print). Forces
 * `canManage = false` regardless of the requester's session, so member/guest
 * CONTACT and other manager-only data are NEVER shipped on a public payload —
 * even to a signed-in admin checking what members see. The soft honor-system gate
 * on `/club/:clubId` must never carry PII (#37 / PR #284).
 */
export const getPublicMeetingByKey = createServerFn({ method: "GET" })
	.validator((input: unknown) => meetingKeyInput.parse(input))
	.handler(async ({ data }) => {
		const meetingId = await resolvePublicMeetingKey(data.clubId, data.key);
		if (!meetingId) throw new Error("Meeting not found.");
		return loadMeetingDetail(meetingId, null);
	});

/**
 * The club's soonest upcoming (non-cancelled) meeting with its full agenda, or
 * `{ meeting: null }` when none is scheduled. Backs the `/next` shortcut, which
 * redirects to that meeting's canonical `/club/:clubId/meeting/:key` page. AUTHED
 * — any signed-in club member.
 *
 * The current bundle no longer calls this (`/next` uses `getPublicNextMeetingKey`);
 * it stays for browser tabs loaded before that change, whose old `/next` loader
 * still calls it by id.
 */
export const getNextMeeting = createServerFn({ method: "GET" })
	.validator((clubId: unknown) => uuid.parse(clubId))
	.handler(async ({ data: clubId }) => {
		const currentUser = await requireUser();
		await requireClubViewAccess(currentUser.id, clubId);

		const [next] = await db
			.select({ id: meetings.id })
			.from(meetings)
			.where(
				and(
					eq(meetings.clubId, clubId),
					gte(meetings.scheduledAt, new Date()),
					ne(meetings.status, "cancelled"),
				),
			)
			.orderBy(asc(meetings.scheduledAt))
			.limit(1);

		if (!next) {
			return {
				meeting: null,
				slots: [] as Awaited<ReturnType<typeof loadMeetingDetail>>["slots"],
				canManage: false,
				timezone: "UTC",
				clubName: "",
				clubSlug: "",
			};
		}
		return loadMeetingDetail(next.id, currentUser.id);
	});

/** The current user's upcoming claimed roles across every club they belong to.
 *  AUTHED — VPE dashboard only. */
export const listMyCommitments = createServerFn({ method: "GET" }).handler(
	async () => {
		const currentUser = await requireUser();
		return loadMyCommitments(currentUser.id);
	},
);

/** A member's upcoming claimed roles by memberId. PUBLIC — no session required.
 *  Mirrors `listMyCommitments` but keyed to the member param instead of the session.
 *
 *  NOTE: the select+where below duplicates `loadMyCommitments`
 *  (`my-activity-logic.ts`), which this file already imports — the only real
 *  difference is that this one decorates rows with `urlKey` afterwards. A third
 *  hand-copy lives in `public-reads.integration.test.ts` as its ONLY test, and
 *  it has already drifted (it omits `lengthMinutes`), so that test cannot see a
 *  defect present in both production copies. Worth unifying if a third caller
 *  ever lands; deliberately not tracked as an issue. */
export const listMemberCommitments = createServerFn({ method: "GET" })
	.validator((memberId: unknown) => uuid.parse(memberId))
	.handler(async ({ data: memberId }) => {
		// Archive-gated by MEMBER id (#544): this is public and keyed only by a
		// roster member, and each row carries the club's NAME plus the meeting's
		// date, theme and location.
		if (!(await isReadableClubForMember(memberId))) return [];
		// Same four aliases and the same coalesce pair as `loadMyCommitments` — the
		// evaluation-resource link has to reach THIS card too. CLAUDE.md calls the
		// anonymous roster-pick identity "the dominant path in this no-auth
		// product", so shipping the link only on the two `_authed` cards would have
		// missed the members most likely to want the form on their phone
		// mid-meeting. Adds no new exposure: the agenda already prints the project
		// publicly, so the only new datum is the PDF href.
		//
		// Yes, this widens the duplication the NOTE above already flags. It is a
		// deliberate trade at ship time over refactoring a public session-less
		// reader; the NOTE's "worth unifying" now has a third production caller
		// arguing for it.
		const speakerSlot = alias(roleSlots, "speaker_slot");
		const evaluatedSpeech = alias(speeches, "evaluated_speech");
		const evaluatedProject = alias(pathwaysProjects, "evaluated_project");
		const ownProject = alias(pathwaysProjects, "own_project");
		const rows = await db
			.select({
				slotId: roleSlots.id,
				status: roleSlots.status,
				meetingId: meetings.id,
				clubId: meetings.clubId,
				scheduledAt: meetings.scheduledAt,
				lengthMinutes: meetings.lengthMinutes,
				theme: meetings.theme,
				room: meetings.room,
				...VENUE_JOIN_COLUMNS,
				clubName: clubs.name,
				timezone: clubs.timezone,
				roleName: roleDefinitions.name,
				isSpeakerRole: roleDefinitions.isSpeakerRole,
				speechTitle: speeches.title,
				evaluatesSlotId: roleSlots.evaluatesSlotId,
				roleCategory: roleDefinitions.category,
				evaluatedProjectName: sql<string | null>`
					coalesce(${evaluatedProject.name}, ${evaluatedSpeech.projectName})
				`,
				ownProjectName: sql<string | null>`
					coalesce(${ownProject.name}, ${speeches.projectName})
				`,
			})
			.from(roleSlots)
			.innerJoin(meetings, eq(meetings.id, roleSlots.meetingId))
			.innerJoin(clubs, eq(clubs.id, meetings.clubId))
			.leftJoin(venues, eq(venues.id, meetings.venueId))
			.innerJoin(
				roleDefinitions,
				eq(roleDefinitions.id, roleSlots.roleDefinitionId),
			)
			.leftJoin(speeches, eq(speeches.id, roleSlots.speechId))
			.leftJoin(ownProject, eq(ownProject.id, speeches.projectId))
			.leftJoin(speakerSlot, eq(speakerSlot.id, roleSlots.evaluatesSlotId))
			.leftJoin(evaluatedSpeech, eq(evaluatedSpeech.id, speakerSlot.speechId))
			.leftJoin(
				evaluatedProject,
				eq(evaluatedProject.id, evaluatedSpeech.projectId),
			)
			.where(
				and(
					eq(roleSlots.assignedMemberId, memberId),
					gte(meetings.scheduledAt, new Date()),
					ne(meetings.status, "cancelled"),
				),
			)
			.orderBy(asc(meetings.scheduledAt));

		// A member belongs to one club, so every row shares a timezone; fall back
		// to UTC only for the (empty-rows) edge case.
		const timezone = rows[0]?.timezone ?? "UTC";
		const keys = rows[0]
			? await urlKeysForClubMeetings(
					rows[0].clubId,
					rows.map((r) => ({ id: r.meetingId, scheduledAt: r.scheduledAt })),
					timezone,
				)
			: keyOfFrom(new Map());
		return rows.map(({ room, venueName, venueAddress, ...r }) => ({
			...r,
			location: joinedLocation({ venueName, venueAddress, room }),
			urlKey: keys(r.meetingId),
		}));
	});

const createMeetingSchema = z.object({
	clubId: uuid,
	// HTML datetime-local value, interpreted in the club's timezone.
	scheduledAt: z.string().min(1),
	location: MEETING_FIELDS.location.optional(),
	// A venue picker's pair (#1703). `venueId` (null is "No venue") wins over
	// `location`, which stays for the connector and import paths.
	venueId: z.string().uuid().nullable().optional(),
	room: z.string().max(MEETING_LIMITS.location).nullable().optional(),
	// #731. LENGTH only, and measured against the NORMALIZED value — see
	// `JOIN_URL_FIELD`. The stored value's SHAPE comes from
	// `normalizePresentationUrl` in `applyCreateMeeting` / `applyMeetingMetaPatch`.
	joinUrl: JOIN_URL_FIELD.optional(),
	theme: MEETING_FIELDS.theme.optional(),
	wordOfTheDay: WOD_FIELDS.word.optional(),
	notes: MEETING_FIELDS.notes.optional(),
});

/** Admin/VPE only: create a meeting and auto-generate its slots from the club's template.
 *  AUTHED — requires admin club role. */
export const createMeeting = createServerFn({ method: "POST" })
	.validator((input: unknown) => createMeetingSchema.parse(input))
	.handler(async ({ data }) => {
		const currentUser = await requireUser();
		await requireClubRole(currentUser.id, data.clubId, ["admin"]);
		return applyCreateMeeting(data);
	});

// No `actorMemberId` on the wire (#396) — see `speakerSlotSchema` in slots.ts:
// the agenda-editor guard resolves who the caller is and that is what is logged.
// A PATCH, not a replace (#772). Every field is `.nullable().optional()` and the
// three states travel end to end: absent means leave the column alone, `null`
// means clear it, a value means store it. `.nullable()` is what makes the middle
// state expressible on the wire at all — without it a caller could only clear a
// field by sending `""`, which reads as a mistake rather than an intent.
const updateMeetingSchema = z.object({
	meetingId: uuid,
	/** Self-asserted TMOD member id (public page). Null for authed admin. */
	selfMemberId: uuid.nullable().optional(),
	// Optional since #772: a partial editor no longer resubmits the meeting's
	// current wall time, which it previously had to get right TO THE MINUTE or
	// the `canReschedule` check refused the save as an attempted reschedule.
	scheduledAt: z.string().min(1).optional(),
	lengthMinutes: z.number().int().positive().optional(),
	location: MEETING_UPDATE_FIELDS.location.nullable().optional(),
	// A venue picker's pair (#1703): `venueId` wins over `location`. The same
	// rule for the admin and the self-asserted TMOD, in `applyMeetingMetaPatch`.
	venueId: uuid.nullable().optional(),
	room: z.string().max(MEETING_LIMITS.location).nullable().optional(),
	// #731. Rejects rather than truncates, and measures the NORMALIZED length;
	// `JOIN_URL_FIELD` carries both reasons.
	joinUrl: JOIN_URL_FIELD.nullable().optional(),
	theme: MEETING_UPDATE_FIELDS.theme.nullable().optional(),
	wordOfTheDay: WOD_UPDATE_FIELDS.word.nullable().optional(),
	wodDefinition: WOD_UPDATE_FIELDS.definition.nullable().optional(),
	wodExample: WOD_UPDATE_FIELDS.example.nullable().optional(),
	notes: MEETING_UPDATE_FIELDS.notes.nullable().optional(),
	reminders: MEETING_UPDATE_FIELDS.reminders.nullable().optional(),
	tableTopicsNotes: MEETING_UPDATE_FIELDS.tableTopicsNotes
		.nullable()
		.optional(),
	// The promo note (#931) — admin-only in the writer. Rejected past the cap
	// rather than truncated: the dialog's input carries the same `maxLength`,
	// so only a hand-built request can exceed it.
	promoNote: z.string().max(PROMO_LIMITS.note).nullable().optional(),
	// The club's meeting number (#358). Nullable = cleared back to derived.
	meetingNumber: z.number().int().positive().nullable().optional(),
});

/** Edit a meeting's meta — a PATCH: an omitted field is left alone (#772).
 *  Admin/VPE (may also reschedule) OR the meeting's self-asserted TMOD (meta
 *  only — reschedule rejected). AUTHED or self-assert. */
export const updateMeeting = createServerFn({ method: "POST" })
	.validator((input: unknown) => updateMeetingSchema.parse(input))
	.handler(async ({ data }) => {
		const authz = await requireMeetingAgendaEditor({
			meetingId: data.meetingId,
			selfMemberId: data.selfMemberId ?? null,
		});
		return applyMeetingMetaPatch({
			...data,
			actorMemberId: authz.actorMemberId,
			canReschedule: authz.via === "admin",
		});
	});

const updateWordOfTheDaySchema = z.object({
	meetingId: uuid,
	/** Self-asserted TMOD/Grammarian member id (public page). Null for authed admin. */
	selfMemberId: uuid.nullable().optional(),
	wordOfTheDay: WOD_FIELDS.word.optional(),
	wodDefinition: WOD_FIELDS.definition.optional(),
	wodExample: WOD_FIELDS.example.optional(),
});

/** Edit only a meeting's Word of the Day (word + definition + example). Admin OR
 *  the meeting's self-asserted TMOD OR its self-asserted Grammarian (#296). A
 *  narrower capability than `updateMeeting`: it can't touch any other meta.
 *  AUTHED or self-assert. */
export const updateWordOfTheDay = createServerFn({ method: "POST" })
	.validator((input: unknown) => updateWordOfTheDaySchema.parse(input))
	.handler(async ({ data }) => {
		const authz = await requireWordOfTheDayEditor({
			meetingId: data.meetingId,
			selfMemberId: data.selfMemberId ?? null,
		});
		return applyWordOfTheDayUpdate({
			meetingId: data.meetingId,
			actorMemberId: authz.actorMemberId,
			wordOfTheDay: data.wordOfTheDay,
			wodDefinition: data.wodDefinition,
			wodExample: data.wodExample,
		});
	});

const updateTableTopicsNotesSchema = z.object({
	meetingId: uuid,
	/** Self-asserted TMOD/Table Topics Master member id (public page). */
	selfMemberId: uuid.nullable().optional(),
	tableTopicsNotes: MEETING_FIELDS.tableTopicsNotes.optional(),
});

/** Edit only a meeting's Table Topics notes (#880). Admin OR the meeting's
 *  self-asserted TMOD OR its self-asserted Table Topics Master. Narrower than
 *  `updateMeeting`: its writer can touch no other column. AUTHED or
 *  self-assert. */
export const updateTableTopicsNotes = createServerFn({ method: "POST" })
	.validator((input: unknown) => updateTableTopicsNotesSchema.parse(input))
	.handler(async ({ data }) => {
		const authz = await requireTableTopicsNotesEditor({
			meetingId: data.meetingId,
			selfMemberId: data.selfMemberId ?? null,
		});
		return applyTableTopicsNotesUpdate({
			meetingId: data.meetingId,
			actorMemberId: authz.actorMemberId,
			tableTopicsNotes: data.tableTopicsNotes,
		});
	});

const lifecycleSchema = z.object({
	meetingId: uuid,
});

/** Close out a meeting: set `status = completed` and lock its agenda (#150).
 *  Admin/manage-capability only; guarded to on/after the scheduled date. AUTHED. */
export const completeMeeting = createServerFn({ method: "POST" })
	.validator((input: unknown) => lifecycleSchema.parse(input))
	.handler(async ({ data }) => {
		const currentUser = await requireUser();
		const [row] = await db
			.select({ clubId: meetings.clubId })
			.from(meetings)
			.where(eq(meetings.id, data.meetingId))
			.limit(1);
		if (!row) throw new Error("Meeting not found.");
		const membership = await requireClubRole(currentUser.id, row.clubId, [
			"admin",
		]);
		return applyCompleteMeeting({
			meetingId: data.meetingId,
			actorMemberId: membership.id,
		});
	});

const digitalVotingSchema = z.object({
	meetingId: uuid,
	disabled: z.boolean(),
});

/** Switch digital voting off, or back on, for one meeting (#770). Signed-in
 *  club admins only — deliberately NOT `requireMeetingAgendaEditor`, whose
 *  self-asserted-Toastmaster arm would let anyone on the public page shut a
 *  room's vote. Switching off closes any open vote. AUTHED. */
export const setMeetingDigitalVoting = createServerFn({ method: "POST" })
	.validator((input: unknown) => digitalVotingSchema.parse(input))
	.handler(async ({ data }) => {
		const currentUser = await requireUser();
		const [row] = await db
			.select({ clubId: meetings.clubId })
			.from(meetings)
			.where(eq(meetings.id, data.meetingId))
			.limit(1);
		if (!row) throw new Error("Meeting not found.");
		const membership = await requireClubRole(currentUser.id, row.clubId, [
			"admin",
		]);
		await applyMeetingDigitalVoting({
			meetingId: data.meetingId,
			disabled: data.disabled,
			actorMemberId: membership.id,
		});
		return { ok: true as const };
	});

/** Reopen a completed meeting back to `scheduled` so it can be amended (#150).
 *  Admin/manage-capability only; no date guard. AUTHED. */
export const reopenMeeting = createServerFn({ method: "POST" })
	.validator((input: unknown) => lifecycleSchema.parse(input))
	.handler(async ({ data }) => {
		const currentUser = await requireUser();
		const [row] = await db
			.select({ clubId: meetings.clubId })
			.from(meetings)
			.where(eq(meetings.id, data.meetingId))
			.limit(1);
		if (!row) throw new Error("Meeting not found.");
		const membership = await requireClubRole(currentUser.id, row.clubId, [
			"admin",
		]);
		return applyReopenMeeting({
			meetingId: data.meetingId,
			actorMemberId: membership.id,
		});
	});

/** Cancel (skip) a meeting (#1057): `status = cancelled`, assignments kept.
 *  The same gate as `completeMeeting` — `requireClubRole(…, ["admin"])` admits
 *  an admin and a member with an open office, and refuses an archived club
 *  through `requireMembership`. The date and status rules are
 *  `applyCancelMeeting`'s, under the meeting lock. AUTHED. */
export const cancelMeeting = createServerFn({ method: "POST" })
	.validator((input: unknown) => lifecycleSchema.parse(input))
	.handler(async ({ data }) => {
		const currentUser = await requireUser();
		const [row] = await db
			.select({ clubId: meetings.clubId })
			.from(meetings)
			.where(eq(meetings.id, data.meetingId))
			.limit(1);
		if (!row) throw new Error("Meeting not found.");
		const membership = await requireClubRole(currentUser.id, row.clubId, [
			"admin",
		]);
		return applyCancelMeeting({
			meetingId: data.meetingId,
			actorMemberId: membership.id,
		});
	});

const rangeCancelInput = z.object({
	clubId: uuid,
	startDate: z.string().max(10),
	endDate: z.string().max(10),
});

/** Today's date in the club's own timezone, for the range form's `min` (#1855):
 *  the browser's clock can be a day off the club's, and the server refuses a
 *  start date before the club-local today. Same admin gate. AUTHED. */
export const getClubLocalToday = createServerFn({ method: "GET" })
	.validator((clubId: unknown) => uuid.parse(clubId))
	.handler(async ({ data: clubId }) => {
		const currentUser = await requireUser();
		await requireClubRole(currentUser.id, clubId, ["admin"]);
		return clubLocalToday(db, clubId);
	});

/** What a range cancel would do (#1855): the plan and its hash, nothing
 *  written. The same admin gate as `cancelMeeting`; `requireClubRole` refuses an
 *  archived club. The range rules are `planRangeCancel`'s. AUTHED. */
export const previewCancelMeetingsInRange = createServerFn({ method: "GET" })
	.validator((input: unknown) => rangeCancelInput.parse(input))
	.handler(async ({ data }) => {
		const currentUser = await requireUser();
		await requireClubRole(currentUser.id, data.clubId, ["admin"]);
		const plan = await planRangeCancel(db, data, new Date());
		return {
			plan,
			planHash: rangePlanHash(data.clubId, currentUser.id, plan),
		};
	});

/** Cancel every meeting in a club-local date range, creating the not-yet-
 *  generated dates already cancelled (#1855). Applies the plan the preview
 *  returned (`planHash`); a changed schedule answers `{ ok: false, stale }` with
 *  a fresh plan. Same gate as `cancelMeeting`. AUTHED. */
export const cancelMeetingsInRange = createServerFn({ method: "POST" })
	.validator((input: unknown) =>
		rangeCancelInput
			.extend({ planHash: z.string().min(1).max(200) })
			.parse(input),
	)
	.handler(async ({ data }) => {
		const currentUser = await requireUser();
		const membership = await requireClubRole(currentUser.id, data.clubId, [
			"admin",
		]);
		return applyRangeCancel({
			...data,
			userId: currentUser.id,
			actorMemberId: membership.id,
		});
	});

/** Put a cancelled meeting back to `scheduled` (#1057), assignments as they
 *  were. Same gate as `cancelMeeting`. AUTHED. */
export const restoreMeeting = createServerFn({ method: "POST" })
	.validator((input: unknown) => lifecycleSchema.parse(input))
	.handler(async ({ data }) => {
		const currentUser = await requireUser();
		const [row] = await db
			.select({ clubId: meetings.clubId })
			.from(meetings)
			.where(eq(meetings.id, data.meetingId))
			.limit(1);
		if (!row) throw new Error("Meeting not found.");
		const membership = await requireClubRole(currentUser.id, row.clubId, [
			"admin",
		]);
		return applyRestoreMeeting({
			meetingId: data.meetingId,
			actorMemberId: membership.id,
		});
	});

const cancelledMeetingsSchema = z.object({ clubId: uuid });

/** The club's cancelled meetings from today onward (#1057), so an officer can
 *  find one again from the schedule and restore it. Admins and members with an
 *  open office only, so a plain member's schedule never names one. AUTHED.
 *
 *  `requireClubAdminView`, the gate for admin-only READS — not the
 *  `requireClubRole(…, ["admin"])` the cancel itself takes. The two admit the
 *  same club officers; they differ on a superadmin's impersonation, where the
 *  write gate refuses a read-only session outright and marks a read-write
 *  one's request as a write. This is a read. */
export const listCancelledMeetings = createServerFn({ method: "GET" })
	.validator((input: unknown) => cancelledMeetingsSchema.parse(input))
	.handler(async ({ data }) => {
		const currentUser = await requireUser();
		await requireClubAdminView(currentUser.id, data.clubId);
		return loadCancelledMeetings(data.clubId);
	});
