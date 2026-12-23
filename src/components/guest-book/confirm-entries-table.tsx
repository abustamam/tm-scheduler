/**
 * The editable table on the guest-book confirm page (#806).
 *
 * Presentational and router-free on purpose: it takes a view and an `onEdit`
 * callback and owns no server call, so a component test can render it and
 * assert the thing that matters — that every value here is UNMASKED, including
 * the ambiguity candidates — without a router context or a mocked `#/db`.
 *
 * ## Unmasked, deliberately
 *
 * The MCP tool masks everything it returns, because tool results are
 * transcribed into an LLM provider's conversation history. This page is the
 * opposite case: an authenticated admin of the club, checking what an LLM read
 * off handwriting against the paper page in front of them. A masked email is
 * unverifiable, which would make the whole feature pointless — and an email is
 * routinely the only thing distinguishing two guests with the same name, which
 * is exactly the question an `AMBIGUOUS_GUEST` line is asking.
 *
 * ## The horizontal scroller is load-bearing
 *
 * Six columns do not fit a phone, and a phone is where a club officer actually
 * transcribes a guest book. The table sits in its own `overflow-x-auto` box
 * with a `min-w` floor so the columns keep their shape and the BOX scrolls —
 * rather than the document, which would take the header, the summary and the
 * Apply button sideways with it.
 * `src/components/guest-book/confirm-table-geometry.test.ts` measures that in a
 * real browser at 375px, because jsdom performs no layout and every source grep
 * here is satisfied by a class string that lays out wrong.
 */
import { Button } from "#/components/ui/button";
import { Input } from "#/components/ui/input";
import type {
	PendingEntry,
	PendingEntryEdit,
	PendingEntryField,
} from "#/lib/guest-book-pending";
import { GUEST_CONTACT_REFUSAL_MESSAGES } from "#/lib/guest-contact";
import type {
	ConfirmBlockingItem,
	ConfirmGuestOption,
	ConfirmLine,
} from "#/server/guest-book-pending-logic";
import type {
	ContactNotSaved,
	GuestBookCandidate,
	GuestName,
} from "#/server/guest-book-plan";

/** What each outcome means, in the words a transcriber is thinking in. */
const OUTCOME_LABEL: Record<string, string> = {
	matched: "Existing guest",
	new: "New guest",
	ambiguous: "Needs an answer",
	already_present: "Already recorded",
};

type GuestCandidate = Extract<GuestBookCandidate, { kind: "guest" }>;
type MemberCandidate = Extract<GuestBookCandidate, { kind: "member" }>;

/** The candidates the officer may SELECT: guests only (#1658). */
export const guestOptionsOf = (candidates: GuestBookCandidate[]) =>
	candidates.filter((c): c is GuestCandidate => c.kind === "guest");

/** The candidates shown as a non-selectable hint: members. */
export const memberHintsOf = (candidates: GuestBookCandidate[]) =>
	candidates.filter((c): c is MemberCandidate => c.kind === "member");

/**
 * The select's value, or "" when the stored answer matches no option — a
 * controlled select holding a value with no option renders blank while the
 * model still carries the stale answer.
 */
export function selectValue(
	resolve: PendingEntry["resolve"],
	options: { guestId: string }[],
): string {
	if (resolve?.kind === "new") return "new";
	if (
		resolve?.kind === "existing" &&
		options.some((c) => c.guestId === resolve.guestId)
	) {
		return resolve.guestId;
	}
	return "";
}

const FIELD_LABEL = { email: "Email", phone: "Phone" } as const;

/** Why one detail on a line is not being saved, with both values when they differ. */
export function notSavedText(n: ContactNotSaved): string {
	const label = FIELD_LABEL[n.field];
	if (n.reason === "different") {
		if (n.fromEarlierLine) {
			return `An earlier line on this page saves ${label.toLowerCase()} ${n.onFile}. This line says ${n.value}. Not changed.`;
		}
		return `${label} on file is ${n.onFile}. This line says ${n.value}. Not changed.`;
	}
	const why =
		n.reason === "locked"
			? GUEST_CONTACT_REFUSAL_MESSAGES[n.refusal]
			: "Another guest in this club has it.";
	return `${label} ${n.value} will not be saved. ${why}`;
}

/** The result of choosing to rename, stated in full. */
export const renameText = (n: GuestName) =>
	`Rename to ${n.name}${n.preferredName ? `, goes by ${n.preferredName}` : ""}`;

