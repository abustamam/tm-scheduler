// VPE/admin role-template DB logic, split out from the createServerFn wrappers
// in `role-definitions.ts`. These are plain `applyX` / `listX` functions
// (directly integration-testable — the wrappers need the Start runtime). They
// MUST live here, away from the server-fn module, because `role-definitions.ts`
// is imported by the client app shell: the Start compiler strips the
// createServerFn handler bodies (and their `db` imports) from the client
// bundle, but a plain db-touching export sitting in that same module is NOT
// stripped and drags `pg` → `Buffer` into the browser (ReferenceError: Buffer
// is not defined). Keeping the db logic here keeps `pg` server-side. See the
// header of `members-logic.ts` and `server-modules.guard.test.ts`.
import { and, asc, eq, isNotNull, sql } from "drizzle-orm";
import { alias, QueryBuilder } from "drizzle-orm/pg-core";
import { z } from "zod";
import { db } from "#/db";
import {
	meetingTemplateRoles,
	meetingTemplates,
	roleDefinitions,
	roleSlots,
} from "#/db/schema";
import { pairedRoleIds } from "#/lib/meeting-roles";
import { MAX_ROLE_REPEAT_SLOTS } from "#/lib/meeting-template-limits";
import { deriveRoleKey } from "#/lib/role-def-match";
import {
	blankToNull,
	ROLE_GUIDE_NOTES_MAX,
	type RoleGuideNotesPatch,
} from "#/lib/role-guide";
import { isReadableClub } from "./club-readable-logic";
import { isUniqueViolation } from "./pg-errors";
import { syncSlotsForRoleEnabledChange } from "./slots-logic";

/** How many slots reference a role — `listRoleDefinitions`' `withSlotCounts`. */
const slotCount = sql<number>`count(${roleSlots.id})::int`;

/**
 * How many of the club's own PRIVATE per-meeting agendas declare a role —
 * `listRoleDefinitions`' `withAgendaCounts` (#802).
 *
 * A correlated SUBQUERY, not a third leftJoin, and that is load-bearing:
 * joined beside `role_slots`, one role's rows would be the CROSS PRODUCT of its
 * slots and its declarations, so a plain `count()` on either side would report
 * the other side's cardinality back multiplied. Independent of the outer join,
 * `slotCount` above keeps the exact shape and the exact number it had before
 * this existed.
 *
 * BUILT rather than written as a `sql` template, which is also not a style
 * choice. Drizzle omits the table qualifier on an interpolated column whenever
 * the query it is building has a single table — true of three of
 * `listRoleDefinitions`' four branches — so the hand-written version emitted
 * `where "key" = "key" and "club_id" = "club_id"`, which Postgres resolves
 * against the SUBQUERY's own tables: every row matches and the count comes back
 * as every declaration in the table. (The fourth branch joins `role_slots`,
 * qualifies everything, and was correct — so one source produced two different
 * answers depending on a flag it does not read.) A builder carrying its own
 * join qualifies every identifier, including the correlation back out to
 * `role_definitions`, which is the whole point.
 *
 * `role_definitions.key` may be NULL for a bank row minted before #801 wrote
 * keys; `= NULL` is NULL, so such a role counts 0 — correct, since
 * `meeting_template_roles.key` is NOT NULL and no agenda can declare it.
 *
 * Module scope, because every part of it is constant: two table aliases and a
 * query shape. Building it per call would put the cost on the no-session and
 * hover-preloaded readers, which are exactly the callers that never ask for it.
 */
const declarations = alias(meetingTemplateRoles, "decl");
const declaringTemplates = alias(meetingTemplates, "decl_tpl");
const agendaCount = sql<number>`(${new QueryBuilder()
	.select({ n: sql<number>`count(*)::int` })
	.from(declarations)
	.innerJoin(
		declaringTemplates,
		eq(declaringTemplates.id, declarations.templateId),
	)
	.where(
		and(
			eq(declarations.key, roleDefinitions.key),
			eq(declaringTemplates.clubId, roleDefinitions.clubId),
			isNotNull(declaringTemplates.meetingId),
		),
	)})`;

