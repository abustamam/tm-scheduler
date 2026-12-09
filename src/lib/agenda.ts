import { GUEST_KIND_LABELS } from "./guest-profile";
import { listRoles } from "./list-roles";

/** A role definition's shape needed to generate slots. */
export type SlotGenInput = {
	id: string;
	defaultCount: number;
	enabled: boolean;
	/** `role_definitions.standing` (#801) — is this role part of the club's
	 *  STANDARD meeting shape? A promoted contest role sits in the same bank as
	 *  the club's Timer and must never auto-generate onto an ordinary meeting.
	 *
	 *  OPTIONAL, and absent means standing, for one reason and against one risk.
	 *  The reason: the three meeting-creation paths (`meetings-logic`,
	 *  `batch-meetings-logic`, `schedule-topup-logic`) each `select()` the whole
	 *  `role_definitions` row, so they carry the real column and the gate is
	 *  closed by DATA, not by this default. The risk it accepts is a future
	 *  hand-built projection that omits the column and silently reads as
	 *  standing — which is what `template-role-leak.integration.test.ts` measures
	 *  end-to-end rather than by grepping for the field.
	 *
	 *  A caller that is ATTACHING a role on purpose (`addAgendaRole`, and
	 *  `resolveMeetingRoleDefs`'s declaration arm) passes `standing: true`
	 *  explicitly: a declaration outranks the bank's flags, and saying so at the
	 *  call site is what keeps that rule readable. */
	standing?: boolean;
};

/** Whether a definition AUTO-GENERATES slots: standing (absent means standing,
 *  see `SlotGenInput.standing`) and enabled.
 *
 *  Exported because `generateSlotRows` is not the only caller that has to ask.
 *  `linkEvaluatorsToSpeakers` pairs the slots this predicate's answer produced,
 *  so it must derive the speaker/evaluator pair from the SAME set. Deriving it
 *  from the club's whole bank instead is a silent regression (#801): the bank
 *  now holds non-standing roles, `pickSpeakerAndEvaluatorRoles` tie-breaks on
 *  `sortOrder`, and `addAgendaRole` mints at a TEMPLATE-LOCAL sort order — a
 *  0-based index (`materialiseForMeeting`) that lands around 17, under the
 *  club's Speaker at 30. So a minted speaker-flagged role wins the pick, holds
 *  no slots, and every evaluator on every meeting created afterwards is left
 *  unlinked. One predicate, both callers, so the two cannot drift. */
export function generatesSlots(def: SlotGenInput): boolean {
	return (def.standing ?? true) && def.enabled;
}

/** Generate one slot row per (definition × defaultCount), 0-based slotIndex.
 *  Definitions with `enabled: false` (#368 — a club's "skeleton crew" roles it
 *  has turned off) are skipped entirely: no slots are generated for them, but
 *  the definition row itself is untouched (disable, not delete — delete is
 *  blocked by `role_slots.role_definition_id`'s ON DELETE RESTRICT once any
 *  meeting has used the role).
 *
 *  So are definitions with `standing: false` (#801 — a role that lives in the
 *  club's bank but is not part of its standard meeting shape, e.g. a contest's
 *  Chief Judge). This filter is UNCONDITIONAL and the function stays a dumb
 *  filter over the flags it is handed: it has no meeting context and cannot
 *  tell a templated meeting from a standard one. A templated meeting's declared
 *  roles get through because `resolveMeetingRoleDefs` synthesizes
 *  `standing: true` on a declaration-resolved row — the declaration is the
 *  authority there, and that seam is where the distinction can be made. */
export function generateSlotRows(
	defs: SlotGenInput[],
	meetingId: string,
): { meetingId: string; roleDefinitionId: string; slotIndex: number }[] {
	return defs.filter(generatesSlots).flatMap((def) =>
		Array.from({ length: def.defaultCount }, (_, i) => ({
			meetingId,
			roleDefinitionId: def.id,
			slotIndex: i,
		})),
	);
}

/** Build the count of slots per role name (for numbering repeated roles). */
export function buildRoleCounts<T extends { roleName: string }>(
	slots: T[],
): Record<string, number> {
	return slots.reduce<Record<string, number>>((acc, s) => {
		acc[s.roleName] = (acc[s.roleName] ?? 0) + 1;
		return acc;
	}, {});
}

/** "Speaker 1" when a role repeats, otherwise just "Speaker" — and never
 *  numbered for an UNORDERED role (#624; `role_definitions.slots_unordered` in
 *  `schema.ts` says why). The flag is optional on the slot shape: callers that
 *  omit it keep numbering exactly as before. */