/** One option in a guest picker: the name, goes-by name and contact. */
const optionText = (c: {
	name: string;
	preferredName?: string | null;
	email: string | null;
	phone: string | null;
}) =>
	[
		c.preferredName ? `${c.name} (${c.preferredName})` : c.name,
		c.email,
		c.phone,
	]
		.filter(Boolean)
		.join(" · ");

const CELL = "px-3 py-2 align-top";
const HEAD =
	"px-3 py-2 text-left text-xs font-bold tracking-[0.06em] text-muted-foreground uppercase";

export interface ConfirmEntriesTableProps {
	entries: PendingEntry[];
	lines: ConfirmLine[];
	blocking: ConfirmBlockingItem[];
	/** Every guest of the club, for pointing a `new` line at one of them. */
	guests: ConfirmGuestOption[];
	busy: boolean;
	onEdit: (edit: PendingEntryEdit) => void;
	/**
	 * The uncommitted text for a field, or `undefined` when there is none.
	 *
	 * `undefined` and not `""`: a field the reader has just CLEARED is a draft
	 * whose value is the empty string, and falling back to the stored value
	 * there would make the box refill itself as they typed.
	 */
	draft: (id: string, field: PendingEntryField) => string | undefined;
	onDraft: (id: string, field: PendingEntryField, value: string) => void;
}