const roleCategory = z.enum([
	"leadership",
	"speaker",
	"evaluator",
	"functionary",
]);

export interface RoleDefinitionRow {
	id: string;
	name: string;
	category: "leadership" | "speaker" | "evaluator" | "functionary";
	defaultCount: number;
	sortOrder: number;
	isSpeakerRole: boolean;
	description: string | null;
	/**
	 * The role's stable identity (#368), for the roles guide's per-role anchor
	 * (#933) — the fragment the guest `confirm` draft links to. Not sensitive:
	 * a snake_case of a role name, the same string every agenda binds on.
	 * `listRoleDefinitions` always sets it; optional so a caller's hand-built
	 * row without one reads as a key-less role (no anchor).
	 */
	key?: string | null;
	/** The "before the meeting" half of the role's guide (#933). NULL when
	 *  the club has written nothing; every surface then falls back to
	 *  `description`. */
	beforeNotes: string | null;
	/** The "during the meeting" half of the role's guide (#933). */
	duringNotes: string | null;
	/** Number of existing slots referencing this role (blocks deletion when > 0).
	 *  `undefined` unless the caller asked for it — computing it costs an
	 *  aggregate join over `role_slots`, which only the admin roles page needs.
	 *  See `listRoleDefinitions`'s `withSlotCounts`. */
	slotCount?: number;
	/** How many of this club's own PRIVATE per-meeting agendas currently declare
	 *  this role (#802) — the number that tells a non-standing role nobody uses
	 *  apart from one carrying three nights' worth of slots.
	 *
	 *  `undefined` unless the caller asked, for the same reason `slotCount` above
	 *  is: see `listRoleDefinitions`'s `withAgendaCounts`.
	 *
	 *  PRIVATE templates only (`meeting_templates.meeting_id IS NOT NULL`), and
	 *  only this club's. `meeting_template_roles` has no `club_id` and the seeded
	 *  contest template is `clubId: null`, so ONE declaration row on a shared or
	 *  global template is a row every club shares — counting it would report the
	 *  same number to every club on earth regardless of what that club has
	 *  actually scheduled. */
	agendaCount?: number;
	/** Whether new meetings generate slots for this role (#368). Disabled roles
	 *  stay in this list — never deleted, never hidden from admin — they just
	 *  stop being offered anywhere a role is filled. */
	enabled: boolean;
	/** Whether this role is part of the club's STANDARD meeting shape (#801).
	 *  False for a role that reached the bank from a template (a contest's Chief
	 *  Judge) or from an agenda's Roles panel: the club owns it, can fill it and
	 *  can attach it to any meeting, but no ordinary meeting generates a slot for
	 *  it. Carried on the row so `/admin/roles` can SAY so — a role listed
	 *  without that mark reads as one the club runs every week. */
	standing: boolean;
}

/** The club's whole role BANK, ordered by sortOrder then name, each annotated
 *  with how many existing slots reference it (so the UI can disable deletion),
 *  whether it's enabled, and whether it is part of the club's standard meeting
 *  shape. By default includes disabled roles (the admin-only listing keeps them
 *  visible/retrievable, #368); pass `onlyEnabled: true` for any surface that
 *  OFFERS a role to be filled — the single tested path both `getPublicClubRoles`
 *  (the printable sheet) and `loadMeetingDetail`'s "+ Add role" picker
 *  (`meetings.ts`) route through, so that rule lives in one place instead of
 *  being re-expressed as a separate filter/query at each call site where it
 *  could drift.
 *
 *  NO `standing` FILTER, for any caller, and that is a decision rather than an
 *  omission (#801). `standing` gates slot AUTO-GENERATION; every caller here is
 *  a LISTING. Filtering would offer zero contest roles on a contest meeting —
 *  the exact failure the old comment at `meetings.ts` recorded — and would hide
 *  every role an officer creates from an agenda until the Roles-panel picker
 *  lands. `/admin/roles` renders the flag instead, so a non-standing role is
 *  visible and marked rather than absent.
 *
 *  `withAgendaCounts` (#802) is the second opt-in aggregate, and it is a
 *  SIBLING of `withSlotCounts` rather than part of it. Both are off by default
 *  for the reason the comment inside records; the grouping on `/admin/roles`
 *  needs to say how many agendas a non-standing role is actually carrying, and
 *  nothing else does.
 *
 *  The `templateId` option is gone with the model it belonged to. It existed
 *  because role identity was per (club, template), so the picker had to name a
 *  template to see a contest's roles at all — and naming one made the club's own
 *  bank invisible, which is the bug #801 fixes. One scope now: the club. */
