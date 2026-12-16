import { Link } from "@tanstack/react-router";
import {
	ArrowDown,
	ArrowUp,
	ChevronDown,
	ChevronRight,
	Loader2,
	Trash2,
	TriangleAlert,
} from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { SaveClubTemplateButton } from "#/components/agenda/save-club-template-dialog";
import { Button } from "#/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "#/components/ui/dialog";
import { Input } from "#/components/ui/input";
import { Label } from "#/components/ui/label";
import { Textarea } from "#/components/ui/textarea";
import {
	type BudgetEntry,
	type DisplayBand,
	foldRepeatTail,
	groupIntoBands,
	summarizeAgenda,
} from "#/lib/agenda-budget";
import {
	applyFlex,
	flexBannerMessage,
	TABLE_TOPICS_MAX,
	TABLE_TOPICS_MIN,
} from "#/lib/agenda-runsheet";
import {
	buildTemplateRowsWithSource,
	isClubGovernable,
	isTableTopicsSegment,
} from "#/lib/agenda-template-rows";
import { buildTimeline } from "#/lib/agenda-timing";
import {
	MAX_BEAT_MINUTES,
	MAX_ROLE_REPEAT_SLOTS,
	MAX_TEMPLATE_DETAIL_CHARS,
	MAX_TEMPLATE_LABEL_CHARS,
} from "#/lib/meeting-template-limits";
import { formatTimingClock } from "#/lib/timing-window";
import type {
	AgendaDraft,
	AgendaDraftRole,
	AgendaDraftRow,
	ReleasedHolder,
} from "#/server/meeting-agenda-edit";

function errMessage(err: unknown): string {
	return err instanceof Error ? err.message : "Something went wrong.";
}

/** "Ada Lovelace and Grace Hopper" — the THIRD verbatim copy of this join, with
 *  `MeetingTemplateDialog`'s `joinNames` and `agenda-template-rows.ts`'s
 *  `joinHolders`. Left duplicated on purpose: the two components are client-side
 *  and the third is a pure lib the renderer imports, so a shared home would mean
 *  a new module for six lines that have never disagreed. Counted here so the
 *  next person weighing the extraction knows it is three, not two. */
function joinNames(names: string[]): string {
	return new Intl.ListFormat("en", {
		style: "long",
		type: "conjunction",
	}).format(names);
}

/** The one message `removeAgendaRole` throws for a key its own template no
 *  longer declares — reachable a second time from a double-clicked confirm,
 *  or from a role another tab already removed. The role is gone either way,
 *  so this is treated as success rather than surfaced as a raw server error
 *  to an officer who did nothing wrong. */
function isRoleAlreadyGone(err: unknown): boolean {
	return (
		err instanceof Error &&
		/is not a role this template declares/.test(err.message)
	);
}

/**
 * One entry of the Roles panel's club-bank picker (#802).
 *
 * Read off `AgendaDraft` rather than imported by name: `meeting-agenda-edit.ts`
 * re-exports the four types the editor already used, and an indexed access
 * needs no sixth. It is the same type `loadAgendaDraft` builds.
 */
type AttachableRole = AgendaDraft["attachableRoles"][number];

const CATEGORY_LABELS: Record<AgendaDraftRole["category"], string> = {
	leadership: "Leadership",
	speaker: "Speaker",
	evaluator: "Evaluator",
	functionary: "Functionary",
};

export type RowPatch = Partial<
	Pick<
		AgendaDraftRow,
		| "label"
		| "detail"
		| "minutes"
		| "roleKey"
		| "repeatsRoleKey"
		| "flex"
		| "handoff"
		| "markGreen"
		| "markYellow"
		| "markRed"
		| "clubGoverned"
		| "awardCategory"
	>
>;

export interface NewAgendaRole {
	/** The picked bank row's key (#836). Only the picker sets it; the typed
	 *  box sends a name alone, and `addAgendaRole` resolves that by name. */
	key?: string;
	name: string;
	category: AgendaDraftRole["category"];
	defaultCount: number;
	isSpeakerRole: boolean;
}

export interface AgendaEditorProps {
	draft: AgendaDraft;
	/** The club's UUID, from the club shell's route context (#685).
	 *
	 *  A PROP rather than a router read, and specifically not the `$clubId` URL
	 *  segment: `resolveClubOrRedirect` canonicalises that segment to the club's
	 *  SLUG, so reading it here would send a slug to a lookup that matches UUIDs
	 *  and dead-end every viewer at `/dashboard`. `club.$clubId.tsx`'s
	 *  `beforeLoad` returns `clubUuid: club.id` for exactly this. */
	clubUuid: string;
	/** Returns the CREATED row. The server fn already did; the prop type
	 *  discarded it. Undo needs the new id to restore the deleted row's fields
	 *  onto it. */
	onAddRow: (
		afterRowId: string | null,
		kind: AgendaDraftRow["kind"],
	) => Promise<AgendaDraftRow>;
	onUpdateRow: (rowId: string, patch: RowPatch) => Promise<unknown>;
	onRemoveRow: (rowId: string) => Promise<unknown>;
	onMoveRow: (rowId: string, direction: "up" | "down") => Promise<unknown>;
	/** Re-reads the route. Undo needs it: it restores a row with TWO calls, and
	 *  only the first (`onAddRow`) invalidates — see `remove()`. */
	onRefresh: () => Promise<unknown>;
	onAddRole: (role: NewAgendaRole) => Promise<unknown>;
	planRoleRemoval: (roleKey: string) => Promise<ReleasedHolder[]>;
	onRemoveRole: (roleKey: string) => Promise<unknown>;
}

/** Runs a mutation and toasts on failure — the shared shape every button below
 *  uses so a rejected server fn never becomes an unhandled promise.
 *
 *  Returns whether the save LANDED, which the text/number fields need and the
 *  buttons ignore. A rejected save leaves an input showing a value the server
 *  does not hold: `router.invalidate()` re-renders the same `row.id`, so React
 *  keeps the existing state and nothing re-seeds it — and the next blur is a
 *  no-op, because the field already agrees with itself. */
async function runAction(action: () => Promise<unknown>): Promise<boolean> {
	try {
		await action();
		return true;
	} catch (err) {
		toast.error(errMessage(err));
		return false;
	}
}

/**
 * The per-meeting agenda editor. Presentational: every mutation is a prop, so
 * the whole component is reachable from vitest without the Start runtime —
 * the same shape `MeetingTemplateDialog` uses. The route wires the props to
 * the Task 6-8 server fns and calls `router.invalidate()` after each.
 */
/**
 * The editor's clock, computed the way the PRINT route computes it — the same
 * three pure functions in the same order (`print.tsx:154-168`), never a second
 * derivation.
 *
 * A parity test cannot see a defect present on both sides, so the fix is to
 * have only ONE side: these three are the same functions the printed agenda,
 * the meeting page and the projected deck all resolve through. The editor is a
 * fourth caller, not a second implementation.
 *
 * Runs against `localRows` rather than `draft.rows` so the clock moves as the
 * officer types, before any save. That is the whole feature — the previous
 * editor could change a duration and tell you nothing about what it did.
 *
 * One asymmetry with the print route, and it is deliberate: `resolveAgendaRows`
 * re-derives the Table Topics segment's marks from the club's window (#679) and
 * this does not, because `loadAgendaDraft` already did it to the rows it sent —
 * so the editor stays a fourth CALLER rather than growing a derivation. Marks
 * do not enter the clock at all, so nothing here would notice either way; what
 * would notice is the row detail panel, which reads the draft row directly.
 *
 * Two different tests hold the two halves of that, and neither substitutes for
 * the other. `agenda-editor-parity.test.ts` pins that the two DERIVATIONS agree
 * given the same input — it calls `refreshTableTopicsMarks` itself to stand in
 * for this seam, so it cannot fail if `loadAgendaDraft` stops applying it. What
 * pins the SEAM is the source grep in `table-topics-limits-wiring.guard.test.ts`
 * (`rows: refreshTableTopicsMarks(rows, {`), plus its sweep for any other
 * `buildTemplateRows` caller.
 */
function useAgendaModel(draft: AgendaDraft, localRows: AgendaDraftRow[]) {
	return useMemo(() => {
		// `AgendaDraftRow` and `TemplateBeatRow` are field-for-field identical
		// (id, sortOrder, kind, label, detail, minutes, roleKey, repeatsRoleKey,
		// flex, handoff, three marks, clubGoverned), so this passes straight
		// through with no mapping. If typecheck ever disagrees the two types have
		// drifted — reconcile them rather than papering over it with a spread.
		const sourced = buildTemplateRowsWithSource(
			localRows,
			draft.roles,
			draft.slots,
			// The editor keeps an open speech slot's block, at 0 minutes (#1479).
			"zero",
		);
		const flexed = applyFlex(
			sourced.map((e) => e.row),
			draft.lengthMinutes,
		);
		const timed = buildTimeline(flexed.rows, draft.scheduledAt, draft.timeZone);
		const entries: BudgetEntry[] = timed.map((row, i) => ({
			row,
			beatId: sourced[i]?.beatId ?? "",
			iteration: sourced[i]?.iteration ?? 0,
			iterationCount: sourced[i]?.iterationCount ?? 1,
		}));
		return {
			entries,
			bands: groupIntoBands(entries),
			budget: summarizeAgenda(
				entries,
				draft.lengthMinutes,
				draft.scheduledAt,
				draft.timeZone,
			),
			// Reused, never re-written: the print preview shows this same sentence
			// for this same meeting, and two surfaces contradicting each other
			// about whether an agenda runs long is worse than neither speaking.
			advice: flexBannerMessage(flexed),
		};
	}, [draft, localRows]);
}