export function slotLabel(
	slot: { roleName: string; slotIndex: number; slotsUnordered?: boolean },
	roleCounts: Record<string, number>,
): string {
	if (slot.slotsUnordered) return slot.roleName;
	return roleCounts[slot.roleName] > 1
		? `${slot.roleName} ${slot.slotIndex + 1}`
		: slot.roleName;
}

/** The name a CONTROL on this slot is announced with: `slotLabel`, plus the
 *  holder's name for an unordered role (#624). Once "Contestant 1..4" all read
 *  "Contestant", four identical "Move Contestant up" buttons are
 *  indistinguishable to someone browsing by control — the number used to do
 *  that job, so the name takes it over. An ordered role keeps its number and
 *  needs nothing appended; an OPEN unordered slot has no name to append. */
export function slotAccessibleLabel(
	slot: {
		roleName: string;
		slotIndex: number;
		slotsUnordered?: boolean;
		assigneeName?: string | null;
	},
	roleCounts: Record<string, number>,
): string {
	const label = slotLabel(slot, roleCounts);
	return slot.slotsUnordered && slot.assigneeName
		? `${label} (${slot.assigneeName})`
		: label;
}

/** How an unfilled place reads in PROSE — the run of show, a multi-holder row
 *  and a collapsed roster entry all use this one string, so a partly-staffed
 *  role reads the same on every part of the sheet. Defined here rather than in
 *  `agenda-runsheet.ts` (which re-exports it) because that module imports from
 *  this one and the roster builder below needs it too. */
export const OPEN_LABEL = "— open —";

/** One row of the "Meeting Roles" roster (name null → open/unfilled). */
export type RosterEntry = {
	label: string;
	name: string | null;
	/** Set only on the ONE entry an unordered role collapses into (#624): how
	 *  many people `name` joins, open places not counted. Two or more is the
	 *  print layout's cue to give the entry a full row of the grid. */
	holderCount?: number;
	/** The same people `name` joins, UNJOINED — the layout input. A seven-name
	 *  prose list wrapped mid-sentence across the sheet and read as a paragraph,
	 *  so the print roster lays these out two to a row instead. Data beside the
	 *  prose for the same reason `AgendaRow.holders` is (#463): a joined string
	 *  forces one presentation on every layout and cannot be split back apart,
	 *  since a club's role names and the guest marker both contain the
	 *  separators a parser would key on. */
	holders?: string[];
	/** True when a holder this entry names is a visiting Toastmaster (#1164), so
	 *  the sheet that prints it owes the reader the (V) key. Carried from the
	 *  slot, never read back off `name`. Absent (not `false`) otherwise. */
	visiting?: true;
	/** Set only on the FIRST entry of the interleaved speaker/evaluator block
	 *  (`buildRosterEntries`). The grid starts a fresh row there when the entry
	 *  would otherwise land in the right column, so every Speaker N sits in the
	 *  left column beside its Evaluator N. */
	pairBlockStart?: true;
	/** A blank cell that holds a column position in the speaker/evaluator block
	 *  (#1684): the speaker whose evaluator is present is missing, or the
	 *  evaluator of a speaker that has one after it. No label, no name, no
	 *  "open": the print draws an aria-hidden empty cell. */
	spacer?: true;
};

/** Subtle marker appended to a guest assignee's name everywhere it renders
 *  (#151), e.g. "Ben Carter · Guest". It is the label of the `visitor` kind
 *  (#1208: "Visitor" and "Guest" are one word), so the two cannot drift. */
export const GUEST_MARKER = GUEST_KIND_LABELS.visitor;

/** The short marker a visiting Toastmaster carries on every agenda surface
 *  (#1164): "Jane Doe (V)". Any other guest keeps "· Guest". The home club is
 *  deliberately not on the agenda (it stays in the minutes guest list). */
export const VISITING_TOASTMASTER_MARKER = "(V)";

/** The one-line key for `VISITING_TOASTMASTER_MARKER`, shown only on a sheet,
 *  slide or screen that actually shows a (V). */
export const VISITING_TOASTMASTER_LEGEND = "(V) Visiting Toastmaster";

/** Format an assignee's display name. A member reads as the bare name; a
 *  visiting Toastmaster as `Name (V)`; any other guest as `Name · Guest`.
 *  Null name → null (caller shows "open"). `isVisitingToastmaster` only matters
 *  for a guest, so a member row can never carry the marker (#1164). */