export async function listRoleDefinitions(
	clubId: string,
	opts?: {
		onlyEnabled?: boolean;
		withSlotCounts?: boolean;
		withAgendaCounts?: boolean;
	},
): Promise<RoleDefinitionRow[]> {
	const where = [eq(roleDefinitions.clubId, clubId)];
	if (opts?.onlyEnabled) where.push(eq(roleDefinitions.enabled, true));

	const base = {
		id: roleDefinitions.id,
		name: roleDefinitions.name,
		category: roleDefinitions.category,
		defaultCount: roleDefinitions.defaultCount,
		sortOrder: roleDefinitions.sortOrder,
		isSpeakerRole: roleDefinitions.isSpeakerRole,
		description: roleDefinitions.description,
		key: roleDefinitions.key,
		beforeNotes: roleDefinitions.beforeNotes,
		duringNotes: roleDefinitions.duringNotes,
		enabled: roleDefinitions.enabled,
		standing: roleDefinitions.standing,
	};
	const order = [
		asc(roleDefinitions.sortOrder),
		asc(roleDefinitions.name),
	] as const;

	// `slotCount` costs a leftJoin + groupBy across `role_slots` — a table that
	// grows with every meeting of EVERY club, not just this one. Only the admin
	// roles page reads it (to block deleting a role already in use), so the
	// aggregate is opt-in. The PUBLIC readers (`getPublicClubRoles`, which now
	// serves both the printed sheet and the roles guide, and the "+ Add role"
	// picker) skip it and stay a plain indexed lookup on `role_definitions_club_idx`
	// — they are reachable unauthenticated and the router preloads on hover
	// (`defaultPreload: "intent"`, `preloadStaleTime: 0`), so a hover would
	// otherwise fire the aggregate.
	//
	// Four spelled-out branches rather than a conditionally-built query. Drizzle
	// types a `.select()` off the object literal it is handed, so a conditional
	// spread makes the row type a union the return annotation then has to
	// launder; and what a caller pays for is exactly the thing worth being able
	// to read off the page.
	if (!opts?.withSlotCounts && !opts?.withAgendaCounts) {
		return db
			.select(base)
			.from(roleDefinitions)
			.where(and(...where))
			.orderBy(...order);
	}

	if (!opts?.withSlotCounts) {
		return db
			.select({ ...base, agendaCount })
			.from(roleDefinitions)
			.where(and(...where))
			.orderBy(...order);
	}

	if (!opts?.withAgendaCounts) {
		return db
			.select({ ...base, slotCount })
			.from(roleDefinitions)
			.leftJoin(roleSlots, eq(roleSlots.roleDefinitionId, roleDefinitions.id))
			.where(and(...where))
			.groupBy(roleDefinitions.id)
			.orderBy(...order);
	}

	return db
		.select({ ...base, slotCount, agendaCount })
		.from(roleDefinitions)
		.leftJoin(roleSlots, eq(roleSlots.roleDefinitionId, roleDefinitions.id))
		.where(and(...where))
		.groupBy(roleDefinitions.id)
		.orderBy(...order);
}