/** Why an open speech slot's row counts 0 minutes in the clock (#1479). The
 *  stored minutes still apply to every booked slot of the same block, so the
 *  input beside this stays editable; this only says what the clock did. */
function OpenSpeechNote() {
	return (
		<span className="ml-1 text-muted-foreground text-xs">
			No speaker, not timed
		</span>
	);
}

/** `+2` / `85 under` / `on time` — the delta as a phrase. Never suppressed
 *  inside the ±2 deadband: `applyFlex`'s `status` collapses to "exact" there,
 *  which is right for a banner and wrong for a readout (D5). */
function deltaPhrase(deltaMinutes: number): string {
	if (deltaMinutes === 0) return "on time";
	return deltaMinutes > 0 ? `${deltaMinutes} over` : `${-deltaMinutes} under`;
}

export function AgendaEditor({
	draft,
	clubUuid,
	onAddRow,
	onUpdateRow,
	onRemoveRow,
	onMoveRow,
	onRefresh,
	onAddRole,
	planRoleRemoval,
	onRemoveRole,
}: AgendaEditorProps) {
	const { editable, roles, attachableRoles } = draft;
	const saveOffered = draft.meetingId !== undefined && draft.cancelled !== true;

	// The draft is the server's truth; this is what the officer is typing. Keyed
	// on `draft.rows` identity so a structural mutation (add/remove/move, which
	// DO invalidate the route) re-seeds, while a pure edit does not.
	const [localRows, setLocalRows] = useState(draft.rows);
	const seededFrom = useRef(draft.rows);
	if (seededFrom.current !== draft.rows) {
		seededFrom.current = draft.rows;
		setLocalRows(draft.rows);
	}

	const { entries, bands, budget, advice } = useAgendaModel(draft, localRows);
	// Iterations 2..N of a repeat block fold into ONE summary line — see
	// `foldRepeatTail`. Six near-identical rows on a four-contestant contest
	// say nothing the first two do not, and push the closing section below the
	// fold.
	const display = useMemo(() => foldRepeatTail(bands), [bands]);
	// A row's position in the FULL expanded agenda, which is what the start-time
	// test hooks and the move-button bounds are stated against. Folding changes
	// what is drawn, never what the agenda is.
	// Indexed rather than scanned. Both of these run once PER RENDERED ROW, and
	// the model re-runs on every keystroke, so the linear forms were O(n²) per
	// render: `MAX_TEMPLATE_BEATS` (200) beats over `MAX_ROLE_REPEAT_SLOTS` (20)
	// slots is ~4000 rows, and 4000 × (200 + 4000) scans is ~17M operations for
	// one character typed. Not measured as a freeze; removed because two Maps
	// cost three lines and make the question moot.
	const rowOrder = useMemo(
		() => new Map(draft.rows.map((r, i) => [r.id, i])),
		[draft.rows],
	);
	const rowById = useMemo(
		() => new Map(draft.rows.map((r) => [r.id, r])),
		[draft.rows],
	);
	const indexByEntry = useMemo(
		() => new Map(entries.map((e, i) => [e, i])),
		[entries],
	);
	const indexOf = (entry: BudgetEntry) => indexByEntry.get(entry) ?? -1;
	// Read off the SERVER's rows, not the local copy: `flex` is only ever changed
	// by a button, and `setFlex` re-reads the route after it lands — a pure edit
	// alone would NOT, and this read is why that mattered.
	const someRowStretches = draft.rows.some((r) => r.flex);
	/** The stored row before this one in SORT order — undo's insertion point.
	 *  Taken from `draft.rows` rather than the rendered entries, because a
	 *  repeat block emits several entries from one stored row and only the
	 *  stored order can say what a row goes back after. */
	const previousRowIdOf = (rowId: string): string | null => {
		const at = rowOrder.get(rowId) ?? -1;
		return at > 0 ? (draft.rows[at - 1]?.id ?? null) : null;
	};
	/** When a folded block actually ENDS: the start of the row after it, or the
	 *  agenda's end if it is the last thing on the sheet. The band itself only
	 *  knows its last row's START (see `EditorBand.lastRowStartsAt`) — a span
	 *  printed from that stops one row short and reads as a rounding error. */
	const endOfBand = (band: Extract<DisplayBand, { kind: "repeatTail" }>) => {
		const lastEntry = band.bands.at(-1)?.entries.at(-1);
		if (!lastEntry) return band.startsAt;
		return entries[entries.indexOf(lastEntry) + 1]?.row.time ?? budget.endsAt;
	};

	/** Patch one row locally so the clock moves now; the server call follows on
	 *  blur. */
	function patchLocal(rowId: string, patch: RowPatch) {
		setLocalRows((prev) =>
			prev.map((r) => (r.id === rowId ? { ...r, ...patch } : r)),
		);
	}

	// Section subtotals are positional: the Nth section row on screen takes the
	// Nth subtotal. `summarizeAgenda` walks the same rows in the same order.
	let sectionSeen = -1;

	return (
		<div className="flex flex-col gap-6">
			{!editable ? (
				<p
					data-testid="agenda-read-only"
					className="rounded-md border border-dashed p-3 text-muted-foreground text-sm"
				>
					{/* #1057: a cancelled meeting says so, not "already happened",
					    which it did not. `draft.cancelled` is the server's answer. */}
					{draft.cancelled === true
						? "This meeting is cancelled, so its agenda is read-only."
						: "This meeting's agenda is read-only now — it already happened."}
				</p>
			) : null}

			<div className="overflow-x-auto">
				<table className="w-full border-collapse text-sm">
					<thead>
						<tr className="border-b text-left text-muted-foreground text-xs uppercase tracking-wide">
							<th scope="col" className="w-16 py-2 font-semibold">
								Start
							</th>
							<th scope="col" className="py-2 font-semibold">
								Activity
							</th>
							<th scope="col" className="w-40 py-2 font-semibold">
								Who
							</th>
							<th scope="col" className="w-20 py-2 text-right font-semibold">
								Min
							</th>
							<th scope="col" className="w-10 py-2">
								<span className="sr-only">Row actions</span>
							</th>
						</tr>
					</thead>
					<tbody>
						{display.map((band) => {
							if (band.kind === "repeatTail") {
								return (
									<RepeatTailRow
										key={`tail-${band.bands[0]?.entries[0]?.beatId}-${band.fromIteration}`}
										band={band}
										indexOf={indexOf}
										label={repeatLabel(band, draft)}
										endsAt={endOfBand(band)}
									/>
								);
							}
							const bandEntries: BudgetEntry[] =
								band.kind === "iteration" ? band.band.entries : [band.entry];
							return bandEntries.map((entry) => {
								// The SERVER's row, deliberately — not the locally patched one.
								// Every `commit*` asks "did this change?" by comparing the
								// field against `row`, and against a locally patched row that
								// question is always No: the patch already moved it, so the
								// save short-circuits and the officer's edit is never sent.
								// The local copy exists to move the CLOCK (`entry`); the
								// server copy is what an edit is measured against and what
								// `reseed()` restores.
								const row = rowById.get(entry.beatId);
								if (!row) return null;
								if (row.kind === "section") sectionSeen += 1;
								const index = indexOf(entry);
								return (
									<AgendaTableRow
										key={`${entry.beatId}-${entry.iteration}`}
										clubUuid={clubUuid}
										index={index}
										entry={entry}
										row={row}
										roles={roles}
										editable={editable}
										isFirst={index === 0}
										isLast={index === entries.length - 1}
										sectionMinutes={
											row.kind === "section"
												? (budget.sections[sectionSeen]?.minutes ?? 0)
												: null
										}
										sectionIndex={row.kind === "section" ? sectionSeen : null}
										someRowStretches={someRowStretches}
										previousRowId={previousRowIdOf(row.id)}
										onPatchLocal={patchLocal}
										onAddRow={onAddRow}
										onUpdateRow={onUpdateRow}
										onRemoveRow={onRemoveRow}
										onMoveRow={onMoveRow}
										onRefresh={onRefresh}
									/>
								);
							});
						})}
					</tbody>
					<tfoot>
						<tr className="border-t-2">
							<td colSpan={5} className="py-2" data-testid="agenda-budget">
								<span className="font-semibold">Ends {budget.endsAt}</span>
								<span className="text-muted-foreground">
									{" · "}
									{budget.totalMinutes} min · slot {budget.slotMinutes} min ·{" "}
								</span>
								<span
									className={
										budget.deltaMinutes > 0
											? "font-semibold text-destructive"
											: ""
									}
								>
									{deltaPhrase(budget.deltaMinutes)}
								</span>
							</td>
						</tr>
						{advice ? (
							<tr>
								<td
									colSpan={5}
									className="pb-2 text-muted-foreground text-xs"
									data-testid="agenda-budget-advice"
								>
									{advice}
								</td>
							</tr>
						) : null}
					</tfoot>
				</table>
			</div>

			{editable || saveOffered ? (
				<div className="flex flex-wrap gap-2">
					{editable ? (
						<>
							<Button
								type="button"
								variant="outline"
								size="sm"
								onClick={() => runAction(() => onAddRow(null, "section"))}
							>
								Add row: Section
							</Button>
							<Button
								type="button"
								variant="outline"
								size="sm"
								onClick={() => runAction(() => onAddRow(null, "role"))}
							>
								Add row: Role
							</Button>
							<Button
								type="button"
								variant="outline"
								size="sm"
								onClick={() => runAction(() => onAddRow(null, "event"))}
							>
								Add row: Event
							</Button>
						</>
					) : null}
					{/* Outside the `editable` gate on purpose (#909): last week's
					    agenda is a legitimate thing to save, and a completed meeting
					    is read-only. A cancelled one is not offered — the server
					    refuses it, and a button that can only fail is worse than
					    none. */}
					{saveOffered && draft.meetingId ? (
						<SaveClubTemplateButton
							meetingId={draft.meetingId}
							clubUuid={clubUuid}
						/>
					) : null}
				</div>
			) : null}

			<RolesPanel
				roles={roles}
				attachable={attachableRoles}
				editable={editable}
				onAddRole={onAddRole}
				planRoleRemoval={planRoleRemoval}
				onRemoveRole={onRemoveRole}
			/>
		</div>
	);
}