export function assigneeDisplayName(
	name: string | null,
	isGuest?: boolean,
	isVisitingToastmaster?: boolean,
): string | null {
	if (!name) return null;
	if (!isGuest) return name;
	return isVisitingToastmaster
		? `${name} ${VISITING_TOASTMASTER_MARKER}`
		: `${name} · ${GUEST_MARKER}`;
}

/** The three slot fields that decide how an assignee is named. Every surface
 *  that holds a slot reads them through `slotAssigneeDisplay` / `isVisitingSlot`
 *  rather than passing the triple by hand (#1164). */
export type AssigneeFields = {
	assigneeName: string | null;
	/** True when the assignee is a non-member guest (#151) — renders "· Guest". */
	assigneeIsGuest?: boolean;
	/** True when that guest is a visiting Toastmaster (#1164) — renders "(V)". */
	assigneeIsVisitingToastmaster?: boolean;
};

/** A slot's rendered assignee name, or null when it has none. */
export function slotAssigneeDisplay(slot: AssigneeFields): string | null {
	return assigneeDisplayName(
		slot.assigneeName,
		slot.assigneeIsGuest,
		slot.assigneeIsVisitingToastmaster,
	);
}

/**
 * Whether this slot renders as "Name (V)": a NAMED guest who is a visiting
 * Toastmaster. This is what every (V) legend is decided from (#1164) — the
 * slot, never the rendered text, because a speech title, a theme or a member's
 * own name can all end in " (V)" without anyone being a visiting Toastmaster.
 * It is exactly the condition under which `assigneeDisplayName` appends the
 * marker, so a legend can never be asked for by a name that does not show one.
 */
export function isVisitingSlot(slot: AssigneeFields): boolean {
	return (
		!!slot.assigneeName &&
		slot.assigneeIsGuest === true &&
		slot.assigneeIsVisitingToastmaster === true
	);
}

/** Minimal slot shape needed to order the meeting-roles roster. */
export type RosterSlot = AssigneeFields & {
	roleName: string;
	slotIndex: number;
	category: "leadership" | "speaker" | "evaluator" | "functionary";
	isSpeakerRole: boolean;
	/** See `role_definitions.slots_unordered` (#624). The roster collapses such
	 *  a role into one entry naming every holder; callers that omit the flag get
	 *  one numbered entry per slot, as before. */
	slotsUnordered?: boolean;
	/** The slot's own id and the speaker slot an evaluator evaluates
	 *  (`role_slots.evaluates_slot_id`). When present, the roster pairs by the
	 *  link (#1684); fixtures without them fall back to `slotIndex`. */
	id?: string;
	evaluatesSlotId?: string | null;
	/** Groups an unordered role's slots by DEFINITION when present, so an
	 *  ordered role that happens to share the name is not absorbed into the
	 *  collapsed entry. Fixtures without ids fall back to the name. */
	roleDefinitionId?: string;
};

/**
 * The single roster entry an UNORDERED role collapses into (#624): its bare
 * name and the people who hold it, both joined (`name`) and unjoined
 * (`holders`, which is what the sheet lays out in columns).
 *
 * NO open placeholder, unlike the multi-holder rows `agenda-template-rows.ts`
 * builds. There, one "— open —" is kept because an unstaffed Ballot Counter is
 * a job somebody still has to be recruited into. A contest is not staffed, it
 * is ENTERED: an unclaimed contestant place just means one fewer entrant, and a
 * placeholder trailing the speaking list reads as a gap someone ought to close.
 * The floor that rule exists to protect still holds — a role NOBODY holds
 * returns a null name and prints as open, so the row never silently vanishes.
 */
function collapsedRosterEntry(
	roleName: string,
	group: readonly RosterSlot[],
): RosterEntry {
	const names = group
		.map((g) => slotAssigneeDisplay(g))
		.filter((n): n is string => n != null);
	if (names.length === 0)
		return { label: roleName, name: null, holderCount: 0 };
	return {
		label: roleName,
		name: listRoles(names),
		holders: names,
		holderCount: names.length,
		...(group.some(isVisitingSlot) ? { visiting: true as const } : {}),
	};
}