/**
 * PUBLIC (no-session) variant of {@link listRoleDefinitions} — the seam behind
 * `getPublicClubRoles`, which serves both the printable role sheet (#341) and
 * the in-chrome roles guide (#318).
 *
 * Returns `[]` for an archived (or unknown) club (#544). A separate named
 * function rather than an `isPublic` flag on `listRoleDefinitions`, for two
 * reasons: the authed caller (`listClubRoles`) is already archive-gated by
 * `requireClubViewAccess` → `requireMembership`, so putting the check inside the
 * shared function would bill every admin read for a second round trip it does
 * not need; and — as with `loadPublicSeasonGrid` — a named seam is testable,
 * whereas the `createServerFn` handler that used to hold this call is not.
 */
export async function loadPublicClubRoles(
	clubId: string,
): Promise<RoleDefinitionRow[]> {
	if (!(await isReadableClub(clubId))) return [];
	return listRoleDefinitions(clubId, { onlyEnabled: true });
}

// Empty/whitespace-only descriptions collapse to null so a cleared field
// disappears from the agenda rather than persisting a blank string. Applied in
// the logic fns (below) so the behavior holds even when they're called directly
// (integration tests), not just through the schema.
const descriptionField = z.string().nullable().optional();

// The two guide halves (#933). Same blank-is-null rule as `description`, with
// one difference that matters: an ABSENT field (`undefined`) leaves the column
// untouched instead of clearing it. `description` predates any client that
// could omit it; these two arrive on a deploy, and a tab opened before it
// posts the old payload — clearing on absence would wipe a club's guide text
// on that tab's next ordinary save. Only an explicit value (blank → null)
// writes.
const guideNotesField = z
	.string()
	.max(ROLE_GUIDE_NOTES_MAX)
	.nullable()
	.optional();

function guideNotesPatch(input: RoleGuideNotesPatch): RoleGuideNotesPatch {
	const patch: RoleGuideNotesPatch = {};
	if (input.beforeNotes !== undefined) {
		patch.beforeNotes = blankToNull(input.beforeNotes);
	}
	if (input.duringNotes !== undefined) {
		patch.duringNotes = blankToNull(input.duringNotes);
	}
	return patch;
}

// `MAX_ROLE_REPEAT_SLOTS`, not a re-typed literal (#task-10 review): this
// table is also where a template's roles get RESOLVED to
// (`materializeTemplateRoles`), and since #801 there is only one scope — the
// club — so these writers reach a role that arrived from a contest as readily
// as one the club invented. `agenda-template-rows.ts`'s `buildTemplateRows`
// now caps a non-repeating role beat's slot count at render time regardless,
// but a literal `20` here would silently stop tracking that constant the next
// time it changes — exactly the divergence that review went looking for.
const defaultCountField = z.number().int().min(0).max(MAX_ROLE_REPEAT_SLOTS);

export const createRoleSchema = z.object({
	clubId: z.string().uuid(),
	name: z.string().trim().min(1),
	category: roleCategory,
	defaultCount: defaultCountField,
	isSpeakerRole: z.boolean().optional(),
	description: descriptionField,
});
export type CreateRoleInput = z.infer<typeof createRoleSchema>;

/** Append a new custom role to the club's template. New roles sort last (max
 *  sortOrder + 1) and are STANDING — created from club settings, this is a role
 *  the club intends to run. The caller is responsible for the admin
 *  authorization check (see `createClubRole`). Affects only meetings generated
 *  afterwards — existing meetings' slots are untouched.
 *
 *  Writes a `key` since #801, where it wrote none. A NULL key looked harmless
 *  while identity was per (club, template) — `matchesRole` falls back to name
 *  for exactly these rows — but `meeting_template_roles.key` is NOT NULL, so a
 *  club-invented role could never be DECLARED by any agenda: under key binding
 *  it was a role no meeting shape could name. Uniquified against the club's own
 *  keys, which is what `role_definitions_club_key_unique` binds on. */