function parseIntOrNull(value: string): number | null {
	if (value.trim() === "") return null;
	const n = Number.parseInt(value, 10);
	return Number.isNaN(n) ? null : n;
}

/**
 * A timer MARK, in minutes, which is a fraction far more often than not.
 *
 * `parseInt` was here, and against `real()` columns it is data loss on blur
 * rather than a rejected edit: `commitMarks` re-parses ALL THREE inputs on any
 * single blur, so touching one field truncated the other two. `EVALUATION_MARKS`
 * is 2 / 2.5 / 3, so every materialised evaluation row already carried a half
 * minute — one focus-and-blur turned its window into 2 / 2 / 3, and the truncated
 * numbers reached the printed sheet, the projected deck and the Timer's card with
 * `assertMarks` (all-three-or-none) seeing nothing wrong.
 *
 * #683 made it reachable on the club's own window too: un-governing hands the row
 * the club's marks, and a 1:00–2:45 club's midpoint is 113/60 minutes. The server
 * half of this was already fixed — #679 took `.int()` off the three mark fields in
 * `meeting-agenda-edit.ts` precisely because they back `real()` — and this was the
 * last `.int()` in the chain, on the only path that writes them.
 *
 * `Number.parseFloat`, not `Number()`: an empty or blank string is already handled
 * above, and `Number("")` is 0, which would silently write a zero mark.
 */
function parseMarkOrNull(value: string): number | null {
	if (value.trim() === "") return null;
	const n = Number.parseFloat(value);
	return Number.isNaN(n) ? null : n;
}

/**
 * One rendered agenda row.
 *
 * FOUR columns carry the scannable facts — start, activity, who, minutes — and
 * the other six controls (note, role, per-holder, three timing marks, move,
 * delete) live behind a per-row disclosure. A row has ten controls and four
 * columns; widening the table until they all fit puts the running clock off the
 * left edge on a laptop, which is the one thing this redesign exists to show.
 *
 * `entry.row` is the DERIVED row (timed, and post-`applyFlex`); `row` is the
 * STORED beat an edit writes to. They are different objects on purpose: the
 * clock and the holder names come off the derivation, every control writes the
 * beat.
 */