/**
 * Order the meeting-roles roster so each speaker sits beside its paired
 * evaluator in the two-column print layout. Speakers and the paired evaluator
 * role are interleaved [Speaker 1, Evaluator 1, Speaker 2, Evaluator 2, …] in
 * place of the speaker block; every other role keeps its original position.
 *
 * The paired evaluator is the evaluator-category role with the most slots (tie
 * → first seen), matching the `pickSpeakerAndEvaluatorRoles` heuristic. In the
 * standard template that is "Evaluator" (3) uncontested, since General Evaluator
 * is a leadership role; the count tie-break still guards clubs that categorize
 * their GE as an evaluator. When there is no speaker or no such evaluator, the
 * roster is returned in its original order.
 *
 * The roles before the speaker block need not fill whole rows: the first
 * interleaved entry carries `pairBlockStart`, and `rosterGridPositions` breaks
 * to a new row there when it would land in the right column (leaving one empty
 * cell). Every pair then starts in the left column and shares a row, however
 * many roles precede the speakers.
 *
 * An UNORDERED role (#624) is one entry, not one per slot: it is collapsed
 * FIRST, carried by its first slot so it keeps the role's position, and the
 * pairing pass below never sees the role's other slots. Grouping is by role
 * DEFINITION where the slot carries one (the loaders do), by name otherwise,
 * and only ever gathers unordered slots — an ordered role sharing the name
 * keeps its own numbered entries. If a collapsed entry lands on either side of
 * the speaker/evaluator pairing, the roster keeps its original order instead:
 * pairing puts ONE speaker beside the ONE evaluator who evaluates them, and a
 * collapsed entry is a single item standing for the whole role — there is no
 * per-speaker partner to sit beside, however many holders it names (with two
 * or more it also takes the full row, so there is no shared row either).
 */
export function buildRosterEntries<T extends RosterSlot>(
	slots: T[],
): RosterEntry[] {
	const roleCounts = buildRoleCounts(slots);
	const groupKey = (s: RosterSlot) => s.roleDefinitionId ?? s.roleName;
	const items: { slot: T; entry: RosterEntry }[] = [];
	const collapsed = new Set<string>();
	for (const s of slots) {
		if (!s.slotsUnordered) {
			items.push({
				slot: s,
				entry: {
					label: slotLabel(s, roleCounts),
					name: slotAssigneeDisplay(s),
					...(isVisitingSlot(s) ? { visiting: true as const } : {}),
				},
			});
			continue;
		}
		const key = groupKey(s);
		if (collapsed.has(key)) continue;
		collapsed.add(key);
		items.push({
			slot: s,
			entry: collapsedRosterEntry(
				s.roleName,
				slots.filter((g) => g.slotsUnordered && groupKey(g) === key),
			),
		});
	}

	// Paired evaluator = evaluator-category role with the most slots.
	const evalCounts = new Map<string, number>();
	for (const s of slots) {
		if (s.category === "evaluator") {
			evalCounts.set(s.roleName, (evalCounts.get(s.roleName) ?? 0) + 1);
		}
	}
	let pairedEvalName: string | null = null;
	let bestCount = 0;
	for (const [name, count] of evalCounts) {
		if (count > bestCount) {
			bestCount = count;
			pairedEvalName = name;
		}
	}

	const speakers = items.filter((it) => it.slot.isSpeakerRole);
	const evaluators = pairedEvalName
		? items.filter((it) => it.slot.roleName === pairedEvalName)
		: [];
	// Any collapsed entry, not only a wide one: with 0 or 1 holders it still
	// stands for the whole role, so there is still no per-speaker partner.
	const collapsedSide = [...speakers, ...evaluators].some(
		(it) => it.entry.holderCount !== undefined,
	);
	if (speakers.length === 0 || evaluators.length === 0 || collapsedSide) {
		return items.map((it) => it.entry);
	}

	const spacer = (): RosterEntry => ({ label: "", name: null, spacer: true });
	// Pair by the slot's own link, then its own number (#1684). An evaluator
	// sits beside the speaker its `evaluatesSlotId` names; one without a usable
	// link pairs by `slotIndex`, so an Evaluator 2 whose Speaker 1 was deleted
	// still sits beside Speaker 2's number. List position is the LAST resort,
	// only when the speakers' numbers are not unique (two speaker roles both
	// number from 0), because then the number cannot name a partner.
	type Pair = { sp?: RosterEntry; ev?: RosterEntry; key: number };
	const pairs: (Pair & { spId?: string })[] = speakers.map((it) => ({
		sp: it.entry,
		spId: it.slot.id,
		key: it.slot.slotIndex,
	}));
	const numbersUnique =
		new Set(speakers.map((x) => x.slot.slotIndex)).size === speakers.length;
	const unlinked: typeof evaluators = [];
	for (const it of evaluators) {
		const target = it.slot.evaluatesSlotId
			? pairs.find((p) => p.spId === it.slot.evaluatesSlotId && !p.ev)
			: undefined;
		if (target) target.ev = it.entry;
		else unlinked.push(it);
	}
	for (const it of unlinked) {
		const target = numbersUnique
			? pairs.find((p) => !p.ev && p.key === it.slot.slotIndex)
			: pairs.find((p) => !p.ev);
		if (target) target.ev = it.entry;
		else pairs.push({ ev: it.entry, key: it.slot.slotIndex });
	}
	if (numbersUnique) pairs.sort((a, b) => a.key - b.key);
	// A missing speaker gets a left-column spacer, and a missing evaluator one
	// in the right column when anything follows the block (in the roster, not
	// just in the pairs): a role after a trailing speaker-only pair would
	// otherwise land beside that speaker and read as its evaluator.
	const inBlock = (it: (typeof items)[number]) =>
		it.slot.isSpeakerRole || it.slot.roleName === pairedEvalName;
	const followed = items
		.slice(items.findIndex(inBlock))
		.some((it) => !inBlock(it));
	const interleaved: RosterEntry[] = [];
	pairs.forEach((p, i) => {
		const last = i === pairs.length - 1;
		if (p.sp) interleaved.push(p.sp);
		else if (p.ev) interleaved.push(spacer());
		if (p.ev) interleaved.push(p.ev);
		else if (!last || followed) interleaved.push(spacer());
	});
	// Copy, not mutate: the entry object is also what the early returns hand out.
	interleaved[0] = { ...interleaved[0], pairBlockStart: true };

	// Emit the interleaved block where the speaker block starts; drop the
	// speaker and paired-evaluator slots from their original spots.
	const result: RosterEntry[] = [];
	let emitted = false;
	for (const it of items) {
		if (it.slot.isSpeakerRole || it.slot.roleName === pairedEvalName) {
			if (!emitted) {
				result.push(...interleaved);
				emitted = true;
			}
			continue;
		}
		result.push(it.entry);
	}
	return result;
}