export async function applyRoleDefinitionCreate(input: CreateRoleInput) {
	const existing = await db
		.select({ key: roleDefinitions.key, sortOrder: roleDefinitions.sortOrder })
		.from(roleDefinitions)
		.where(eq(roleDefinitions.clubId, input.clubId));
	const maxSort = existing.reduce((max, r) => Math.max(max, r.sortOrder), -1);
	const key = deriveRoleKey(
		input.name,
		new Set(existing.flatMap((r) => (r.key == null ? [] : [r.key]))),
	);

	// The read above and this write are not one atomic step, and nothing locks
	// the club — two admins adding the same role name at once both derive the
	// same free key. `role_definitions_club_key_unique` settles it, which is
	// correct; what was wrong is what the LOSER saw. Nothing translated the
	// 23505, so it travelled through `createClubRole` to the roles page's
	// `toast.error(err.message)` and showed an officer the raw
	// `duplicate key value violates unique constraint …`. Caught here, in a
	// sentence that says what to do about it. `materializeTemplateRoles` takes
	// the other route out of the same race (`onConflictDoNothing`) because there
	// the loser wants no row; here the caller is owed one or an explanation.
	let row: { id: string } | undefined;
	try {
		[row] = await db
			.insert(roleDefinitions)
			.values({
				clubId: input.clubId,
				key,
				name: input.name,
				category: input.category,
				defaultCount: input.defaultCount,
				sortOrder: maxSort + 1,
				isSpeakerRole: input.isSpeakerRole ?? false,
				description: blankToNull(input.description),
			})
			.returning({ id: roleDefinitions.id });
	} catch (err) {
		if (isUniqueViolation(err)) {
			throw new Error(
				`Another role using the name "${input.name}" was just added. Try again.`,
			);
		}
		throw err;
	}
	if (!row) throw new Error("Failed to create role.");
	return { id: row.id };
}

export const updateRoleSchema = z.object({
	clubId: z.string().uuid(),
	roleId: z.string().uuid(),
	name: z.string().trim().min(1),
	category: roleCategory,
	defaultCount: defaultCountField,
	isSpeakerRole: z.boolean().optional(),
	description: descriptionField,
	beforeNotes: guideNotesField,
	duringNotes: guideNotesField,
});
export type UpdateRoleInput = z.infer<typeof updateRoleSchema>;

/** Edit an existing role's fields. Editing `defaultCount` only affects FUTURE
 *  generated meetings (via `generateSlotRows`); existing meetings' slots are
 *  unchanged. Description is read at display time, so edits go live everywhere
 *  (before-claim sheet + public shared link) immediately. So are the two guide
 *  halves (#933), which an omitted field leaves as they are — see
 *  `guideNotesPatch`. The caller is
 *  responsible for the admin authorization check (see `updateClubRole`).
 *
 *  Deliberately does NOT touch `enabled` — see `applyRoleDefinitionSetEnabled`
 *  below, a separate narrow action (#368) so a plain field edit here can never
 *  discard an admin's in-progress toggle (or vice versa) under last-write-wins,
 *  and so this function doesn't need to read-before-write to detect a flip. */
export async function applyRoleDefinitionUpdate(input: UpdateRoleInput) {
	return updateRoleDefinitionRow(db, input.clubId, input.roleId, {
		name: input.name,
		category: input.category,
		defaultCount: input.defaultCount,
		isSpeakerRole: input.isSpeakerRole ?? false,
		description: blankToNull(input.description),
		...guideNotesPatch(input),
	});
}

/** The connection a role-bank write runs on: the pool or a transaction. */
type RoleBankConn =
	| typeof db
	| Parameters<Parameters<(typeof db)["transaction"]>[0]>[0];