function AgendaTableRow({
	clubUuid,
	index,
	entry,
	row,
	roles,
	editable,
	isFirst,
	isLast,
	sectionMinutes,
	sectionIndex,
	someRowStretches,
	previousRowId,
	onPatchLocal,
	onRefresh,
	onAddRow,
	onUpdateRow,
	onRemoveRow,
	onMoveRow,
}: {
	/** Threaded to `RowDetail` for the Club settings link (#685). */
	clubUuid: string;
	index: number;
	entry: BudgetEntry;
	row: AgendaDraftRow;
	roles: AgendaDraftRole[];
	editable: boolean;
	isFirst: boolean;
	isLast: boolean;
	/** Non-null only on a section row — that band's own total. */
	sectionMinutes: number | null;
	sectionIndex: number | null;
	/** Whether ANY row in the agenda already stretches — see the Min cell. */
	someRowStretches: boolean;
	/** The stored row immediately before this one, or null when it is first —
	 *  where undo puts it back. */
	previousRowId: string | null;
	onPatchLocal: (rowId: string, patch: RowPatch) => void;
	onAddRow: (
		afterRowId: string | null,
		kind: AgendaDraftRow["kind"],
	) => Promise<AgendaDraftRow>;
	onUpdateRow: (rowId: string, patch: RowPatch) => Promise<unknown>;
	onRemoveRow: (rowId: string) => Promise<unknown>;
	onMoveRow: (rowId: string, direction: "up" | "down") => Promise<unknown>;
	onRefresh: () => Promise<unknown>;
}) {
	const [open, setOpen] = useState(false);
	const [pending, setPending] = useState(false);
	const [label, setLabel] = useState(row.label);
	const [detail, setDetail] = useState(row.detail ?? "");
	const [minutes, setMinutes] = useState(String(row.minutes));
	const [markGreen, setMarkGreen] = useState(
		row.markGreen == null ? "" : String(row.markGreen),
	);
	const [markYellow, setMarkYellow] = useState(
		row.markYellow == null ? "" : String(row.markYellow),
	);
	const [markRed, setMarkRed] = useState(
		row.markRed == null ? "" : String(row.markRed),
	);

	/**
	 * What the SERVER last confirmed for this row.
	 *
	 * Not `row`. `row` is the loader's copy, and the route deliberately stops
	 * invalidating after a pure edit — so the moment one save lands, `row` is
	 * stale for the rest of the session.
	 *
	 * Every `commit*` below asks "did this change?" before sending. Ask that
	 * against a stale `row` and REVERTING a field silently does nothing: type 5
	 * -> 9 (server now 9, `row` still 5), then 9 -> 5 and the comparison says
	 * "same as 5, skip" while the server keeps 9. The editor then shows one
	 * duration and the printed agenda another, with nothing on either to say so.
	 * Putting a value back after changing your mind is an ordinary edit, so that
	 * is not an exotic path.
	 *
	 * Re-seeded when `row` itself changes identity, which is a STRUCTURAL
	 * mutation — those still invalidate, so the loader is authoritative again.
	 *
	 * That rests on `Route.useLoaderData()` handing back a STABLE reference
	 * between renders, which TanStack Router does. If it ever returned a fresh
	 * object per render this would re-seed every render and quietly restore the
	 * revert bug above. `localRows` shares the dependency, so the failure would
	 * not be silent for long — the clock would stop moving as you type, which is
	 * the first thing anyone touches — but do not swap either for a value
	 * rebuilt on each render.
	 */
	const confirmed = useRef(row);
	const confirmedFrom = useRef(row);
	if (confirmedFrom.current !== row) {
		confirmedFrom.current = row;
		confirmed.current = row;
		// The FIELDS follow the loader too, not just `confirmed`. They are seeded
		// once at mount, so without this a structural refresh that changes a row's
		// stored values leaves the inputs showing the old ones while `confirmed`
		// holds the new — and the two disagreeing is worse than either being
		// stale. Undo is the path that does it: the row is re-created as
		// "New item", then patched back to its real label by a call that does not
		// invalidate. The officer would see "New item", and blurring that field
		// would compare it against the restored label, find them different, and
		// SAVE the placeholder over the row they just undid.
		//
		// Safe against clobbering in-flight typing because `row` only changes
		// identity on a structural mutation, every one of which is a button click
		// — which blurs the focused field, committing it, first.
		setLabel(row.label);
		setDetail(row.detail ?? "");
		setMinutes(String(row.minutes));
		setMarkGreen(row.markGreen == null ? "" : String(row.markGreen));
		setMarkYellow(row.markYellow == null ? "" : String(row.markYellow));
		setMarkRed(row.markRed == null ? "" : String(row.markRed));
	}

	/** Record what the server now holds, so the next comparison is against the
	 *  truth rather than the loader's snapshot. */
	function markConfirmed(patch: Partial<AgendaDraftRow>) {
		confirmed.current = { ...confirmed.current, ...patch };
	}

	/** What every control does when the server refuses the value: put the field
	 *  back to what the server still holds.
	 *
	 *  MORE load-bearing than it was under the card stack, not less. The route no
	 *  longer invalidates after a pure edit, so a rejected save produces no
	 *  re-render at all — without this the field goes on displaying a value that
	 *  was never saved, and looks saved. The local model is reset too, or the
	 *  clock would keep counting a duration the server rejected.
	 *
	 *  Restores from `confirmed`, not `row`: after an earlier save landed, the
	 *  loader's value is one the server has not held since. */
	function reseed() {
		const c = confirmed.current;
		setLabel(c.label);
		setDetail(c.detail ?? "");
		setMinutes(String(c.minutes));
		setMarkGreen(c.markGreen == null ? "" : String(c.markGreen));
		setMarkYellow(c.markYellow == null ? "" : String(c.markYellow));
		setMarkRed(c.markRed == null ? "" : String(c.markRed));
		onPatchLocal(row.id, {
			label: c.label,
			detail: c.detail,
			minutes: c.minutes,
			markGreen: c.markGreen,
			markYellow: c.markYellow,
			markRed: c.markRed,
		});
	}

	async function commitLabel() {
		if (label === confirmed.current.label) return;
		if (await runAction(() => onUpdateRow(row.id, { label }))) {
			markConfirmed({ label });
		} else {
			reseed();
		}
	}
	async function commitDetail() {
		// Trimmed: a trailing Enter is easy to leave in a textarea, and every
		// print layout keeps line breaks, so it would push the row's timing marks
		// (or a hand-off's names) onto a line of their own.
		const trimmed = detail.trim();
		if (trimmed !== detail) setDetail(trimmed);
		const next = trimmed === "" ? null : trimmed;
		if (next === confirmed.current.detail) return;
		if (await runAction(() => onUpdateRow(row.id, { detail: next }))) {
			markConfirmed({ detail: next });
		} else {
			reseed();
		}
	}
	async function commitMinutes() {
		const parsed = Number.parseInt(minutes, 10);
		if (Number.isNaN(parsed)) {
			setMinutes(String(confirmed.current.minutes));
			return;
		}
		if (parsed === confirmed.current.minutes) return;
		if (await runAction(() => onUpdateRow(row.id, { minutes: parsed }))) {
			markConfirmed({ minutes: parsed });
		} else {
			reseed();
		}
	}
	async function commitMarks() {
		const green = parseMarkOrNull(markGreen);
		const yellow = parseMarkOrNull(markYellow);
		const red = parseMarkOrNull(markRed);
		const c = confirmed.current;
		if (green === c.markGreen && yellow === c.markYellow && red === c.markRed) {
			return;
		}
		const patch = { markGreen: green, markYellow: yellow, markRed: red };
		if (await runAction(() => onUpdateRow(row.id, patch))) {
			markConfirmed(patch);
		} else {
			reseed();
		}
	}

	/** Flip whether this row stretches, then RE-READ.
	 *
	 *  `flex` is not a typed value the client already knows the answer to: it
	 *  changes what `applyFlex` derives for every flex row on the sheet, bounded
	 *  by `TABLE_TOPICS_MIN`/`MAX`, and it changes whether every OTHER row still
	 *  offers the button. Only the server can say the result, so the pure-edit
	 *  "no refresh" rule does not apply — without this the toggle saves and the
	 *  page does not move until an unprompted reload, which reads as a dead
	 *  button. */
	/**
	 * Hand this row's marks to the club, or take them back, then RE-READ (#683).
	 *
	 * The re-read is not optional here for the same reason it is not optional on
	 * `setFlex` below: only the server can say the result. Re-governing replaces
	 * all three marks with the club's CURRENT window — the client does not have
	 * those numbers, it has whatever the officer last typed — and either direction
	 * swaps which controls this panel offers, which is derived from `draft`. With
	 * no re-read the save lands and the panel does not move until an unprompted
	 * reload, which reads as a dead button.
	 *
	 * Un-governing carries the three marks the officer is LOOKING AT. The stored
	 * row can still hold the materialisation snapshot while `loadAgendaDraft`
	 * refreshed what it sent, so without them the inputs would open on a window
	 * the officer was never shown — the app changing their timing at the moment
	 * they took it over. Re-governing sends the flag alone: anything else would be
	 * numbers the refresh immediately replaces.
	 */
	async function setClubGoverned(clubGoverned: boolean) {
		const patch: RowPatch = clubGoverned
			? { clubGoverned: true }
			: {
					clubGoverned: false,
					markGreen: row.markGreen,
					markYellow: row.markYellow,
					markRed: row.markRed,
				};
		setPending(true);
		try {
			if (await runAction(() => onUpdateRow(row.id, patch))) {
				markConfirmed(patch);
				await runAction(() => onRefresh());
			}
		} finally {
			setPending(false);
		}
	}

	async function setFlex(flex: boolean) {
		setPending(true);
		try {
			if (await runAction(() => onUpdateRow(row.id, { flex }))) {
				markConfirmed({ flex });
				// Wrapped, and the reset is in a `finally`: `router.invalidate()`
				// rejects if the loader throws, and the call site is `void
				// setFlex(...)`. Unwrapped that is an unhandled rejection AND a row
				// whose buttons stay disabled until some unrelated re-render. The
				// save already LANDED here, so a failed re-read is a stale page, not
				// a lost edit — a toast is the honest report.
				await runAction(() => onRefresh());
			}
		} finally {
			setPending(false);
		}
	}

	async function move(direction: "up" | "down") {
		setPending(true);
		await runAction(() => onMoveRow(row.id, direction));
		setPending(false);
	}

	async function remove() {
		// Snapshot BEFORE the delete: once the row is gone the server cannot tell
		// us what it held, and re-typing a label, its note, its minutes and three
		// timing marks is the cost of one misclick on a dense table.
		const snapshot = { ...row };
		setPending(true);
		const ok = await runAction(() => onRemoveRow(row.id));
		setPending(false);
		if (!ok) return;
		toast("Row deleted", {
			duration: 10_000,
			action: {
				label: "Undo",
				onClick: () => {
					void runAction(async () => {
						// Re-inserted after its ORIGINAL predecessor, not appended: a
						// row that comes back at the bottom of the agenda is not the
						// same row. `addAgendaRow` returns the created row, so no
						// re-read is needed to find it.
						const created = await onAddRow(previousRowId, snapshot.kind);
						await onUpdateRow(created.id, {
							label: snapshot.label,
							detail: snapshot.detail,
							minutes: snapshot.minutes,
							roleKey: snapshot.roleKey,
							repeatsRoleKey: snapshot.repeatsRoleKey,
							flex: snapshot.flex,
							handoff: snapshot.handoff,
							// ALL THREE marks, unconditionally. An earlier cut of #679 skipped
							// them on a club-governed Table Topics row, reasoning that the
							// render path re-derives that row from the club anyway — which is
							// false for exactly this case and was the worst bug in the change.
							// `addAgendaRow` inserts the placeholder with NULL marks and the
							// predicate then REQUIRED all three, so the restored row stopped
							// matching it: never refreshed again, no timer window on the run
							// sheet, the agenda or the deck, while the Timer's role sheet kept
							// printing the club's — one misclick and an Undo rebuilding the
							// self-contradicting packet that change exists to eliminate.
							//
							// #683 removed the marks clause, so a restored row with null marks
							// would now be refreshed on its own — but only if it is still
							// GOVERNED, which is the line below and the reason this one no
							// longer carries the whole argument.
							//
							// What that skip was working around was a real bug one layer down,
							// now fixed at its root: `updateAgendaRowFn` bounded these three
							// with `.int()` against `real()` columns, so ANY fractional mark
							// failed validation after the placeholder was already inserted.
							// That took the evaluation beat's stored 2.5 with it, so Undo on
							// an ordinary evaluator row lost the row too.
							markGreen: snapshot.markGreen,
							markYellow: snapshot.markYellow,
							markRed: snapshot.markRed,
							// And the governance, for the same reason (#683). The
							// placeholder `addAgendaRow` inserts is ungoverned — the column
							// defaults to false — so without this, deleting the Table Topics
							// row and undoing silently detaches it from the club's window
							// for good: never refreshed again, no timer window on the run
							// sheet, the agenda or the deck, while the Timer's role sheet
							// keeps printing the club's. Exactly the packet this feature
							// exists to stop, reached by a misclick and an Undo.
							clubGoverned: snapshot.clubGoverned,
							// And the vote marker (#1635): the placeholder carries none, so
							// without this Undo of a deleted Best Speaker row looks restored
							// and has lost its vote slide and ballot QR for good.
							awardCategory: snapshot.awardCategory,
						});
						// The restore is TWO calls and only `onAddRow` invalidates, so
						// without this the officer is left looking at the placeholder
						// `addAgendaRow` inserts ("New item" / "NEW SECTION", 0 min)
						// while the server already holds the row they undid. Every
						// field reads wrong until an unprompted reload. Patching
						// `localRows` instead would race the re-seed that `onAddRow`'s
						// own invalidate schedules; re-reading is ordered by
						// construction, and undo is rare enough to pay for one.
						await onRefresh();
					});
				},
			},
		});
	}

	const isRoleRow = row.kind === "role";
	const perHolder =
		isRoleRow && row.roleKey != null && row.repeatsRoleKey === row.roleKey;

	// A section is a band, not an activity: it spans the table and carries its
	// own subtotal, which is the number that says WHERE an hour went.
	if (row.kind === "section") {
		return (
			<>
				<tr className="border-b bg-muted/40">
					<td
						className="py-2 font-semibold text-muted-foreground text-xs"
						data-testid={`agenda-row-start-${index}`}
					>
						{entry.row.time}
					</td>
					<td colSpan={2} className="py-2">
						<Input
							aria-label="Row label"
							value={label}
							disabled={!editable}
							maxLength={MAX_TEMPLATE_LABEL_CHARS}
							className="h-7 border-0 bg-transparent px-0 font-semibold uppercase tracking-wide shadow-none focus-visible:bg-background focus-visible:px-2"
							onChange={(e) => {
								setLabel(e.target.value);
								onPatchLocal(row.id, { label: e.target.value });
							}}
							onBlur={() => void commitLabel()}
						/>
					</td>
					<td
						className="py-2 text-right font-semibold tabular-nums"
						data-testid={`agenda-section-total-${sectionIndex ?? 0}`}
					>
						{sectionMinutes ?? 0}
					</td>
					<td className="py-2 text-right">
						<RowActions
							open={open}
							setOpen={setOpen}
							editable={editable}
							pending={pending}
							isFirst={isFirst}
							isLast={isLast}
							move={move}
							remove={remove}
						/>
					</td>
				</tr>
				{open ? (
					<RowDetail
						clubUuid={clubUuid}
						row={row}
						roles={roles}
						editable={editable}
						perHolder={perHolder}
						isRoleRow={isRoleRow}
						detail={detail}
						setDetail={setDetail}
						commitDetail={commitDetail}
						markGreen={markGreen}
						setMarkGreen={setMarkGreen}
						markYellow={markYellow}
						setMarkYellow={setMarkYellow}
						markRed={markRed}
						setMarkRed={setMarkRed}
						commitMarks={commitMarks}
						setClubGoverned={setClubGoverned}
						onUpdateRow={onUpdateRow}
					/>
				) : null}
			</>
		);
	}

	return (
		<>
			<tr className="border-b">
				<td
					className="py-1.5 text-muted-foreground text-xs tabular-nums"
					data-testid={`agenda-row-start-${index}`}
				>
					{entry.row.time}
				</td>
				<td className="py-1.5">
					<Input
						aria-label="Row label"
						value={label}
						disabled={!editable}
						maxLength={MAX_TEMPLATE_LABEL_CHARS}
						className="h-7 border-0 bg-transparent px-0 shadow-none focus-visible:bg-background focus-visible:px-2"
						onChange={(e) => {
							setLabel(e.target.value);
							onPatchLocal(row.id, { label: e.target.value });
						}}
						onBlur={() => void commitLabel()}
					/>
				</td>
				<td className="py-1.5 text-muted-foreground text-xs">
					{/* The DERIVED holder, not a stored field: who holds a row comes
					    from the meeting's slots, which the officer changes on the
					    sign-up sheet rather than here. */}
					{entry.row.holder ?? ""}
				</td>
				<td
					className="py-1.5 text-right"
					data-testid={`agenda-row-minutes-${index}`}
				>
					{row.flex ? (
						// A row whose length is not the officer's to set. `applyFlex`
						// OVERWRITES this row's minutes to absorb the meeting's slack, so
						// rendering an input here would accept a value and discard it on
						// the next render — a control that changes nothing is worse than
						// no control. The number shown is the post-`applyFlex` one, which
						// is what will actually print.
						<span className="inline-flex items-center justify-end gap-1">
							<span className="tabular-nums">{entry.row.minutes}</span>
							<span className="text-muted-foreground text-xs">
								stretches {TABLE_TOPICS_MIN}–{TABLE_TOPICS_MAX}
							</span>
							{editable ? (
								<Button
									type="button"
									variant="ghost"
									size="sm"
									className="h-6 px-1.5 text-xs"
									onClick={() => void setFlex(false)}
								>
									Pin
								</Button>
							) : null}
						</span>
					) : (
						<span className="inline-flex items-center justify-end gap-1">
							<Input
								aria-label="Row minutes"
								type="number"
								min={0}
								max={MAX_BEAT_MINUTES}
								value={minutes}
								disabled={!editable}
								className="h-7 w-16 text-right tabular-nums"
								onChange={(e) => {
									setMinutes(e.target.value);
									const n = Number.parseInt(e.target.value, 10);
									// Only a parseable number moves the clock. A half-typed ""
									// or "-" leaves the last good value standing rather than
									// blanking the whole footer mid-keystroke.
									if (!Number.isNaN(n)) onPatchLocal(row.id, { minutes: n });
								}}
								onBlur={() => void commitMinutes()}
							/>
							{editable && !someRowStretches ? (
								// Offered only while NOTHING already stretches. `schema.ts`
								// states at most one flex beat per template and does not
								// enforce it; two would have `applyFlex` splitting the slack
								// between them, which is legal in the database and meaningless
								// on the page.
								<Button
									type="button"
									variant="ghost"
									size="sm"
									className="h-6 px-1.5 text-xs"
									onClick={() => void setFlex(true)}
								>
									Make stretchy
								</Button>
							) : null}
						</span>
					)}
					{entry.row.openSpeech ? <OpenSpeechNote /> : null}
				</td>
				<td className="py-1.5 text-right">
					<RowActions
						open={open}
						setOpen={setOpen}
						editable={editable}
						pending={pending}
						isFirst={isFirst}
						isLast={isLast}
						move={move}
						remove={remove}
					/>
				</td>
			</tr>
			{open ? (
				<RowDetail
					clubUuid={clubUuid}
					row={row}
					roles={roles}
					editable={editable}
					perHolder={perHolder}
					isRoleRow={isRoleRow}
					detail={detail}
					setDetail={setDetail}
					commitDetail={commitDetail}
					markGreen={markGreen}
					setMarkGreen={setMarkGreen}
					markYellow={markYellow}
					setMarkYellow={setMarkYellow}
					markRed={markRed}
					setMarkRed={setMarkRed}
					commitMarks={commitMarks}
					setClubGoverned={setClubGoverned}
					onUpdateRow={onUpdateRow}
				/>
			) : null}
		</>
	);
}

