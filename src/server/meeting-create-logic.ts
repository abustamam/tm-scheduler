// Shared per-meeting insert used by batch create (#184) and the #190 schedule
// top-up. Kept in a *-logic.ts module (no createServerFn) so it's directly
// testable and never dragged into the client bundle.
import { eq } from "drizzle-orm";
import type { db } from "#/db";
import { clubs, meetings, roleSlots } from "#/db/schema";
import {
	generateSlotRows,
	generatesSlots,
	type SlotGenInput,
} from "#/lib/agenda";
import { utcToZonedWallTime } from "#/lib/datetime";
import {
	pickSpeakerAndEvaluatorRoles,
	type RoleDefLite,
} from "#/lib/meeting-roles";
import { startMeetingOnClubDefault } from "./meeting-templates-logic";

/**
 * What this module needs from a role definition: enough to generate the slots
 * (`SlotGenInput`) AND enough to work out which role is the Speaker and which
 * its paired Evaluator, so the slots can be linked at creation (#512).
 *
 * Deliberately NOT folded into `SlotGenInput`: `generateSlotRows` needs only the
 * narrow three fields, and widening it would force every fixture that calls it
 * to invent a category and sort order it does not use. Both production callers
 * here already `select()` the whole `role_definitions` row, so requiring the
 * richer shape at this boundary costs them nothing.
 */
export type MeetingSlotDefs = SlotGenInput & RoleDefLite;

type DbOrTx =
	| typeof db
	| Parameters<Parameters<(typeof db)["transaction"]>[0]>[0];

export interface NewMeeting {
	clubId: string;
	scheduledAt: Date;
	/** Copied from the club default at insert (copy-at-insert). */
	lengthMinutes: number;
	/** The legacy text column: the short venue label, kept written until #1706. */
	location: string | null;
	/** The venue and room (#1702), already resolved. Omitted writes null. */
	venueId?: string | null;
	room?: string | null;
	/**
	 * The meeting's video-call link, already normalized (#1534). Callers pass the
	 * club default (`clubs.default_join_url`, copy-at-insert) in the SAME insert,
	 * not a second UPDATE. Omitted writes null.
	 */
	joinUrl?: string | null;
	/**
	 * The status the row is born with. Defaults to `scheduled`. A range cancel
	 * (#1855) inserts a placeholder as `cancelled`, so the top-up treats its date
	 * as taken (ADR-0021 decision 4) and never creates a live meeting there.
	 */
	status?: "scheduled" | "cancelled";
	/**
	 * The club's timezone, when the caller already holds it; otherwise
	 * `insertMeetingWithSlots` reads it, to derive `slot_date` (#1521).
	 */
	timezone?: string;
	/**
	 * Meeting meta written in the SAME insert (#808).
	 *
	 * Omitted by the two callers that predate it (`applyBatchCreateMeetings`,
	 * `ensureScheduleToppedUp`), which create blank meetings for a human to fill
	 * in later — so the default below keeps their behaviour exactly.
	 *
	 * `upsert_agendas` supplies it, and the reason it is a field here rather
	 * than an insert-then-patch at the call site is the AUDIT: patching a
	 * meeting created a millisecond earlier logs a `meeting_create` AND a
	 * `meeting_edit` for one user action, and doubles the write. One insert,
	 * one row, one log line.
	 */
	meta?: {
		theme: string | null;
		wordOfTheDay: string | null;
		wodDefinition: string | null;
		wodExample: string | null;
	};
}

/**
 * The club-local calendar date of `scheduledAt`, for `meetings.slot_date`
 * (#1521). Computed the way the top-up planner computes a meeting's date, so a
 * meeting near midnight lands on the same day in both. Null only when the club
 * row is gone (the insert then fails its own foreign key).
 */
export async function localSlotDate(
	conn: DbOrTx,
	clubId: string,
	scheduledAt: Date,
	timezone?: string,
): Promise<string | null> {
	let tz = timezone;
	if (!tz) {
		const [club] = await conn
			.select({ timezone: clubs.timezone })
			.from(clubs)
			.where(eq(clubs.id, clubId));
		tz = club?.timezone;
	}
	return tz ? utcToZonedWallTime(scheduledAt, tz).slice(0, 10) : null;
}

/**
 * Insert one meeting (plus its agenda and role slots, `generateMeetingSlots`)
 * idempotently:
 * `ON CONFLICT (club_id, scheduled_at) DO NOTHING`. Returns the new meeting id,
 * or `null` when a meeting already occupied that exact instant (or a concurrent
 * writer won the race) — the unique `(club_id, scheduled_at)` index is the
 * concurrency backstop for the read-triggered top-up. The caller passes an
 * already-resolved `location`, and an optional `meta` (#808) — without it
 * `theme`/`wordOfTheDay`/`wodDefinition`/`wodExample` are written blank, which
 * is what the batch create and the top-up both want. `notes` is never written
 * here by anyone.
 */