/**
 * The ONE write that edits a `role_definitions` row, scoped to its club. The
 * app's whole-role edit (`applyRoleDefinitionUpdate`) and the connector's
 * `set_default_speaker_count` (#1766, via `applyRoleDefaultCountSet`) both
 * reach it, so there is no second role-update path to drift. Throws
 * "Role not found." when the id is not this club's.
 */
async function updateRoleDefinitionRow(
	conn: RoleBankConn,
	clubId: string,
	roleId: string,
	set: Partial<typeof roleDefinitions.$inferInsert>,
) {
	const [updated] = await conn
		.update(roleDefinitions)
		.set(set)
		.where(
			and(eq(roleDefinitions.id, roleId), eq(roleDefinitions.clubId, clubId)),
		)
		.returning({ id: roleDefinitions.id });
	if (!updated) throw new Error("Role not found.");
	return { ok: true as const };
}

/**
 * Set ONLY a role's `defaultCount` (#1766), on the caller's connection so it can
 * share a transaction with other writes. Same bound as the whole-role edit
 * (`defaultCountField`); only FUTURE meetings read it.
 */
export async function applyRoleDefaultCountSet(
	conn: RoleBankConn,
	clubId: string,
	roleId: string,
	defaultCount: number,
) {
	return updateRoleDefinitionRow(conn, clubId, roleId, {
		defaultCount: defaultCountField.parse(defaultCount),
	});
}

export const setRoleEnabledSchema = z.object({
	clubId: z.string().uuid(),
	roleId: z.string().uuid(),
	enabled: z.boolean(),
});
/** The actor is NOT on the wire (#396): `setClubRoleEnabled` gates on the club
 *  admin role and credits the membership that guard resolved from the session. */
export type SetRoleEnabledInput = z.infer<typeof setRoleEnabledSchema> & {
	actorMemberId: string | null;
};

/** Toggle a role's `enabled` flag (#368) — a narrow action, separate from
 *  `applyRoleDefinitionUpdate`, that posts only `{ clubId, roleId, enabled }`
 *  rather than a whole-row snapshot taken from a loader. A whole-row toggle
 *  would silently discard any unsaved edits typed into the same card and
 *  last-write-wins against a concurrent admin editing other fields; this can't,
 *  since it never writes name/category/defaultCount/etc.
 *
 *  A club can't delete a standard role once any meeting has used it
 *  (`role_slots.role_definition_id` is ON DELETE RESTRICT) — `enabled` is the
 *  lever instead. Writing the flag runs `syncSlotsForRoleEnabledChange`:
 *  disabling drops the role's open, unclaimed slots from future, non-cancelled
 *  meetings (never a claimed one); enabling backfills them back in (skipped for
 *  the paired Speaker/Evaluator roles — see that function's docstring).
 *
 *  This is an IDEMPOTENT RECONCILE, not a flip-detecting no-op: setting the flag
 *  to the value it already holds still runs the slot sync. That is deliberate.
 *  The flag UPDATE and the slot sync are separate statements, so a sync that
 *  throws (a deadlock against the PUBLIC, no-auth `claimSlot`, a connection
 *  blip, a large `meetingIds` set) leaves the flag persisted and the slots
 *  unsynced — the role reads Disabled in the admin UI, is hidden from the
 *  "+ Add role" picker and the public role sheet, yet every future meeting still
 *  carries its open slot, still printed on the agenda and still claimable by a
 *  guest. Short-circuiting on `enabled` already matching made retrying the same
 *  action do nothing, so the only escape from that state was Enable → Disable.
 *  Re-running the action now repairs it. The cost is that a redundant toggle
 *  does real (harmless, presence-based) slot work; it reports what it actually
 *  did, so the toast stays honest.
 *
 *  Returns `keptClaimedMeetings` (upcoming meetings that still have the role
 *  assigned to someone, disable-only) and `meetingsChanged` (upcoming meetings
 *  that actually gained/lost a slot) so the caller can build an informative
 *  toast either way instead of discarding what the slot sync already computed.
 *  Both are 0 when the slots already agree with the flag. */