/**
 * Name the thing a repeat block repeats over — "Contestant 2–4", not
 * "Iteration 2–4".
 *
 * Reads the CLUB's own role name (#445): a club that renamed the role sees its
 * own word, the same rule the printed sheet follows. Falls back to a neutral
 * phrase rather than inventing one when the block's role cannot be resolved,
 * which is only reachable on a corrupt template.
 */
function repeatLabel(
	band: Extract<DisplayBand, { kind: "repeatTail" }>,
	draft: AgendaDraft,
): string {
	const beatId = band.bands[0]?.entries[0]?.beatId;
	const row = draft.rows.find((r) => r.id === beatId);
	const role = draft.roles.find((x) => x.key === row?.repeatsRoleKey);
	const noun = role?.name ?? "Repeat";
	return `${noun} ${band.fromIteration}–${band.toIteration}`;
}

/**
 * Iterations 2..N of one repeat block, folded into a single line.
 *
 * READ-ONLY, and that is the design rather than a shortcut: every iteration
 * renders from the SAME stored beats, so an edit here would change all of them
 * — which is right for a contest (every contestant gets the same window) and
 * would be a lie to offer per-iteration. The editable copy is iteration 1,
 * directly above.
 *
 * The line carries the clock SPAN, so collapsing costs no timing information:
 * you can see contestant 4 starts at 7:34 without eight rows on screen.
 * Expanding shows every row, still read-only.
 */
function RepeatTailRow({
	band,
	indexOf,
	label,
	endsAt,
}: {
	band: Extract<DisplayBand, { kind: "repeatTail" }>;
	indexOf: (entry: BudgetEntry) => number;
	label: string;
	/** The true end, derived by the caller from the row after the band. */
	endsAt: string;
}) {
	const [open, setOpen] = useState(false);
	const rows = band.bands.flatMap((b) => b.entries);
	return (
		<>
			<tr className="border-b bg-muted/10" data-testid="agenda-band-rest">
				<td className="py-1.5 text-muted-foreground text-xs tabular-nums">
					{band.startsAt}
				</td>
				<td className="py-1.5 text-muted-foreground text-xs">
					<button
						type="button"
						className="inline-flex items-center gap-1 hover:underline"
						aria-expanded={open}
						onClick={() => setOpen(!open)}
					>
						{open ? (
							<ChevronDown className="size-3.5" aria-hidden="true" />
						) : (
							<ChevronRight className="size-3.5" aria-hidden="true" />
						)}
						{open ? `Hide ${label}` : `Show ${label}`}
					</button>
					<span className="ml-2">
						{band.startsAt}–{endsAt} · same as above
					</span>
				</td>
				<td className="py-1.5" />
				<td className="py-1.5 text-right text-muted-foreground tabular-nums">
					{band.minutes}
				</td>
				<td className="py-1.5" />
			</tr>
			{open
				? rows.map((entry) => (
						<tr
							key={`${entry.beatId}-${entry.iteration}`}
							className="border-b bg-muted/10 text-muted-foreground"
						>
							<td
								className="py-1 text-xs tabular-nums"
								data-testid={`agenda-row-start-${indexOf(entry)}`}
							>
								{entry.row.time}
							</td>
							<td className="py-1 pl-4 text-xs">
								{entry.row.roleLabel ?? entry.row.who}
							</td>
							<td className="py-1 text-xs">{entry.row.holder ?? ""}</td>
							<td className="py-1 text-right text-xs tabular-nums">
								{entry.row.minutes}
								{entry.row.openSpeech ? <OpenSpeechNote /> : null}
							</td>
							<td className="py-1" />
						</tr>
					))
				: null}
		</>
	);
}

