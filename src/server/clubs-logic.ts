// Club identifier resolution. Lives away from the createServerFn wrapper
// (`clubs.ts`, client-imported) so its `db` import is never bundled into the
// client. See the header of `members-logic.ts`.
import { and, eq, gte, isNull, ne, or, type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "#/db";
import { clubs, meetings, roleDefinitions, venues } from "#/db/schema";
import { AGENDA_LAYOUTS, type AgendaLayout } from "#/lib/agenda-layouts";
import { GE_LOCKED_MESSAGE } from "#/lib/club-agendas-copy";
import { isClubArchived } from "#/lib/club-archive";
import { CLUB_NUMBER_RE, normalizeClubNumber } from "#/lib/club-charter";
import { normalizeScheduleText } from "#/lib/club-schedule-settings";
import {
	CLUB_TIMEZONES,
	DEFAULT_CLUB_TIMEZONE,
	INVALID_TIMEZONE_MESSAGE,
	isSupportedClubTimezone,
} from "#/lib/club-timezone";
import {
	JOIN_URL_FIELD,
	JOIN_URL_NOT_A_LINK_MESSAGE,
	MEETING_FIELDS,
	MEETING_LIMITS,
} from "#/lib/meeting-limits";
import { DEFAULT_COUNTRY_CODE } from "#/lib/phone";
import { normalizePresentationUrl } from "#/lib/presentation-url";
import { duringNotesFor, ROLE_TEMPLATE } from "#/lib/role-template";
import { refuseTableTopicsSeconds } from "#/lib/table-topics-limits";
import { isReadableClub } from "./club-readable-logic";
import {
	joinedLocation,
	resolveVenuePick,
	resolveVenueWriteKeeping,
	VENUE_JOIN_COLUMNS,
	type VenueWrite,
} from "./venue-logic";
import { closeClubVotesTx } from "./voting-logic";

// Either the pooled client or a caller's transaction, so a read inside someone
// else's transaction does not reach for a second pooled connection.
type DbOrTx =
	| typeof db
	| Parameters<Parameters<(typeof db)["transaction"]>[0]>[0];

/**
 * The country code to normalize this club's phone numbers with (#295) — the
 * club's own setting, or `DEFAULT_COUNTRY_CODE` when it hasn't set one.
 *
 * NEVER null (#397). This is the ONE seam every phone write and every read-time
 * coalescer goes through, so returning null here is what let a bare national
 * number be stored as typed while the same number typed with `+1` was stored as
 * E.164 — one phone, two dedup keys, two guest rows. Defaulting here fixes every
 * call site at once instead of asking each one to remember.
 *
 * The stored NULL is preserved (this doesn't write the default back to the club
 * row): "never told us" stays distinguishable from "chose +1", so a later
 * onboarding question or timezone-based inference can still fill it in.
 */
export async function loadClubDefaultCountryCode(
	clubId: string,
	/**
	 * Which connection to ask. Defaults to the pooled client, which is what
	 * every request-scoped caller wants. `applyAssignGuestToSlot` passes its
	 * caller's `tx` (#809): `assign_roles` applies a whole batch in one
	 * transaction holding `FOR UPDATE` row locks, and a read on `db` from in
	 * there takes a SECOND pooled connection — node-postgres' pool is 10 and
	 * nothing bounds a pool wait, so that is a self-DoS shape rather than an
	 * inefficiency. Same reason `getMembership` and `getActiveImpersonation`
	 * took theirs (#806).
	 */
	conn: DbOrTx = db,
): Promise<string> {
	const [row] = await conn
		.select({ cc: clubs.defaultCountryCode })
		.from(clubs)
		.where(eq(clubs.id, clubId))
		.limit(1);
	return row?.cc?.trim() || DEFAULT_COUNTRY_CODE;
}

const UUID_RE =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type ResolvedClub = {
	id: string;
	slug: string;
	name: string;
	timezone: string;
	clubNumber: string | null;
	archivedAt: Date | null;
	/** The layout a bare `/…/print` redirects to (#1069). A display
	 *  preference, not personal data, so it is safe on this public projection. */
	defaultPrintLayout: AgendaLayout;
};

/** The club_number a URL segment stands for; null for an all-zero segment. */
export function clubNumberSegment(seg: string): string | null {
	return CLUB_NUMBER_RE.test(seg) ? normalizeClubNumber(seg) : seg;
}

/**
 * The OR-ed match conditions for a URL segment. An all-zero segment has no
 * number condition (#1751), so it cannot match a club with an empty number.
 */
export function identifierConditions(seg: string): SQL[] {
	const numberSeg = clubNumberSegment(seg);
	const conds: SQL[] = [eq(clubs.slug, seg.toLowerCase())];
	if (numberSeg !== null) conds.push(eq(clubs.clubNumber, numberSeg));
	if (UUID_RE.test(seg)) conds.push(eq(clubs.id, seg));
	return conds;
}

/**
 * Resolve a URL segment to a club by slug (case-insensitive), then club number,
 * then UUID. Returns null if nothing matches. Slug is tried first, so a slug
 * that happens to equal a club number still wins as a slug.
 */
export async function resolveClubByIdentifier(
	identifier: string,
): Promise<ResolvedClub | null> {
	const seg = identifier.trim();
	const lower = seg.toLowerCase();

	// Build match conditions. Only compare against `id` when the segment is a
	// real UUID — otherwise Postgres throws "invalid input syntax for type uuid".
	// A numeric segment matches the number as stored, which has no leading
	// zeros (#1751). An all-zero segment normalizes to null: no number condition.
	const numberSeg = clubNumberSegment(seg);
	const conds = identifierConditions(seg);

	const rows = await db
		.select({
			id: clubs.id,
			slug: clubs.slug,
			name: clubs.name,
			timezone: clubs.timezone,
			clubNumber: clubs.clubNumber,
			archivedAt: clubs.archivedAt,
			defaultPrintLayout: clubs.defaultPrintLayout,
		})
		.from(clubs)
		.where(or(...conds));

	if (rows.length === 0) return null;
	// Precedence: slug > club number > id.
	return (
		rows.find((r) => r.slug === lower) ??
		(numberSeg === null
			? undefined
			: rows.find((r) => r.clubNumber === numberSeg)) ??
		rows[0]
	);
}

/**
 * PUBLIC identifier resolution — {@link resolveClubByIdentifier} with archived
 * rows redacted to null (#544).
 *
 * `resolveClubByIdentifier` itself MUST keep returning them: `resolveClubOrRedirect`
 * reads `archivedAt` off the row to decide its own 404, and
 * `archive-club.integration.test.ts` pins that. But the server fn wrapping it is
 * a public GET, and returning the row there hands an anonymous caller the club's
 * NAME and Toastmasters CLUB NUMBER after a takedown — for a lever whose stated
 * purpose (ADR-0024) is removing exactly that brand identity. It was also the
 * first link in an attack chain the adversarial review traced end to end: slug →
 * club UUID + name here → meeting UUIDs → the full agenda.
 *
 * Redacting is behaviour-preserving for both callers. `resolveClubOrRedirect`
 * already collapses null and archived to the same `notFound()`
 * (`if (!club || isClubArchived(club))`), and the VP-membership loader reads
 * `resolved?.slug ?? null`.
 */
export async function resolvePublicClubIdentifier(
	identifier: string,
): Promise<ResolvedClub | null> {
	const club = await resolveClubByIdentifier(identifier);
	return club && isClubArchived(club) ? null : club;
}

// ---------------------------------------------------------------------------
// Club profile (district / mission / meeting schedule) — printable-agenda fields.
// ---------------------------------------------------------------------------

export type ClubProfile = {
	name: string;
	district: string | null;
	mission: string | null;
	meetingSchedule: string | null;
	defaultLocation: string | null;
	/** The default venue and room (#1703): what the settings picker opens on. */
	defaultVenueId: string | null;
	defaultRoom: string | null;
	/** The video-call link new meetings start with (#1534). Any active member may read it, like `defaultLocation`. */
	defaultJoinUrl: string | null;
	defaultCountryCode: string | null;
};

/** The free-text profile fields for the club-settings form. Null if unset. */
export async function getClubProfile(
	clubId: string,
): Promise<ClubProfile | null> {
	const [row] = await db
		.select({
			name: clubs.name,
			district: clubs.district,
			mission: clubs.mission,
			meetingSchedule: clubs.meetingSchedule,
			room: clubs.defaultRoom,
			defaultVenueId: clubs.defaultVenueId,
			...VENUE_JOIN_COLUMNS,
			defaultJoinUrl: clubs.defaultJoinUrl,
			defaultCountryCode: clubs.defaultCountryCode,
		})
		.from(clubs)
		.leftJoin(venues, eq(venues.id, clubs.defaultVenueId))
		.where(eq(clubs.id, clubId))
		.limit(1);
	if (!row) return null;
	const { room, venueName, venueAddress, ...rest } = row;
	return {
		...rest,
		defaultRoom: room,
		defaultLocation: joinedLocation({ venueName, venueAddress, room }),
	};
}

/** The subset of the club profile shown to ANONYMOUS visitors on the public
 *  club page (#318) — what the club is and when it meets. */
export type PublicClubProfile = {
	district: string | null;
	mission: string | null;
	meetingSchedule: string | null;
};

/**
 * The club's public-facing profile. PUBLIC — no session, so the column list is
 * deliberately narrow and spelled out rather than reusing `getClubProfile`.
 *
 * `getClubProfile` also returns `defaultCountryCode`, which is internal dialing
 * config for the WhatsApp nudge links (#295) and has no business on an
 * unauthenticated payload. Adding a column to `clubs` must not silently widen
 * what an anonymous visitor can read, so this query names its three columns and
 * nothing else. The public club surfaces are a SOFT gate — never put anything
 * member-identifying on their payload.
 *
 * All three fields are already normalized on write (`emptyToNull` below), so a
 * stored value is either null or non-blank; callers still guard on whitespace
 * for rows that predate that normalization.
 *
 * ARCHIVED CLUBS RETURN NULL (#544). The `/club/$clubId` shell 404s an archived
 * club in `beforeLoad`, but that guards the CALLER: this is reachable as a bare
 * `createServerFn` endpoint with no session, and the club UUID it needs is
 * itself anonymously obtainable from `resolveClubByIdentifier`. `mission` is
 * club-authored free text and archiving is the takedown lever (ADR-0016 /
 * ADR-0024), so serving it here defeats the mechanism.
 */
export async function getPublicClubProfile(
	clubId: string,
): Promise<PublicClubProfile | null> {
	if (!(await isReadableClub(clubId))) return null;
	const [row] = await db
		.select({
			district: clubs.district,
			mission: clubs.mission,
			meetingSchedule: clubs.meetingSchedule,
		})
		.from(clubs)
		.where(eq(clubs.id, clubId))
		.limit(1);
	return row ?? null;
}

// Empty strings collapse to null so cleared fields disappear from the agenda
// (no empty labels/artifacts) rather than persisting a blank value.
const emptyToNull = z
	.string()
	.trim()
	.transform((s) => (s.length === 0 ? null : s))
	.nullable()
	.optional();

// Default international dialing code (#295). Normalized to `+<digits>` (or null)
// so member/guest phone numbers lacking a country code can be coalesced to a
// valid WhatsApp number.
const countryCode = z
	.string()
	.trim()
	.transform((s) => {
		const digits = s.replace(/\D/g, "");
		return digits === "" ? null : `+${digits}`;
	})
	.nullable()
	.optional();

/**
 * The club's default video-call link (#1534), validated and normalized HERE so
 * the stored value is the one `normalizePresentationUrl` returns, like the
 * meeting column. Blank clears it. A non-blank value that is not a link is
 * REFUSED rather than stored as null, so a typo never looks saved.
 */
const defaultJoinUrl = JOIN_URL_FIELD.transform((raw, ctx) => {
	if (!raw.trim()) return null;
	const normalized = normalizePresentationUrl(raw);
	if (normalized === null) {
		ctx.addIssue({ code: "custom", message: JOIN_URL_NOT_A_LINK_MESSAGE });
		return z.NEVER;
	}
	return normalized;
})
	.nullable()
	.optional();

export const clubProfileSchema = z.object({
	clubId: z.string().uuid(),
	district: emptyToNull,
	mission: emptyToNull,
	meetingSchedule: emptyToNull,
	defaultLocation: MEETING_FIELDS.location
		.transform((s) => (s.length === 0 ? null : s))
		.nullable()
		.optional(),
	// A venue picker's pair (#1703): `defaultVenueId` (null is "No venue") wins
	// over `defaultLocation`, which stays for the connector.
	defaultVenueId: z.string().uuid().nullable().optional(),
	defaultRoom: z.string().max(MEETING_LIMITS.location).nullable().optional(),
	defaultJoinUrl,
	defaultCountryCode: countryCode,
});
export type ClubProfileInput = z.infer<typeof clubProfileSchema>;

/** Set/clear the club's district, mission, and meeting schedule. Caller is
 *  responsible for the admin authorization check (see `updateClubProfile`). */
export async function applyClubProfileUpdate(input: ClubProfileInput) {
	return db.transaction((tx) => applyClubProfileUpdateIn(tx, input));
}

async function applyClubProfileUpdateIn(conn: DbOrTx, input: ClubProfileInput) {
	// The default venue (#1702). Typed text goes through the resolver as an
	// officer; the text the form round-trips keeps the stored pair. The old text
	// column is written beside it until #1706.
	let venue: VenueWrite | undefined;
	if (input.defaultVenueId !== undefined) {
		const [current] = await conn
			.select({ venueId: clubs.defaultVenueId, room: clubs.defaultRoom })
			.from(clubs)
			.where(eq(clubs.id, input.clubId));
		venue = await resolveVenuePick(
			conn,
			input.clubId,
			{ venueId: input.defaultVenueId, room: input.defaultRoom },
			current ?? null,
		);
	} else if (input.defaultLocation !== undefined) {
		const [current] = await conn
			.select({ venueId: clubs.defaultVenueId, room: clubs.defaultRoom })
			.from(clubs)
			.where(eq(clubs.id, input.clubId));
		venue = await resolveVenueWriteKeeping(
			conn,
			input.clubId,
			input.defaultLocation,
			"officer",
			current ?? null,
		);
	}
	const [updated] = await conn
		.update(clubs)
		.set({
			district: input.district ?? null,
			mission: input.mission ?? null,
			meetingSchedule: input.meetingSchedule ?? null,
			// OMITTED leaves the stored value alone (a tab opened before this field
			// existed saves without it); only an explicit empty or null clears it.
			...(venue && {
				defaultLocation: venue.location,
				defaultVenueId: venue.venueId,
				defaultRoom: venue.room,
			}),
			// Same omitted-leaves-alone rule (#1534): an open tab from before this
			// field existed must not wipe the link on its next save.
			...(input.defaultJoinUrl !== undefined && {
				defaultJoinUrl: input.defaultJoinUrl,
			}),
			defaultCountryCode: input.defaultCountryCode ?? null,
		})
		.where(eq(clubs.id, input.clubId))
		.returning({ id: clubs.id });
	if (!updated) throw new Error("Club not found.");
	return { ok: true as const };
}

/**
 * SPARSE write of the two club-level schedule columns (#1514): the free-text
 * schedule line and the default meeting length. OMITTED leaves the stored value
 * alone, which is the difference from `applyClubProfileUpdate` above — that one
 * replaces district and mission with null when they are not sent, so it cannot
 * carry a schedule-only edit. `meetingSchedule` null clears the line; blank text
 * collapses to null like every other profile field. The length is copied onto
 * NEW meetings only (copy-at-insert), so existing meetings never move. Caller
 * enforces the admin and archive gates.
 */
export async function applyClubScheduleSettingsUpdate(
	input: {
		clubId: string;
		meetingSchedule?: string | null;
		defaultMeetingMinutes?: number;
	},
	conn: DbOrTx = db,
): Promise<{ ok: true }> {
	const set: Partial<typeof clubs.$inferInsert> = {};
	if (input.meetingSchedule !== undefined) {
		set.meetingSchedule = normalizeScheduleText(input.meetingSchedule);
	}
	if (input.defaultMeetingMinutes !== undefined) {
		set.defaultMeetingMinutes = input.defaultMeetingMinutes;
	}
	if (Object.keys(set).length === 0) return { ok: true as const };
	const [updated] = await conn
		.update(clubs)
		.set(set)
		.where(eq(clubs.id, input.clubId))
		.returning({ id: clubs.id });
	if (!updated) throw new Error("Club not found.");
	return { ok: true as const };
}

/** The upcoming meetings "Apply to upcoming meetings" would write: future, not
 *  cancelled, and with no link of their own. ONE predicate for the count and the
 *  write, so the button cannot promise a number the click does not write. */
function upcomingWithoutLink(clubId: string, now: Date) {
	return and(
		eq(meetings.clubId, clubId),
		gte(meetings.scheduledAt, now),
		ne(meetings.status, "cancelled"),
		isNull(meetings.joinUrl),
	);
}

/** How many upcoming meetings have no link (#1534): N on the club-settings
 *  button, from the server. */
export async function countUpcomingMeetingsWithoutJoinUrl(
	clubId: string,
	now: Date = new Date(),
	conn: DbOrTx = db,
): Promise<number> {
	const [row] = await conn
		.select({ n: sql<number>`count(*)::int` })
		.from(meetings)
		.where(upcomingWithoutLink(clubId, now));
	return row?.n ?? 0;
}

/**
 * Write the club's default link onto its upcoming meetings that have none
 * (#1534). The null is re-checked IN the UPDATE, so a link an officer typed
 * since the count was read is never overwritten. Reads the stored default
 * rather than trusting a client value. A club with no default writes nothing.
 */
export async function applyDefaultJoinUrlToUpcoming(
	clubId: string,
	now: Date = new Date(),
	conn: DbOrTx = db,
): Promise<{ updated: number }> {
	// Read the default and write it in ONE transaction, with the club row locked
	// `FOR UPDATE`, so a default changed between the two cannot leave the stale
	// value on the meetings. The null/status/future predicate stays in the UPDATE.
	return conn.transaction(async (tx) => {
		const [club] = await tx
			.select({ defaultJoinUrl: clubs.defaultJoinUrl })
			.from(clubs)
			.where(eq(clubs.id, clubId))
			.for("update");
		if (!club) throw new Error("Club not found.");
		if (!club.defaultJoinUrl) return { updated: 0 };
		const rows = await tx
			.update(meetings)
			.set({ joinUrl: club.defaultJoinUrl })
			.where(upcomingWithoutLink(clubId, now))
			.returning({ id: meetings.id });
		return { updated: rows.length };
	});
}

// ---------------------------------------------------------------------------
// Agenda settings — the club's run-of-show variant (#367).
// ---------------------------------------------------------------------------

/** The one axis of per-club variance in the generated run-of-show. Kept as an
 *  object (rather than a bare boolean) because it is the config `buildRunOfShow`
 *  and `buildSlideDeck` take, and because it is the natural home for any second
 *  agenda knob. */
export type ClubAgendaSettings = {
	geIntroducesFunctionaries: boolean;
	/** The club's Table Topics window in SECONDS (#443), null for the standard
	 *  one. The "second agenda knob" this type's comment anticipated. */
	tableTopicsMinSeconds: number | null;
	tableTopicsMaxSeconds: number | null;
	/** Whether the club votes on phones (#770). Not run-of-show variance, but
	 *  it is a per-club switch the same settings form saves, and every meeting
	 *  reads it live. See `isDigitalVotingOn`. */
	digitalVotingEnabled: boolean;
	/** The layout the printed agenda opens in when no `?layout` is given
	 *  (#1069). Not run-of-show variance either; the same form saves it. */
	defaultPrintLayout: AgendaLayout;
};

/** The standard Toastmasters flow — what a club gets unless it says otherwise.
 *  Mirrors the column defaults in `schema.ts`. */
export const DEFAULT_CLUB_AGENDA_SETTINGS: ClubAgendaSettings = {
	geIntroducesFunctionaries: false,
	tableTopicsMinSeconds: null,
	tableTopicsMaxSeconds: null,
	digitalVotingEnabled: true,
	defaultPrintLayout: "grid",
};

/** Read a club's agenda settings. Falls back to the standard flow when the club
 *  row is somehow missing (never throws), so a renderer can always render. */
export async function getClubAgendaSettings(
	clubId: string,
): Promise<ClubAgendaSettings> {
	const [row] = await db
		.select({
			geIntroducesFunctionaries: clubs.geIntroducesFunctionaries,
			tableTopicsMinSeconds: clubs.tableTopicsMinSeconds,
			tableTopicsMaxSeconds: clubs.tableTopicsMaxSeconds,
			digitalVotingEnabled: clubs.digitalVotingEnabled,
			defaultPrintLayout: clubs.defaultPrintLayout,
		})
		.from(clubs)
		.where(eq(clubs.id, clubId))
		.limit(1);
	return row ?? DEFAULT_CLUB_AGENDA_SETTINGS;
}

/** One bound's SHAPE: whole non-negative seconds, or null for "not stated".
 *  `.int()` matters — a fractional second reaching the clock formatter is where
 *  "2:30" becomes "2:29" on one surface and "2:30" on another. The ceiling is
 *  NOT here; it is one of the three rules `refuseTableTopicsSeconds` owns, so
 *  that the form and this schema state it once. */
const tableTopicsBound = z.number().int().min(0).nullable();

export const clubAgendaSettingsSchema = z
	.object({
		clubId: z.string().uuid(),
		geIntroducesFunctionaries: z.boolean(),
		tableTopicsMinSeconds: tableTopicsBound,
		tableTopicsMaxSeconds: tableTopicsBound,
		// Optional, and absent means "leave it": a settings tab loaded before
		// #770 deployed posts the three fields above and nothing else, and a
		// required field here would turn every one of its saves into a refusal.
		digitalVotingEnabled: z.boolean().optional(),
		// #1069. Optional for the same reason: a tab loaded before this field
		// existed must not reset the club's layout to anything when it saves.
		defaultPrintLayout: z.enum(AGENDA_LAYOUTS).optional(),
	})
	// Ceiling, both-or-neither and ordering, from `refuseTableTopicsSeconds` —
	// the ONE statement of those three rules (#679). #443 shared the SENTENCES
	// and left the rules as two hand-written copies, and the copies had already
	// diverged: the admin form was missing the ceiling check its own comment
	// promised, so `20:00` passed every client check and came back as a raw zod
	// `.max(600)` message. A shared predicate is what makes that unreachable.
	// The refusal names its FIELD, which becomes the issue's `path`, so the
	// message still lands on the input the admin has to change.
	//
	// Enforced here as well as in `hasTableTopicsLimits` because the two answer
	// different questions: the renderer's guard decides whether to TRUST a row it
	// was handed, this decides whether to STORE one. A half-window saved silently
	// would read back as "not stated" and the admin would see their own entry
	// vanish with no error.
	.superRefine((v, ctx) => {
		const refusal = refuseTableTopicsSeconds(
			v.tableTopicsMinSeconds,
			v.tableTopicsMaxSeconds,
		);
		if (!refusal) return;
		ctx.addIssue({
			code: "custom",
			message: refusal.message,
			path: [
				refusal.field === "min"
					? "tableTopicsMinSeconds"
					: "tableTopicsMaxSeconds",
			],
		});
	});
export type ClubAgendaSettingsInput = z.infer<typeof clubAgendaSettingsSchema>;

/**
 * Move each GE-variant role's `during_notes` from the OLD variant's seed text to
 * the NEW one's (#1471), only where the stored text (trimmed) equals the old
 * seed exactly. A guide the club edited or cleared is not touched; roles are
 * found by `key`, never by name. `before_notes` and `description` are never
 * written.
 */
async function swapGeGuidesTx(
	tx: Pick<typeof db, "update">,
	clubId: string,
	from: boolean,
): Promise<void> {
	const to = !from;
	for (const seed of ROLE_TEMPLATE) {
		if (seed.geDuringNotes === undefined) continue;
		const oldText = duringNotesFor(seed, from).trim();
		await tx
			.update(roleDefinitions)
			.set({ duringNotes: duringNotesFor(seed, to) })
			.where(
				and(
					eq(roleDefinitions.clubId, clubId),
					eq(roleDefinitions.key, seed.key),
					eq(sql`btrim(${roleDefinitions.duringNotes}, E' \t\r\n')`, oldText),
				),
			);
	}
}

/** Persist a club's agenda settings. Caller enforces admin authz (see the
 *  `updateClubAgendaSettings` wrapper). */
export async function applyClubAgendaSettingsUpdate(
	input: ClubAgendaSettingsInput,
): Promise<{ ok: true }> {
	await db.transaction(async (tx) => {
		const [before] = await tx
			.select({
				ge: clubs.geIntroducesFunctionaries,
				defaultTemplateId: clubs.defaultTemplateId,
			})
			.from(clubs)
			.where(eq(clubs.id, input.clubId))
			.for("update");
		// The wrapper's `assertGeChangeAllowed` runs outside this transaction, so a
		// default agenda created in between would slip past it. Re-check under the
		// row lock, with the same refusal (spec D5).
		if (
			before &&
			before.defaultTemplateId !== null &&
			before.ge !== input.geIntroducesFunctionaries
		) {
			throw new Error(GE_LOCKED_MESSAGE);
		}
		const [updated] = await tx
			.update(clubs)
			.set({
				geIntroducesFunctionaries: input.geIntroducesFunctionaries,
				tableTopicsMinSeconds: input.tableTopicsMinSeconds,
				tableTopicsMaxSeconds: input.tableTopicsMaxSeconds,
				...(input.digitalVotingEnabled === undefined
					? {}
					: { digitalVotingEnabled: input.digitalVotingEnabled }),
				...(input.defaultPrintLayout === undefined
					? {}
					: { defaultPrintLayout: input.defaultPrintLayout }),
			})
			.where(eq(clubs.id, input.clubId))
			.returning({ id: clubs.id });
		if (!updated) throw new Error("Club not found.");
		// #1471. A CHANGE of who introduces the functionaries swaps the two role
		// guides that say so, from the old variant's seed text to the new one's.
		if (before && before.ge !== input.geIntroducesFunctionaries) {
			await swapGeGuidesTx(tx, input.clubId, before.ge);
		}
		// #770. Switching the club off closes every open vote in every one of its
		// meetings, in this transaction — the same reason the meeting switch
		// does (`applyMeetingDigitalVoting`). Unconditional on the PREVIOUS
		// value: saving "off" over "off" finds nothing open and closes nothing.
		if (input.digitalVotingEnabled === false) {
			await closeClubVotesTx(tx, input.clubId);
		}
	});
	return { ok: true as const };
}

// ---------------------------------------------------------------------------
// Time zone — the club-local axis everything else is measured against (#547).
// ---------------------------------------------------------------------------

export type ClubTimezoneSettings = {
	timezone: string;
	/** The picker's options. See `CLUB_TIMEZONES` for why the SERVER's list. */
	zones: readonly string[];
};

/**
 * A club's timezone plus the list it may be set to.
 *
 * Falls back to {@link DEFAULT_CLUB_TIMEZONE} when the club row is missing
 * (never throws), mirroring `getClubAgendaSettings` — a settings form can always
 * render, and the value it shows is the one the column default would have given.
 *
 * **The stored zone is unioned in when the list no longer contains it.**
 * `CLUB_TIMEZONES` is computed from the RUNNING process's ICU tables, and those
 * change between deploys: a zone written under one Node build can be spelled
 * differently — or dropped — under the next. Without this the select would hold
 * no `<option>` matching `value={zone}`, which does not error; it silently
 * displays the FIRST option, so a club in Asia/Calcutta would read as
 * Africa/Abidjan and the next save would write that. Same failure the header of
 * `club-timezone.ts` describes for browser-vs-server, one axis over, and the
 * reason the write-time `.refine` alone is not enough: it only proves the value
 * was valid when it was written.
 */
export async function getClubTimezoneSettings(
	clubId: string,
): Promise<ClubTimezoneSettings> {
	const [row] = await db
		.select({ timezone: clubs.timezone })
		.from(clubs)
		.where(eq(clubs.id, clubId))
		.limit(1);
	const timezone = row?.timezone ?? DEFAULT_CLUB_TIMEZONE;
	return {
		timezone,
		zones: isSupportedClubTimezone(timezone)
			? CLUB_TIMEZONES
			: [timezone, ...CLUB_TIMEZONES].sort(),
	};
}

/**
 * Validation is here, in the schema the server fn parses with, rather than only
 * in the picker: the server fn is addressable directly with no form and no
 * session-bearing client, so a client-side `<select>` constrains nobody.
 */
export const clubTimezoneSchema = z.object({
	clubId: z.string().uuid(),
	timezone: z.string().refine(isSupportedClubTimezone, {
		message: INVALID_TIMEZONE_MESSAGE,
	}),
});
export type ClubTimezoneInput = z.infer<typeof clubTimezoneSchema>;

/**
 * Persist a club's timezone. Caller enforces admin authz (see the
 * `updateClubTimezone` wrapper), which is also what carries the archive gate:
 * `requireClubRole` → `requireMembership` → `assertNotArchived`, the same cover
 * the two sibling settings writers above rely on.
 *
 * **This re-labels meetings that already exist.** Stored `scheduled_at` instants
 * do not move, but every club-local rendering of them is derived from this
 * column at read time — including the URL date key, which is not stored
 * anywhere (`meetingUrlKey` / `resolveMeetingKey`). So a meeting whose link was
 * shared before the change can answer not-found afterwards, and on a
 * double-header day a bare-date key can even resolve to the OTHER meeting. That
 * is the accepted behaviour rather than an oversight: pinning old keys would
 * mean storing one, and a club whose zone was wrong wants its dates corrected,
 * which is the whole point of the setting. The uuid form of the key is stable
 * across the change and is what a durable link should use.
 * `club-timezone.integration.test.ts` pins all three halves of that.
 */
export async function applyClubTimezoneUpdate(
	input: ClubTimezoneInput,
): Promise<{ ok: true }> {
	const [updated] = await db
		.update(clubs)
		.set({ timezone: input.timezone })
		.where(eq(clubs.id, input.clubId))
		.returning({ id: clubs.id });
	if (!updated) throw new Error("Club not found.");
	return { ok: true as const };
}