export async function applyRoleDefinitionSetEnabled(
	input: SetRoleEnabledInput,
) {
	// Read for the sync's inputs (and to reject a role that isn't this club's) —
	// NOT to detect a flip: the reconcile runs either way, see above.
	const [current] = await db
		.select({
			name: roleDefinitions.name,
			defaultCount: roleDefinitions.defaultCount,
			// #801. Enabling a NON-standing role must backfill nothing — see
			// `syncSlotsForRoleEnabledChange`'s `standing` param. Read here rather
			// than there so the sync stays a pure function of what it is handed.
			standing: roleDefinitions.standing,
		})
		.from(roleDefinitions)
		.where(
			and(
				eq(roleDefinitions.id, input.roleId),
				eq(roleDefinitions.clubId, input.clubId),
			),
		)
		.limit(1);
	if (!current) throw new Error("Role not found.");

	/**
	 * The Speaker role and its paired Evaluator cannot be disabled (#512).
	 *
	 * They are not optional the way the `enabled` flag's other subjects are: a
	 * meeting without prepared speeches is not a meeting, and the run of show
	 * hangs beats off them — speeches, best-speaker voting, evaluations,
	 * best-evaluator voting. A club running one meeting without speeches
	 * expresses that per meeting, with zero speaker slots, not by turning the
	 * role off club-wide.
	 *
	 * The rest of the app already treats this pair as special and off-limits to
	 * generic controls: `applyAddRoleSlot` and `applyRemoveRoleSlot` both refuse
	 * them outright ("Remove speakers with the speaker controls") because they
	 * belong to the dedicated +/− buttons. This toggle was the one remaining way
	 * to mutate their slots without going through those buttons — an
	 * inconsistency, not a capability.
	 *
	 * And it orphaned pairings. Disabling Speaker sends `removeOpenRoleSlots` to
	 * delete every open speaker slot for one `role_definition_id`, touching no
	 * other role, so every evaluator linked to one of them has its
	 * `evaluates_slot_id` silently nulled by the FK and is left evaluating
	 * nobody. That is the same defect `applyRemoveSpeakerSlot` was just fixed
	 * for, reached by a different path.
	 *
	 * Only DISABLING is blocked. Re-enabling stays allowed so a club that turned
	 * one off before this existed can put it back.
	 */
	if (!input.enabled) {
		// STANDING rows only (#801). `pickSpeakerAndEvaluatorRoles` takes the
		// lowest-`sortOrder` speaker role, and the bank now also holds roles that
		// arrived from a template — a contest's Contestant is `isSpeakerRole` with
		// the template's own sort order. Over the whole bank it could become "the
		// club's speaker role" and let the real Speaker be disabled, which is the
		// orphaned-pairing failure this guard exists to prevent, reached from the
		// other side.
		const defs = await db
			.select({
				id: roleDefinitions.id,
				category: roleDefinitions.category,
				defaultCount: roleDefinitions.defaultCount,
				sortOrder: roleDefinitions.sortOrder,
				isSpeakerRole: roleDefinitions.isSpeakerRole,
			})
			.from(roleDefinitions)
			.where(
				and(
					eq(roleDefinitions.clubId, input.clubId),
					eq(roleDefinitions.standing, true),
				),
			);
		if (pairedRoleIds(defs).has(input.roleId)) {
			throw new Error(
				`${current.name} can't be disabled — every meeting needs speakers and their evaluators. ` +
					`Set its count to 0 on a meeting instead.`,
			);
		}
	}

	const syncInput = {
		clubId: input.clubId,
		roleDefinitionId: input.roleId,
		roleName: current.name,
		defaultCount: current.defaultCount,
		enabled: input.enabled,
		standing: current.standing,
		actorMemberId: input.actorMemberId,
	};
	const setFlag = (
		conn: typeof db | Parameters<Parameters<(typeof db)["transaction"]>[0]>[0],
	) =>
		conn
			.update(roleDefinitions)
			.set({ enabled: input.enabled })
			.where(
				and(
					eq(roleDefinitions.id, input.roleId),
					eq(roleDefinitions.clubId, input.clubId),
				),
			);

	let result: Awaited<ReturnType<typeof syncSlotsForRoleEnabledChange>>;
	if (input.enabled) {
		// Backfill can refuse a completed meeting. Keep the flag and slots atomic,
		// taking meeting locks before the role-row UPDATE, like conversion does.
		result = await db.transaction(async (tx) => {
			const synced = await syncSlotsForRoleEnabledChange(syncInput, tx);
			await setFlag(tx);
			return synced;
		});
	} else {
		await setFlag(db);
		result = await syncSlotsForRoleEnabledChange(syncInput);
	}
	return {
		ok: true as const,
		keptClaimedMeetings: result.keptClaimedMeetings,
		meetingsChanged: result.meetingsChanged,
	};
}