/** The disclosure toggle plus move/delete — inline on every row, because
 *  reordering and trimming are what an officer does most and neither should
 *  cost an expand. */
function RowActions({
	open,
	setOpen,
	editable,
	pending,
	isFirst,
	isLast,
	move,
	remove,
}: {
	open: boolean;
	setOpen: (next: boolean) => void;
	editable: boolean;
	pending: boolean;
	isFirst: boolean;
	isLast: boolean;
	move: (direction: "up" | "down") => Promise<void>;
	remove: () => Promise<void>;
}) {
	return (
		<div className="flex items-center justify-end gap-0.5">
			{editable ? (
				<>
					<Button
						type="button"
						variant="ghost"
						size="sm"
						className="h-7 w-7 p-0"
						disabled={isFirst || pending}
						aria-label="Move up"
						onClick={() => move("up")}
					>
						<ArrowUp className="size-3.5" aria-hidden="true" />
					</Button>
					<Button
						type="button"
						variant="ghost"
						size="sm"
						className="h-7 w-7 p-0"
						disabled={isLast || pending}
						aria-label="Move down"
						onClick={() => move("down")}
					>
						<ArrowDown className="size-3.5" aria-hidden="true" />
					</Button>
					<Button
						type="button"
						variant="ghost"
						size="sm"
						className="h-7 w-7 p-0"
						disabled={pending}
						aria-label="Remove row"
						onClick={remove}
					>
						<Trash2 className="size-3.5" aria-hidden="true" />
					</Button>
				</>
			) : null}
			<Button
				type="button"
				variant="ghost"
				size="sm"
				className="h-7 w-7 p-0"
				aria-label={open ? "Hide row details" : "Show row details"}
				aria-expanded={open}
				onClick={() => setOpen(!open)}
			>
				{open ? (
					<ChevronDown className="size-3.5" aria-hidden="true" />
				) : (
					<ChevronRight className="size-3.5" aria-hidden="true" />
				)}
			</Button>
		</div>
	);
}

/**
 * "Club settings", pointed at the club whose agenda is open (#685).
 *
 * This editor is URL-scoped — it lives at `/club/$clubId/meeting/…/agenda`, so
 * the club it edits is whatever the path says. `/admin/club-settings` is
 * context-scoped: with no club named it resolves the workspace's ACTIVE club.
 * For a multi-club admin editing club B while their active club is A, those two
 * schemes crossed at this one link and sent them to A's settings, where
 * changing the Table Topics window left the agenda in front of them untouched.
 *
 * The club arrives as a PROP, threaded from the route. The first cut of #685
 * read the router's `$clubId` path param instead, and that was wrong in a way
 * this component could not see: `/club/$clubId`'s `beforeLoad` runs
 * `resolveClubOrRedirect`, which redirects unless the segment already equals the
 * club's SLUG. So the param is a slug by the time anything here renders, the
 * link emitted `?club=<slug>`, the settings route matched it against UUIDs, and
 * every viewer was bounced to `/dashboard` — the link worked for single-club
 * admins before that change and for nobody after it. Taking the value as a prop
 * makes its provenance a compile-time fact instead of an assumption about where
 * the component happens to be mounted; `club.$clubId.tsx` returns
 * `clubUuid: club.id` into route context for exactly this.
 *
 * The route re-checks the id against the viewer's own admin clubs, so this is a
 * hint about which club is meant, not a grant.
 */
/** The coloured dot before a timing mark (#1772). Decoration only: the word
 *  after it names the colour, so the text stays in the ink it always had. */
function SignalDot({ tone }: { tone: "green" | "yellow" | "red" }) {
	const cls = {
		green: "text-timer-green",
		yellow: "text-timer-yellow",
		red: "text-timer-red",
	}[tone];
	return (
		<span aria-hidden="true" data-testid="signal-dot" className={cls}>
			●
		</span>
	);
}

function ClubSettingsLink({ clubUuid }: { clubUuid: string }) {
	return (
		<Link
			to="/admin/club-settings"
			search={{ club: clubUuid }}
			className="text-primary underline underline-offset-2 hover:text-primary"
		>
			Club settings
		</Link>
	);
}

/** Everything a row carries that the four columns do not: the note, the role
 *  binding, the per-holder flag and the timer card's three marks. */