/** Where one roster entry lands in the two-column "Meeting Roles" grid. */
export type RosterGridPosition = {
	row: number;
	col: 0 | 1;
	wide: boolean;
	/** Nothing renders BELOW this cell in its column, so the boxed variant's
	 *  frame is what closes it and it draws no bottom rule of its own. Not the
	 *  same as "in the last row": an odd roster's final row holds one cell, and
	 *  the cell above the empty half has nothing under it either. Getting that
	 *  wrong hangs a rule inside the frame on every club's ordinary agenda, not
	 *  just a contest's — the roster has an odd entry count more often than not. */
	lastInColumn: boolean;
	/** Present when the grid's right cell BESIDE the previous entry is left
	 *  empty because this entry starts the speaker/evaluator pair block on a
	 *  fresh row. The print renders a real spacer cell there (same rule and tint
	 *  as any right-column cell, so the row's bottom rule and the boxed variant's
	 *  tinted column do not stop halfway); its own `lastInColumn` is the same
	 *  question as for an entry. One source of truth: the placement below. */
	gapBefore?: { lastInColumn: boolean };
};

/**
 * Lay the roster into its two-column grid. An entry naming several people
 * (#624) takes a whole row — half a column cannot hold four surnames legibly —
 * and starts a fresh row when the left cell is already taken; everything else
 * fills left, then right. The print layout needs this to know which COLUMN an
 * entry occupies (the boxed variant tints the right one) and which cells have
 * nothing beneath them (`lastInColumn` — those draw no bottom rule, the frame
 * closes them): "odd index" and "the last two entries" stopped meaning those
 * things the moment a cell could span. An entry marked `pairBlockStart` also
 * starts a fresh row from the right column, leaving that row's right cell
 * empty (reported as `gapBefore`). A collapsed entry with one holder, or
 * none, is an ordinary cell — "Faisal Ali and — open —" fits half a row.
 */
export function rosterGridPositions(
	entries: readonly { holderCount?: number; pairBlockStart?: true }[],
): RosterGridPosition[] {
	const placed: Omit<RosterGridPosition, "lastInColumn" | "gapBefore">[] = [];
	const gaps = new Set<number>();
	let row = 0;
	let col: 0 | 1 = 0;
	for (const e of entries) {
		// The paired speaker/evaluator block must start in the left column, or
		// every pair straddles a row. Same row break a wide entry makes.
		if (e.pairBlockStart && col === 1) {
			gaps.add(placed.length);
			row++;
			col = 0;
		}
		if ((e.holderCount ?? 0) > 1) {
			if (col === 1) {
				row++;
				col = 0;
			}
			placed.push({ row, col: 0, wide: true });
			row++;
			continue;
		}
		placed.push({ row, col, wide: false });
		if (col === 0) {
			col = 1;
		} else {
			col = 0;
			row++;
		}
	}
	// A later WIDE entry sits under both columns, so it covers either one.
	return placed.map((p, i) => ({
		...p,
		lastInColumn: !placed
			.slice(i + 1)
			.some((later) => later.wide || later.col === p.col),
		...(gaps.has(i)
			? {
					gapBefore: {
						// The gap is a right-column cell sitting just above entry i.
						lastInColumn: !placed
							.slice(i)
							.some((later) => later.wide || later.col === 1),
					},
				}
			: {}),
	}));
}