export function ConfirmEntriesTable({
	entries,
	lines,
	blocking,
	guests,
	busy,
	onEdit,
	draft,
	onDraft,
}: ConfirmEntriesTableProps) {
	const lineFor = new Map(lines.map((l) => [l.entryId, l]));
	const blockingFor = new Map<string, ConfirmBlockingItem[]>();
	for (const item of blocking) {
		if (!item.entryId) continue;
		const list = blockingFor.get(item.entryId) ?? [];
		list.push(item);
		blockingFor.set(item.entryId, list);
	}

	function field(entry: PendingEntry, name: PendingEntryField) {
		const stored = entry[name] ?? "";
		return (
			<Input
				aria-label={`${name} for ${entry.name || "this line"}`}
				className="h-9 min-w-[8rem]"
				disabled={busy || Boolean(entry.dropped)}
				value={draft(entry.id, name) ?? stored}
				onChange={(e) => onDraft(entry.id, name, e.target.value)}
				onBlur={(e) => {
					const value = e.target.value.trim();
					if (value === stored) return;
					// A name has no empty form — the server's validator refuses one —
					// so put the stored value back rather than sending a rejection.
					if (name === "name" && !value) {
						onDraft(entry.id, name, stored);
						return;
					}
					onEdit({ kind: "field", id: entry.id, field: name, value });
				}}
			/>
		);
	}

	return (
		// The scroller. Its own box, so the page does not scroll sideways with it.
		//
		// `relative` is NOT decoration, and it is the whole fix. `overflow-x-auto`
		// clips a normal-flow child, but an ABSOLUTELY positioned descendant is
		// laid out against its nearest POSITIONED ancestor — and without one that
		// is the initial containing block, i.e. the viewport. The `sr-only` label
		// on the last column is exactly that: Tailwind's `sr-only` is
		// `position:absolute`, so it sat at the table's right edge, 861px into a
		// 375px screen, and dragged `documentElement.scrollWidth` out with it.
		// MEASURED at 375px: 861px of document scroll with the class absent, 375
		// with it present — the page scrolled sideways while the box that was
		// supposed to scroll was already clipping correctly, which is why this
		// reads as the table's bug and is not.
		<div className="relative w-full overflow-x-auto rounded-2xl border border-border bg-surface-raised">
			<table className="w-full min-w-[54rem] border-collapse text-sm">
				<thead>
					<tr className="border-b border-border bg-surface-soft">
						<th className={HEAD}>Name</th>
						<th className={HEAD}>Goes by</th>
						<th className={HEAD}>Email</th>
						<th className={HEAD}>Phone</th>
						<th className={HEAD}>What happens</th>
						<th className={HEAD}>
							<span className="sr-only">Include</span>
						</th>
					</tr>
				</thead>
				<tbody>
					{entries.map((entry) => {
						const line = lineFor.get(entry.id);
						const problems = blockingFor.get(entry.id) ?? [];
						const ambiguity = problems.find(
							(p) => p.code === "AMBIGUOUS_GUEST",
						);
						const candidates = guestOptionsOf(ambiguity?.candidates ?? []);
						// An unanswered ambiguity offers its own candidates. A `new`
						// line, and an answered one (so it can be undone), offers every
						// guest of the club.
						const answered = Boolean(entry.resolve);
						const showPicker =
							Boolean(ambiguity) || answered || line?.outcome === "new";
						const guestOptions = ambiguity && !answered ? candidates : guests;
						const memberHints = memberHintsOf(ambiguity?.candidates ?? []);
						return (
							<tr
								key={entry.id}
								data-entry-id={entry.id}
								className={`border-b border-border last:border-b-0 ${
									entry.dropped ? "opacity-50" : ""
								}`}
							>
								<td className={CELL}>{field(entry, "name")}</td>
								<td className={CELL}>{field(entry, "preferredName")}</td>
								<td className={CELL}>{field(entry, "email")}</td>
								<td className={CELL}>{field(entry, "phone")}</td>
								<td className={CELL}>
									{/* A FIXED width (#1895): a long email is one unbreakable word
									    and a `<select>` is as wide as its longest option, so an
									    auto column outgrew the phone's scroll box. */}
									<div className="w-64 [overflow-wrap:anywhere]">
										{entry.dropped ? (
											<span className="text-xs font-semibold text-muted-foreground">
												Dropped — this line will not be recorded
											</span>
										) : (
											<>
												<span className="text-xs font-bold text-foreground">
													{OUTCOME_LABEL[line?.outcome ?? ""] ?? "—"}
												</span>
												{line?.matchedName ? (
													<span className="block text-xs text-muted-foreground">
														On file as {line.matchedName}
													</span>
												) : null}
												{line?.changes?.email ? (
													<span className="block text-xs text-foreground">
														Will save email {line.changes.email}
													</span>
												) : null}
												{line?.changes?.phone ? (
													<span className="block text-xs text-foreground">
														Will save phone {line.changes.phone}
													</span>
												) : null}
												{line?.notSaved.map((n) => (
													<span
														key={n.field}
														className="mt-1 block text-xs text-muted-foreground"
													>
														{notSavedText(n)}
													</span>
												))}
												{line?.renameOffer && line.guestId ? (
													<label className="mt-1.5 flex items-start gap-2 text-xs text-foreground">
														<input
															type="checkbox"
															className="mt-0.5 size-4 shrink-0"
															disabled={busy}
															checked={entry.renameGuestId === line.guestId}
															onChange={(e) =>
																onEdit({
																	kind: "rename",
																	id: entry.id,
																	guestId: e.target.checked
																		? line.guestId
																		: null,
																})
															}
														/>
														<span>
															{renameText(line.renameOffer)}
															{line.renameFrom?.preferredName &&
															line.renameFrom.preferredName !==
																line.renameOffer.preferredName ? (
																<span className="block text-muted-foreground">
																	Replaces the goes-by name{" "}
																	{line.renameFrom.preferredName}.
																</span>
															) : null}
														</span>
													</label>
												) : null}
												{problems.map((p) => (
													<span
														key={`${p.code}-${p.message}`}
														className="mt-1 block text-xs font-semibold text-destructive"
													>
														{p.message}
													</span>
												))}
												{showPicker ? (
													<select
														aria-label={`Resolve ${entry.name}`}
														className="mt-1.5 h-9 w-full rounded-lg border border-border bg-surface-raised px-2 text-xs"
														disabled={busy}
														value={selectValue(entry.resolve, guestOptions)}
														onChange={(e) => {
															const v = e.target.value;
															onEdit({
																kind: "resolve",
																id: entry.id,
																resolve:
																	v === ""
																		? null
																		: v === "new"
																			? { kind: "new" }
																			: { kind: "existing", guestId: v },
															});
														}}
													>
														<option value="">
															{ambiguity
																? "Who is this?"
																: answered
																	? "Undo my answer"
																	: "Already a guest? Pick them"}
														</option>
														{/* UNMASKED — see the module header. */}
														{guestOptions.map((c) => (
															<option key={c.guestId} value={c.guestId}>
																{optionText(c)}
															</option>
														))}
														<option value="new">Someone new</option>
													</select>
												) : null}
												{/* A member is a hint, never an answer: picking one would
												    resolve the line to someone who is not a guest. */}
												{memberHints.map((c) => (
													<span
														key={c.memberId}
														className="mt-1 block text-xs text-muted-foreground"
													>
														Possibly member {optionText(c)}
													</span>
												))}
											</>
										)}
									</div>
								</td>
								<td className={`${CELL} whitespace-nowrap`}>
									<Button
										type="button"
										variant="ghost"
										size="sm"
										disabled={busy}
										onClick={() =>
											onEdit({
												kind: "dropped",
												id: entry.id,
												dropped: !entry.dropped,
											})
										}
									>
										{entry.dropped ? "Restore" : "Drop"}
									</Button>
								</td>
							</tr>
						);
					})}
				</tbody>
			</table>
		</div>
	);
}