function RowDetail({
	clubUuid,
	row,
	roles,
	editable,
	perHolder,
	isRoleRow,
	detail,
	setDetail,
	commitDetail,
	markGreen,
	setMarkGreen,
	markYellow,
	setMarkYellow,
	markRed,
	setMarkRed,
	commitMarks,
	setClubGoverned,
	onUpdateRow,
}: {
	clubUuid: string;
	row: AgendaDraftRow;
	roles: AgendaDraftRole[];
	editable: boolean;
	perHolder: boolean;
	isRoleRow: boolean;
	detail: string;
	setDetail: (next: string) => void;
	commitDetail: () => Promise<void>;
	markGreen: string;
	setMarkGreen: (next: string) => void;
	markYellow: string;
	setMarkYellow: (next: string) => void;
	markRed: string;
	setMarkRed: (next: string) => void;
	commitMarks: () => Promise<void>;
	setClubGoverned: (clubGoverned: boolean) => Promise<void>;
	onUpdateRow: (rowId: string, patch: RowPatch) => Promise<unknown>;
}) {
	// The Table Topics segment's marks come from CLUB settings and are
	// re-derived on every render (#679), so an edit here would be accepted,
	// stored, and then silently discarded by every surface that prints it.
	//
	// The SAME function the render path uses, imported rather than re-typed. The
	// first cut hand-wrote its conditions here instead; the copies drifted
	// immediately, and the row in the gap got its inputs disabled by this file
	// while the server refreshed nothing — three blank locked fields and no way
	// back. A predicate two files state separately is the shape this repo keeps
	// getting burned by.
	//
	// The values shown are already the club's: `loadAgendaDraft` refreshes the
	// rows it hands over.
	//
	// Since #683 the predicate reads a STORED column rather than inferring from
	// the row's marks, which is what makes the two controls below possible at
	// all: an inferred answer could not be turned off, because the only way to
	// stop matching was to clear the very fields the match had hidden.
	const marksFromClub = isTableTopicsSegment(row);
	return (
		<tr className="border-b bg-muted/20">
			<td />
			<td colSpan={4} className="py-3 pr-2">
				<div className="flex flex-col gap-3">
					<div className="flex flex-col gap-1">
						<Label htmlFor={`${row.id}-detail`}>Note</Label>
						{/* A textarea, not an input: each line of a note prints on its
						    own line of the agenda and becomes its own bullet on the
						    slides, and an <input> cannot hold the line break. */}
						<Textarea
							id={`${row.id}-detail`}
							aria-label="Row note"
							value={detail}
							disabled={!editable}
							maxLength={MAX_TEMPLATE_DETAIL_CHARS}
							rows={2}
							onChange={(e) => setDetail(e.target.value)}
							onBlur={() => void commitDetail()}
						/>
					</div>

					{isRoleRow ? (
						<div className="flex flex-col gap-1">
							<Label htmlFor={`${row.id}-role`}>Role</Label>
							<select
								id={`${row.id}-role`}
								aria-label="Row role"
								className="h-9 rounded-md border border-input bg-transparent px-3 text-sm disabled:cursor-not-allowed disabled:opacity-50"
								value={row.roleKey ?? ""}
								disabled={!editable}
								// Both keys move TOGETHER. `repeatsRoleKey` is the
								// once/per-holder flag and a per-holder row must repeat over
								// the exact role it names (D4) — patching `roleKey` alone is
								// what let two clicks author a row that prints once per holder
								// of the OLD role, numbered and naming nobody, while this
								// editor's own label still read "One row". The server refuses
								// that merge now, so sending one key alone would simply fail
								// here.
								onChange={(e) => {
									const next = e.target.value === "" ? null : e.target.value;
									void runAction(() =>
										onUpdateRow(row.id, {
											roleKey: next,
											// "Nobody" clears both: with no role the checkbox
											// below is hidden, so a leftover repeat key would
											// have no UI path back out.
											repeatsRoleKey: perHolder ? next : null,
										}),
									);
								}}
							>
								<option value="">Nobody</option>
								{roles.map((r) => (
									<option key={r.key} value={r.key}>
										{r.name}
									</option>
								))}
							</select>
						</div>
					) : null}

					{isRoleRow && row.roleKey != null ? (
						<label className="flex items-center gap-2 text-sm">
							<input
								type="checkbox"
								checked={perHolder}
								disabled={!editable}
								onChange={(e) => {
									const checked = e.target.checked;
									void runAction(() =>
										onUpdateRow(row.id, {
											// The row's OWN key, never another role's — that is the
											// whole of the per-holder rule.
											repeatsRoleKey: checked ? row.roleKey : null,
										}),
									);
								}}
							/>
							{perHolder ? "One row per person holding this role" : "One row"}
						</label>
					) : null}

					{marksFromClub ? (
						// NOT three disabled number boxes. The marks are float MINUTES, so a
						// 1:00–2:45 club renders yellow as 1.8833333333333333 in a narrow
						// numeric cell — and once the field is read-only that is simply a
						// wrong-looking number the officer cannot correct. Clocks are the
						// units they typed the rule in, and they are what every printed
						// surface shows. `formatTimingClock` takes MINUTES, which is what
						// these columns hold.
						//
						// Read-only TEXT rather than `readOnly` inputs: there is nothing to
						// select or copy that the sentence below does not already say, and a
						// focusable field that refuses every keystroke is a worse answer to
						// "why can't I type here" than not offering the field.
						<div
							className="flex flex-col gap-1"
							data-testid={`agenda-row-club-marks-${row.id}`}
						>
							<span className="font-semibold text-sm">Timing</span>
							<p className="text-sm tabular-nums" data-testid="club-marks-line">
								<SignalDot tone="green" /> Green{" "}
								{formatTimingClock(row.markGreen)} · <SignalDot tone="yellow" />{" "}
								Yellow {formatTimingClock(row.markYellow)} ·{" "}
								<SignalDot tone="red" /> Red {formatTimingClock(row.markRed)}
							</p>
							<p className="text-muted-foreground text-xs">
								Set once for the whole club, not per meeting — every agenda, the
								projected deck and the Timer's card read the same window. Change
								it in <ClubSettingsLink clubUuid={clubUuid} /> under Table
								Topics speaking limits.
							</p>
							{/* The way back (#683). Until this existed, governance was a
							    one-way door: the only exit was deleting the row and adding a
							    new one, which loses its label, its note, its minutes and its
							    place in the agenda. The three marks travel WITH the patch, so
							    the numbers the officer was just looking at are the ones the
							    inputs open on — the stored copy can still be the
							    materialisation snapshot, and having it jump to a different
							    window at the moment of un-governing would read as the app
							    changing their timing for them. */}
							<Button
								type="button"
								variant="outline"
								size="sm"
								className="self-start"
								disabled={!editable}
								onClick={() => void setClubGoverned(false)}
							>
								Use a different window for this meeting
							</Button>
						</div>
					) : (
						<div className="grid grid-cols-3 gap-3">
							<div className="flex flex-col gap-1">
								<Label htmlFor={`${row.id}-green`}>Green at</Label>
								<Input
									id={`${row.id}-green`}
									aria-label="Green mark minute"
									type="number"
									// Fractional minutes are the norm on these three, not an
									// edge case — the evaluation window is 2 / 2.5 / 3. Without
									// this the browser's own validation rejects a half minute
									// before `commitMarks` ever runs.
									step="any"
									min={0}
									max={MAX_BEAT_MINUTES}
									value={markGreen}
									disabled={!editable}
									onChange={(e) => setMarkGreen(e.target.value)}
									onBlur={() => void commitMarks()}
								/>
							</div>
							<div className="flex flex-col gap-1">
								<Label htmlFor={`${row.id}-yellow`}>Yellow at</Label>
								<Input
									id={`${row.id}-yellow`}
									aria-label="Yellow mark minute"
									type="number"
									// Fractional minutes are the norm on these three, not an
									// edge case — the evaluation window is 2 / 2.5 / 3. Without
									// this the browser's own validation rejects a half minute
									// before `commitMarks` ever runs.
									step="any"
									min={0}
									max={MAX_BEAT_MINUTES}
									value={markYellow}
									disabled={!editable}
									onChange={(e) => setMarkYellow(e.target.value)}
									onBlur={() => void commitMarks()}
								/>
							</div>
							<div className="flex flex-col gap-1">
								<Label htmlFor={`${row.id}-red`}>Red at</Label>
								<Input
									id={`${row.id}-red`}
									aria-label="Red mark minute"
									type="number"
									// Fractional minutes are the norm on these three, not an
									// edge case — the evaluation window is 2 / 2.5 / 3. Without
									// this the browser's own validation rejects a half minute
									// before `commitMarks` ever runs.
									step="any"
									min={0}
									max={MAX_BEAT_MINUTES}
									value={markRed}
									disabled={!editable}
									onChange={(e) => setMarkRed(e.target.value)}
									onBlur={() => void commitMarks()}
								/>
							</div>
						</div>
					)}

					{/* The door the other way (#683). An un-govern that could not be
					    reversed would be the same trap as the governance it undoes, one
					    click further along — and this is the row the club's window is
					    FOR, so "put it back" has to be an offer rather than something
					    the officer reconstructs by typing the club's numbers in. Offered
					    only on a row the club's window could actually govern, and the
					    server refuses the rest (`assertGovernable`). */}
					{!marksFromClub && isClubGovernable(row) ? (
						<Button
							type="button"
							variant="outline"
							size="sm"
							className="self-start"
							disabled={!editable}
							onClick={() => void setClubGoverned(true)}
						>
							Follow the club's Table Topics window
						</Button>
					) : null}
				</div>
			</td>
		</tr>
	);
}

/** What a role-removal confirmation is currently doing. `idle` renders no
 *  dialog at all. */
type RolePhase =
	| { kind: "idle" }
	| { kind: "checking"; role: AgendaDraftRole }
	| { kind: "confirming"; role: AgendaDraftRole; holders: ReleasedHolder[] }
	| { kind: "failed"; role: AgendaDraftRole; message: string };