export async function insertMeetingWithSlots(
	conn: DbOrTx,
	m: NewMeeting,
	defs: MeetingSlotDefs[],
): Promise<string | null> {
	const slotDate = await localSlotDate(
		conn,
		m.clubId,
		m.scheduledAt,
		m.timezone,
	);
	const [row] = await conn
		.insert(meetings)
		.values({
			clubId: m.clubId,
			scheduledAt: m.scheduledAt,
			slotDate,
			status: m.status ?? "scheduled",
			lengthMinutes: m.lengthMinutes,
			location: m.location,
			venueId: m.venueId ?? null,
			room: m.venueId ? (m.room ?? null) : null,
			joinUrl: m.joinUrl ?? null,
			// Named EXPLICITLY rather than left to the column defaults, so a
			// caller that supplies no meta writes the same blank row it always
			// did. `notes` has no `meta` counterpart on purpose — #808 excluded
			// it from `upsert_agendas` (it renders on printed agendas), and no
			// other caller has ever set it at insert.
			theme: m.meta?.theme ?? null,
			wordOfTheDay: m.meta?.wordOfTheDay ?? null,
			wodDefinition: m.meta?.wodDefinition ?? null,
			wodExample: m.meta?.wodExample ?? null,
			notes: null,
		})
		.onConflictDoNothing()
		.returning({ id: meetings.id });
	if (!row) return null;
	await generateMeetingSlots(conn, m.clubId, row.id, defs);
	return row.id;
}

/**
 * Give a just-inserted meeting its agenda and its role slots: THE seam every
 * creation path shares (#910), so none of them can forget the club default.
 *
 * With a club default agenda set, the meeting starts on a private copy of it
 * and its slots come from that copy's declared roles
 * (`startMeetingOnClubDefault`). Without one, or when the default has gone
 * since the pointer was read, the meeting is on the standard agenda and its
 * slots come from `defs` — the club's bank, which every caller reads ONCE per
 * batch and passes in, as before.
 *
 * Not self-transactional; run it in the transaction that inserted the meeting.
 */
export async function generateMeetingSlots(
	conn: DbOrTx,
	clubId: string,
	meetingId: string,
	defs: MeetingSlotDefs[],
): Promise<void> {
	const slotDefs =
		(await startMeetingOnClubDefault(conn, clubId, meetingId)) ?? defs;
	const slotRows = generateSlotRows(slotDefs, meetingId);
	if (slotRows.length > 0) {
		const inserted = await conn.insert(roleSlots).values(slotRows).returning({
			id: roleSlots.id,
			roleDefinitionId: roleSlots.roleDefinitionId,
			slotIndex: roleSlots.slotIndex,
		});
		await linkEvaluatorsToSpeakers(conn, inserted, slotDefs);
	}
}

/**
 * Point each freshly-created Evaluator slot at the Speaker slot it evaluates
 * (#512).
 *
 * Pairing is positional here, and safely so: `generateSlotRows` has just emitted
 * `slotIndex` 0..n-1 contiguously per role, in one insert, so Speaker N and
 * Evaluator N genuinely correspond. It stays positional for the rest of the
 * meeting's life: `realignEvaluatorPairs` (slots-logic.ts) re-derives the same
 * correspondence inside the four `slots-logic.ts` mutations that own the paired
 * lineups (add speaker, remove speaker, move speaker, move evaluator). NOT inside
 * `addAgendaRole` / `removeAgendaRole` or `applyTemplateToMeeting`, which can
 * change paired-role slots without realigning. So this write seeds the
 * invariant rather than capturing something the later edits would destroy — the
 * link is still PERSISTED (not inferred on read) so the ~10 readers of
 * `evaluates_slot_id` need no role resolution, and so a meeting predating the
 * positional rule keeps its stored answer until its next edit heals it.
 *
 * Silent no-op when the club defines no evaluator-category role, or when the
 * speaker/evaluator roles cannot be identified: a meeting with unlinked slots is
 * the status quo, not a failure worth aborting a create over.
 */
export async function linkEvaluatorsToSpeakers(
	conn: DbOrTx,
	inserted: { id: string; roleDefinitionId: string; slotIndex: number }[],
	defs: MeetingSlotDefs[],
): Promise<void> {
	let speakerRoleId: string;
	let evaluatorRoleId: string | null;
	try {
		// The SAME set `generateSlotRows` just emitted `inserted` from, never the
		// caller's whole bank. The three creation paths each `select()` every
		// `role_definitions` row for the club, and since #801 that bank holds
		// non-standing roles too — a promoted contest role, or one `addAgendaRole`
		// minted for a single agenda. `pickSpeakerAndEvaluatorRoles` tie-breaks on
		// `sortOrder` and knows nothing about `standing`, so such a row can WIN the
		// pick while holding no slot here, which leaves `speakerByIndex` empty and
		// every evaluator below unlinked. Measured: 2 links become 0 the moment a
		// non-standing `isSpeakerRole` row sits below the club's Speaker.
		({ speakerRoleId, evaluatorRoleId } = pickSpeakerAndEvaluatorRoles(
			defs.filter(generatesSlots),
		));
	} catch {
		return;
	}
	if (!evaluatorRoleId) return;

	const speakerByIndex = new Map(
		inserted
			.filter((s) => s.roleDefinitionId === speakerRoleId)
			.map((s) => [s.slotIndex, s.id]),
	);
	for (const evaluator of inserted) {
		if (evaluator.roleDefinitionId !== evaluatorRoleId) continue;
		const speakerId = speakerByIndex.get(evaluator.slotIndex);
		// An evaluator with no same-index speaker (the club's counts differ) is
		// left unlinked rather than pointed at an arbitrary speaker.
		if (!speakerId) continue;
		await conn
			.update(roleSlots)
			.set({ evaluatesSlotId: speakerId })
			.where(eq(roleSlots.id, evaluator.id));
	}
}