type EvaluatorRow = {
	id: string;
	evaluatesSlotId: string | null;
	assigneeName: string | null;
	holderPreferredName?: string | null;
	speechTitle: string | null;
	projectName?: string | null;
};

/** Attach `evaluates` (the speaker slot this row evaluates) by id lookup. */
export function resolveEvaluatorLinks<T extends EvaluatorRow>(
	rows: T[],
): (T & {
	evaluates: {
		slotId: string;
		speakerName: string | null;
		speakerPreferredName: string | null;
		speechTitle: string | null;
		projectName: string | null;
	} | null;
})[] {
	const bySlotId = new Map(rows.map((r) => [r.id, r]));
	return rows.map((r) => {
		const target = r.evaluatesSlotId
			? bySlotId.get(r.evaluatesSlotId)
			: undefined;
		return {
			...r,
			evaluates: target
				? {
						slotId: target.id,
						speakerName: target.assigneeName,
						speakerPreferredName: target.holderPreferredName ?? null,
						speechTitle: target.speechTitle,
						projectName: target.projectName ?? null,
					}
				: null,
		};
	});
}

const STOPWORDS = new Set(["of", "the", "and", "a", "an", "to"]);

/**
 * Clean short codes for common single-word Toastmasters roles. These read as
 * intentional abbreviations rather than mid-word truncations. Roles not listed
 * fall back to the general consonant rule in `singleWordAbbrev`.
 */
const SINGLE_WORD_CODES = new Map<string, string>([
	["speaker", "SP"],
	["timer", "TMR"],
	["evaluator", "EV"],
	["grammarian", "GRM"],
]);

/**
 * Short code for a single word: an uppercase initial followed by its next
 * consonants (vowels dropped), capped at 3 chars. Yields readable codes like
 * "Timer" → TMR, "Grammarian" → GRM, "Wordmaster" → WRD. A small set of common
 * roles (see `SINGLE_WORD_CODES`) is special-cased for the cleanest result.
 */
function singleWordAbbrev(w: string): string {
	const special = SINGLE_WORD_CODES.get(w.toLowerCase());
	if (special) return special;
	const upper = w.toUpperCase();
	const consonants = upper.slice(1).replace(/[AEIOU]/g, "");
	return (upper[0] + consonants).slice(0, 3);
}

/** Deterministic base abbreviation for a role name. */
export function roleAbbrev(name: string): string {
	const words = name
		.split(/[^A-Za-z]+/)
		.filter((w) => w.length > 0 && !STOPWORDS.has(w.toLowerCase()));
	// CODE POINTS, not UTF-16 code units. `name.slice(0, 4)` on a name with no
	// ASCII letters can cut a surrogate pair in half: `roleAbbrev("①🎤🎤")`
	// returned `"①🎤\ud83c"`, a lone high surrogate, which renders as a
	// replacement glyph on the attendance rail's badge and makes
	// `encodeURIComponent` throw `URIError: URI malformed` for any consumer that
	// builds a URL out of it. The cap is still four.
	if (words.length === 0) return [...name].slice(0, 4).join("") || "?";
	if (words.length >= 2) {
		return words
			.map((w) => (w[0] ?? "").toUpperCase())
			.join("")
			.slice(0, 4);
	}
	const w = words[0];
	if (!w) return "?";
	return singleWordAbbrev(w);
}

export type ShortCodeInput = {
	roleDefinitionId: string;
	slotIndex: number;
	name: string;
};

/**
 * Build unique short codes keyed `${roleDefinitionId}:${slotIndex}`.
 * Repeated roles get a 1-based number; different names that collapse to the
 * same base get a `#2`, `#3` … suffix in input order.
 *
 * Rows sharing the same human-readable `name` intentionally share a code; the
 * caller must ensure role names are unique per club. The disambiguation only
 * triggers for *different* names colliding on the same base code.
 */