function RolesPanel({
	roles,
	attachable,
	editable,
	onAddRole,
	planRoleRemoval,
	onRemoveRole,
}: {
	roles: AgendaDraftRole[];
	/** The club's bank minus what this agenda already declares (#802) — see
	 *  `attachableBankRoles`. Empty means the whole bank is already here. */
	attachable: AttachableRole[];
	editable: boolean;
	onAddRole: (role: NewAgendaRole) => Promise<unknown>;
	planRoleRemoval: (roleKey: string) => Promise<ReleasedHolder[]>;
	onRemoveRole: (roleKey: string) => Promise<unknown>;
}) {
	const [phase, setPhase] = useState<RolePhase>({ kind: "idle" });
	const [confirmBusy, setConfirmBusy] = useState(false);
	const [name, setName] = useState("");
	const [category, setCategory] =
		useState<AgendaDraftRole["category"]>("functionary");
	const [defaultCount, setDefaultCount] = useState("1");
	const [isSpeakerRole, setIsSpeakerRole] = useState(false);
	const [addBusy, setAddBusy] = useState(false);
	const [pickedKey, setPickedKey] = useState("");
	const [attachBusy, setAttachBusy] = useState(false);

	const [standing, nonStanding] = useMemo(
		() => [
			attachable.filter((r) => r.standing),
			attachable.filter((r) => !r.standing),
		],
		[attachable],
	);

	/**
	 * Attach a bank role this agenda does not yet declare.
	 *
	 * Goes through the SAME `onAddRole` the create form below uses, so no
	 * second server fn exists to get wrong — but it sends the bank row's KEY,
	 * and that is what makes it the attach path rather than a name lookup
	 * (#836). The name it carries was read at PAGE LOAD: resolved by name, a
	 * club renaming this role before the click forked it, and one that also
	 * gave the old name to a different role attached THAT one, silently. A key
	 * is stable across a rename, and a key that no longer resolves is refused
	 * rather than guessed at. Same `role_definitions.id` either way, so the
	 * assign picker's "last served" carries the club's whole history for it.
	 *
	 * `category` / `defaultCount` / `isSpeakerRole` are sent from the bank row
	 * and IGNORED by the attach path, which takes all three off the bank row it
	 * resolved; they are there because the input shape requires them.
	 */
	async function attachRole(role: AttachableRole) {
		setAttachBusy(true);
		try {
			await onAddRole({
				key: role.key,
				name: role.name,
				category: role.category,
				defaultCount: role.defaultCount,
				isSpeakerRole: role.isSpeakerRole,
			});
			setPickedKey("");
		} catch (err) {
			toast.error(errMessage(err));
		} finally {
			setAttachBusy(false);
		}
	}

	/**
	 * Removing a role releases its slots, and the app never tells a released
	 * holder itself (ADR-0028: a human sends every message). The officer must,
	 * and only before the slot is gone can they see who to tell. So this leads
	 * with names, exactly like `MeetingTemplateDialog`, and only asks for a
	 * SECOND confirm when someone is actually affected. Nothing claimed → one
	 * click removes it.
	 */
	async function startRemove(role: AgendaDraftRole) {
		setPhase({ kind: "checking", role });
		try {
			const holders = await planRoleRemoval(role.key);
			if (holders.length === 0) {
				await onRemoveRole(role.key);
				setPhase({ kind: "idle" });
			} else {
				setPhase({ kind: "confirming", role, holders });
			}
		} catch (err) {
			setPhase({ kind: "failed", role, message: errMessage(err) });
		}
	}

	async function confirmRemove() {
		if (phase.kind !== "confirming") return;
		setConfirmBusy(true);
		try {
			await onRemoveRole(phase.role.key);
			setPhase({ kind: "idle" });
		} catch (err) {
			if (isRoleAlreadyGone(err)) {
				// A double-clicked confirm, or another tab already removed it —
				// the role is gone either way, so this reads as success rather
				// than surfacing the raw server message.
				toast.message(`"${phase.role.name}" was already removed.`);
				setPhase({ kind: "idle" });
			} else {
				setPhase({
					kind: "failed",
					role: phase.role,
					message: errMessage(err),
				});
			}
		} finally {
			setConfirmBusy(false);
		}
	}

	async function submitAddRole(e: React.FormEvent) {
		e.preventDefault();
		if (name.trim() === "") return;
		setAddBusy(true);
		try {
			await onAddRole({
				name: name.trim(),
				category,
				defaultCount: parseIntOrNull(defaultCount) ?? 0,
				isSpeakerRole,
			});
			setName("");
			setCategory("functionary");
			setDefaultCount("1");
			setIsSpeakerRole(false);
		} catch (err) {
			toast.error(errMessage(err));
		} finally {
			setAddBusy(false);
		}
	}

	const activeRole = phase.kind === "idle" ? null : phase.role;

	return (
		<div className="flex flex-col gap-4 rounded-lg border p-3">
			<h2 className="font-semibold text-sm">Roles</h2>
			<ul aria-label="On this agenda" className="flex flex-col gap-1">
				{roles.map((role) => (
					<li
						key={role.key}
						className="flex items-center justify-between gap-2 text-sm"
					>
						<span>
							{role.name}{" "}
							<span className="text-muted-foreground text-xs">
								({CATEGORY_LABELS[role.category]}, {role.defaultCount}{" "}
								{role.defaultCount === 1 ? "slot" : "slots"})
							</span>
						</span>
						{editable ? (
							<Button
								type="button"
								variant="ghost"
								size="sm"
								// One removal flow at a time: without this, a fast double
								// click fires `planRoleRemoval` twice, and on an unclaimed
								// role (the one-click path) that races two `onRemoveRole`
								// calls for the same key.
								disabled={phase.kind !== "idle"}
								onClick={() => startRemove(role)}
							>
								Remove {role.name}
							</Button>
						) : null}
					</li>
				))}
			</ul>

			{/* The picker #802 exists for. Before it, the only way to put a role on
			    an agenda was to TYPE a name you already knew, so an officer could
			    not see what their own club has — and `timer`, `ah_counter`,
			    `grammarian` and `vote_counter` are never a beat's own `roleKey`, so
			    a standard meeting's materialised agenda declares five roles and
			    lists five, with those four reachable only by someone who had been
			    told they exist.

			    A `<select>` rather than a row of buttons: this panel has to stay
			    usable at 400px, and a club's bank runs past a dozen roles. The
			    non-standing ones are grouped into their own `<optgroup>`, which is
			    the mark AC 1 asks for — a role that arrived from a contest, or that
			    someone typed into another night's agenda, is perfectly attachable
			    but should not read as part of the club's weekly shape. */}
			{editable && attachable.length > 0 ? (
				<div className="flex flex-col gap-1">
					<Label htmlFor="attach-club-role">From your club's roles</Label>
					<div className="flex flex-wrap items-center gap-2">
						<select
							id="attach-club-role"
							className="h-9 min-w-0 flex-1 rounded-md border border-input bg-transparent px-3 text-sm"
							value={pickedKey}
							onChange={(e) => setPickedKey(e.target.value)}
						>
							<option value="">Choose a role…</option>
							{standing.map((role) => (
								<option key={role.key} value={role.key}>
									{role.name} ({CATEGORY_LABELS[role.category]},{" "}
									{role.defaultCount}{" "}
									{role.defaultCount === 1 ? "slot" : "slots"})
								</option>
							))}
							{nonStanding.length > 0 ? (
								<optgroup label="Not on standard meetings">
									{nonStanding.map((role) => (
										<option key={role.key} value={role.key}>
											{role.name} ({CATEGORY_LABELS[role.category]},{" "}
											{role.defaultCount}{" "}
											{role.defaultCount === 1 ? "slot" : "slots"})
										</option>
									))}
								</optgroup>
							) : null}
						</select>
						<Button
							type="button"
							size="sm"
							disabled={attachBusy || pickedKey === ""}
							onClick={() => {
								const role = attachable.find((r) => r.key === pickedKey);
								if (role) void attachRole(role);
							}}
						>
							{attachBusy ? (
								<Loader2 className="size-4 animate-spin" aria-hidden="true" />
							) : null}
							Add to agenda
						</Button>
					</div>
					<p className="text-muted-foreground text-xs">
						Adding one here puts it on this agenda only. It stays exactly as the
						club has it — nothing about the role itself changes.
					</p>
				</div>
			) : null}

			{editable ? (
				<form
					className="flex flex-wrap items-end gap-2"
					onSubmit={submitAddRole}
				>
					<div className="flex w-full flex-col gap-1">
						<h3 className="font-semibold text-sm">Create a new role</h3>
						<p className="text-muted-foreground text-xs">
							Only for a role your club does not have yet. It joins the club's
							roles, off the standard meeting shape.
						</p>
					</div>
					<div className="flex flex-col gap-1">
						<Label htmlFor="new-role-name">New role name</Label>
						<Input
							id="new-role-name"
							value={name}
							maxLength={MAX_TEMPLATE_LABEL_CHARS}
							onChange={(e) => setName(e.target.value)}
						/>
					</div>
					<div className="flex flex-col gap-1">
						<Label htmlFor="new-role-category">Category</Label>
						<select
							id="new-role-category"
							className="h-9 rounded-md border border-input bg-transparent px-3 text-sm"
							value={category}
							onChange={(e) =>
								setCategory(e.target.value as AgendaDraftRole["category"])
							}
						>
							{Object.entries(CATEGORY_LABELS).map(([value, label]) => (
								<option key={value} value={value}>
									{label}
								</option>
							))}
						</select>
					</div>
					<div className="flex flex-col gap-1">
						<Label htmlFor="new-role-count">Places</Label>
						<Input
							id="new-role-count"
							type="number"
							min={0}
							max={MAX_ROLE_REPEAT_SLOTS}
							value={defaultCount}
							onChange={(e) => setDefaultCount(e.target.value)}
							className="w-20"
						/>
					</div>
					<label className="flex items-center gap-2 text-sm">
						<input
							type="checkbox"
							checked={isSpeakerRole}
							onChange={(e) => setIsSpeakerRole(e.target.checked)}
						/>
						Speaking role
					</label>
					<Button
						type="submit"
						size="sm"
						disabled={addBusy || name.trim() === ""}
					>
						{addBusy ? (
							<Loader2 className="size-4 animate-spin" aria-hidden="true" />
						) : null}
						Add role
					</Button>
				</form>
			) : null}

			<Dialog
				open={phase.kind !== "idle"}
				onOpenChange={(open) => {
					if (!open) setPhase({ kind: "idle" });
				}}
			>
				<DialogContent className="sm:max-w-md">
					<DialogHeader>
						<DialogTitle>Remove {activeRole?.name ?? "role"}?</DialogTitle>
					</DialogHeader>

					{phase.kind === "checking" ? (
						<p className="flex items-center gap-2 text-muted-foreground text-sm">
							<Loader2 className="size-4 animate-spin" aria-hidden="true" />
							Checking who holds this role…
						</p>
					) : null}

					{phase.kind === "failed" ? (
						<p className="text-destructive text-sm">{phase.message}</p>
					) : null}

					{phase.kind === "confirming" ? (
						// Named once, in one sentence — every holder here loses the SAME
						// role (the one being removed), so a second per-holder list would
						// just repeat the role name back at them. Plain text, never a
						// link: the unlayered `a` rule in src/styles.css beats any
						// layered utility here.
						<div className="flex gap-2 text-sm">
							<TriangleAlert
								className="mt-0.5 size-4 shrink-0 text-destructive"
								aria-hidden="true"
							/>
							<div>
								<p className="font-semibold">
									{joinNames(phase.holders.map((h) => h.name))} will lose{" "}
									{phase.role.name}.
								</p>
								<p className="text-muted-foreground">
									They won't be told automatically — message them after you
									remove it.
								</p>
							</div>
						</div>
					) : null}

					<DialogFooter className="gap-2">
						<Button
							type="button"
							variant="outline"
							disabled={confirmBusy}
							onClick={() => setPhase({ kind: "idle" })}
						>
							Cancel
						</Button>
						{phase.kind === "confirming" ? (
							<Button
								type="button"
								variant="destructive"
								disabled={confirmBusy}
								onClick={confirmRemove}
							>
								{confirmBusy ? (
									<Loader2 className="size-4 animate-spin" aria-hidden="true" />
								) : null}
								Remove anyway
							</Button>
						) : null}
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</div>
	);
}