export const reorderRolesSchema = z.object({
	clubId: z.string().uuid(),
	// The full set of role ids in the desired order.
	orderedIds: z.array(z.string().uuid()).min(1),
});
export type ReorderRolesInput = z.infer<typeof reorderRolesSchema>;

/** Persist a new role ordering by assigning sortOrder = array index. Rejects the
 *  request unless `orderedIds` is exactly the club's current role id set (so a
 *  stale client can't drop or smuggle in a row). New sortOrders are honored
 *  wherever roles are listed and generated. */
export async function applyRoleDefinitionReorder(input: ReorderRolesInput) {
	const existing = await db
		.select({ id: roleDefinitions.id })
		.from(roleDefinitions)
		.where(eq(roleDefinitions.clubId, input.clubId));
	const existingIds = new Set(existing.map((r) => r.id));
	const orderedSet = new Set(input.orderedIds);
	if (
		existingIds.size !== orderedSet.size ||
		input.orderedIds.some((id) => !existingIds.has(id))
	) {
		throw new Error("Role ordering is out of date — reload and try again.");
	}

	await db.transaction(async (tx) => {
		for (let i = 0; i < input.orderedIds.length; i++) {
			await tx
				.update(roleDefinitions)
				.set({ sortOrder: i })
				.where(
					and(
						eq(roleDefinitions.id, input.orderedIds[i]),
						eq(roleDefinitions.clubId, input.clubId),
					),
				);
		}
	});
	return { ok: true as const };
}

export const deleteRoleSchema = z.object({
	clubId: z.string().uuid(),
	roleId: z.string().uuid(),
});
export type DeleteRoleInput = z.infer<typeof deleteRoleSchema>;

/** Delete a custom role. BLOCKED with a clear message when the role is
 *  referenced by any existing meeting's slots — we never cascade-delete
 *  historical slots (the FK is onDelete: "restrict" as a backstop). The caller
 *  is responsible for the admin authorization check (see `deleteClubRole`). */
export async function applyRoleDefinitionDelete(input: DeleteRoleInput) {
	const [role] = await db
		.select({ id: roleDefinitions.id })
		.from(roleDefinitions)
		.where(
			and(
				eq(roleDefinitions.id, input.roleId),
				eq(roleDefinitions.clubId, input.clubId),
			),
		)
		.limit(1);
	if (!role) throw new Error("Role not found.");

	const [{ count }] = await db
		.select({ count: sql<number>`count(*)::int` })
		.from(roleSlots)
		.where(eq(roleSlots.roleDefinitionId, input.roleId));
	if (count > 0) {
		throw new Error(
			"This role is used by existing meetings and can't be deleted. " +
				"Disable it instead — future meetings stop offering it, its history " +
				"stays intact, and you can turn it back on later.",
		);
	}

	await db
		.delete(roleDefinitions)
		.where(
			and(
				eq(roleDefinitions.id, input.roleId),
				eq(roleDefinitions.clubId, input.clubId),
			),
		);
	return { ok: true as const };
}