export function buildShortCodes(rows: ShortCodeInput[]): Map<string, string> {
	// Counts slots per definition id (reusing buildRoleCounts; `roleName` here
	// = `roleDefinitionId`).
	const countByDef = buildRoleCounts(
		rows.map((r) => ({ roleName: r.roleDefinitionId })),
	);
	const baseByName = new Map<string, string>();
	const seenBases = new Map<string, string>(); // base -> first roleDefinitionId
	const result = new Map<string, string>();

	for (const r of rows) {
		let base = baseByName.get(r.name);
		if (base === undefined) {
			base = roleAbbrev(r.name);
			const owner = seenBases.get(base);
			if (owner !== undefined && owner !== r.roleDefinitionId) {
				let n = 2;
				while (seenBases.has(`${base}#${n}`)) n += 1;
				base = `${base}#${n}`;
			}
			seenBases.set(base, r.roleDefinitionId);
			baseByName.set(r.name, base);
		}
		const repeated = (countByDef[r.roleDefinitionId] ?? 0) > 1;
		result.set(
			`${r.roleDefinitionId}:${r.slotIndex}`,
			repeated ? `${base}${r.slotIndex + 1}` : base,
		);
	}
	return result;
}

/** Which server fn an assign action maps to for a given slot. */
export function resolveAssignAction(slot: {
	status: "open" | "claimed" | "confirmed";
	isSpeakerRole: boolean;
}): { kind: "claim" | "reassign"; speakerTba: boolean } {
	if (slot.status === "open") {
		return { kind: "claim", speakerTba: slot.isSpeakerRole };
	}
	return { kind: "reassign", speakerTba: false };
}

export type PickerRow = {
	id: string;
	name: string;
	/** Passed through from the roster so the picker can match it (#1332). */
	preferredName?: string | null;
	unavailable: boolean;
	currentRole: string | null;
	/** When this member last held the role being assigned, or null = never (#146). */
	lastServedAt: Date | null;
};

/** Picker sort tier (#377): 0 = available and unassigned (the real candidates),
 *  1 = already holding a role this meeting (still assignable — double-booking is
 *  sometimes deliberate), 2 = marked Not Available. Unavailable outranks
 *  already-assigned: "not coming at all" is a stronger signal than "here but
 *  busy", and collapsing the two into one bucket is what made the old order read
 *  as haphazard. */
export function pickerTier(row: {
	unavailable: boolean;
	currentRole: string | null;
}): 0 | 1 | 2 {
	if (row.unavailable) return 2;
	return row.currentRole === null ? 0 : 1;
}

/** Build member-picker rows, sorted into three tiers (see `pickerTier`) and
 *  alphabetized within each; every row stays selectable. Unavailable members are
 *  sorted last rather than hidden behind a toggle — an officer sometimes must
 *  assign someone who said no, and a name the search box can't find is worse
 *  than one sitting at the bottom. `lastServedAt` maps memberId → the most
 *  recent prior date they held the role being assigned (null = never); it
 *  annotates rows but does NOT affect ordering (#146). */
export function buildPickerRows(
	roster: { id: string; name: string; preferredName?: string | null }[],
	roleByMemberId: Record<string, string>,
	unavailableIds: string[],
	lastServedAt: Record<string, Date | null> = {},
): PickerRow[] {
	const unavailable = new Set(unavailableIds);
	return roster
		.map((m) => ({
			id: m.id,
			name: m.name,
			preferredName: m.preferredName,
			unavailable: unavailable.has(m.id),
			currentRole: roleByMemberId[m.id] ?? null,
			lastServedAt: lastServedAt[m.id] ?? null,
		}))
		.sort((a, b) => {
			const tier = pickerTier(a) - pickerTier(b);
			// `localeCompare` stays the authority within a tier — Postgres
			// collation and it disagree on punctuation/case, and the roster
			// arrives in Postgres's order.
			return tier !== 0 ? tier : a.name.localeCompare(b.name);
		});
}

export type FillSuggestion = {
	slotId: string;
	/** null = nobody eligible; the row renders as "No one available" and is
	 *  skipped on confirm. */
	memberId: string | null;
	/** When `memberId` last held this slot's role; null = never (or no member). */
	lastServedAt: Date | null;
};

/**
 * Propose a member for every OPEN slot of a meeting, preferring whoever has gone
 * longest without that role (#58). A suggestion only — nothing is written until
 * a manager confirms it in `SuggestFillsDialog`.
 *
 * Rules, per open slot in the order given:
 * 1. Eligible = on `roster`, not in `unavailableIds`, and not already TAKEN.
 *    `taken` starts as every assignee of a filled slot and gains each member
 *    proposed earlier in this pass: one role per member per meeting. (The
 *    manual picker allows deliberate double-booking; a suggestion never does.)
 * 2. Rank: never held the role first, then the OLDEST last-served date, then
 *    `name.localeCompare`, then `id` — so the same input always gives the same
 *    output.
 * 3. No eligible member → `memberId: null`. The slot is never forced.
 * 4. Claimed/confirmed slots (members and guests alike) produce no row.
 */
export function suggestFills(input: {
	slots: {
		id: string;
		roleDefinitionId: string;
		status: "open" | "claimed" | "confirmed";
		assigneeId: string | null;
	}[];
	roster: { id: string; name: string }[];
	unavailableIds: string[];
	/** roleDefinitionId → memberId → ISO date last held (the getMeeting shape). */
	roleRecency: Record<string, Record<string, string>>;
}): FillSuggestion[] {
	const unavailable = new Set(input.unavailableIds);
	const taken = new Set<string>();
	for (const s of input.slots) {
		if (s.status !== "open" && s.assigneeId) taken.add(s.assigneeId);
	}
	const suggestions: FillSuggestion[] = [];
	for (const slot of input.slots) {
		if (slot.status !== "open") continue;
		const recency = input.roleRecency[slot.roleDefinitionId] ?? {};
		let best: { id: string; name: string; at: number | null } | null = null;
		for (const m of input.roster) {
			if (unavailable.has(m.id) || taken.has(m.id)) continue;
			const iso = recency[m.id];
			const candidate = {
				id: m.id,
				name: m.name,
				at: iso ? Date.parse(iso) : null,
			};
			if (best === null || ranksBefore(candidate, best)) best = candidate;
		}
		if (best === null) {
			suggestions.push({ slotId: slot.id, memberId: null, lastServedAt: null });
			continue;
		}
		taken.add(best.id);
		suggestions.push({
			slotId: slot.id,
			memberId: best.id,
			lastServedAt: best.at === null ? null : new Date(best.at),
		});
	}
	return suggestions;
}

/** `suggestFills`'s ordering: never-held first, then oldest, then name, then id. */
function ranksBefore(
	a: { id: string; name: string; at: number | null },
	b: { id: string; name: string; at: number | null },
): boolean {
	if ((a.at === null) !== (b.at === null)) return a.at === null;
	if (a.at !== null && b.at !== null && a.at !== b.at) return a.at < b.at;
	const byName = a.name.localeCompare(b.name);
	if (byName !== 0) return byName < 0;
	return a.id < b.id;
}

/** Muted "last time they did this role" label for the assign picker (#146),
 *  measured from `now`. `null` → "Never". */
export function formatLastServed(
	lastAt: Date | null,
	now: Date = new Date(),
): string {
	if (!lastAt) return "Never";
	const days = Math.floor((now.getTime() - lastAt.getTime()) / 86_400_000);
	if (days <= 0) return "today";
	if (days === 1) return "yesterday";
	if (days < 7) return `${days} days ago`;
	if (days < 60) {
		const wks = Math.round(days / 7);
		return `${wks} wk${wks === 1 ? "" : "s"} ago`;
	}
	if (days < 365) {
		const mo = Math.round(days / 30);
		return `${mo} mo ago`;
	}
	const yrs = Math.floor(days / 365);
	return `${yrs} yr${yrs === 1 ? "" : "s"} ago`;
}

export type AgendaSummary = {
	total: number;
	filled: number;
	open: number;
	pct: number;
	confirmed: number;
	speakerTotal: number;
	speakerFilled: number;
};

/** At-a-glance counts for a meeting's slots: fill/confirm/speaker tallies and
 *  the filled percentage (0 when there are no slots). A slot is "filled" when
 *  it has EITHER a member or a guest assignee (#151). */
export function summarizeAgenda(
	slots: {
		assigneeId: string | null;
		assigneeGuestId?: string | null;
		status: string;
		isSpeakerRole: boolean;
	}[],
): AgendaSummary {
	const isFilled = (s: {
		assigneeId: string | null;
		assigneeGuestId?: string | null;
	}) => Boolean(s.assigneeId) || Boolean(s.assigneeGuestId);
	const total = slots.length;
	const filled = slots.filter(isFilled).length;
	const confirmed = slots.filter((s) => s.status === "confirmed").length;
	const speakers = slots.filter((s) => s.isSpeakerRole);
	const speakerFilled = speakers.filter(isFilled).length;
	return {
		total,
		filled,
		open: total - filled,
		pct: total === 0 ? 0 : Math.round((filled / total) * 100),
		confirmed,
		speakerTotal: speakers.length,
		speakerFilled,
	};
}
