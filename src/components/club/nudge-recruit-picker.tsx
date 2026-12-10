import { useMemo, useState } from "react";
import {
	PICKER_SHEET_CLASS,
	PickerHistory,
	pickerNameClass,
	reviveRecency,
} from "#/components/club/member-picker-parts";
import { NudgeButtons } from "#/components/club/nudge-buttons";
import { PersonPicker } from "#/components/club/person-picker";
import { Button } from "#/components/ui/button";
import {
	Sheet,
	SheetContent,
	SheetDescription,
	SheetHeader,
	SheetTitle,
	SheetTrigger,
} from "#/components/ui/sheet";
import { buildPickerRows, pickerTier } from "#/lib/agenda";
import type { EvaluatorFormBrief } from "#/lib/evaluator-form";
import { type PersonalNudgeBase, personalNudgeUrl } from "#/lib/nudge";
import type { ContactMethod } from "#/lib/preferred-contact";
import type { RoleDuty } from "#/lib/role-duties";

export interface RecruitTarget {
	id: string;
	name: string;
	/** What to call them in a draft, when it isn't the first token of `name`
	 *  (#486). Null ⇒ fall back to that first token. */
	preferredName: string | null;
	phone: string | null;
	email: string | null;
	/** The EFFECTIVE preferred contact (#1093). */
	preferredContact?: ContactMethod | null;
	/** Member has marked themselves Not Available for this meeting. */
	notAvailable: boolean;
	/** Role this member already holds in this meeting, if any. */
	alreadyRole: string | null;
	/** VPE has recorded this member as contacted for this recruiting effort. */
	contacted: boolean;
}

/**
 * Pure annotation of the recruiting pool (#37, Q3): every active member is
 * INCLUDED (never filtered) and flagged — the VPE decides whom to personally
 * ask; the flags only inform. There is no positive "available" flag because the
 * data has no such signal (only "marked unavailable" or silence).
 */
export function buildRecruitTargets(
	roster: {
		id: string;
		name: string;
		preferredName?: string | null;
		phone?: string | null;
		email?: string | null;
		preferredContact?: ContactMethod | null;
	}[],
	unavailableIds: ReadonlySet<string>,
	roleByMemberId: Readonly<Record<string, string>>,
	contactedIds: ReadonlySet<string> = new Set(),
): RecruitTarget[] {
	return roster.map((m) => ({
		id: m.id,
		name: m.name,
		preferredName: m.preferredName ?? null,
		phone: m.phone ?? null,
		email: m.email ?? null,
		preferredContact: m.preferredContact ?? null,
		notAvailable: unavailableIds.has(m.id),
		alreadyRole: roleByMemberId[m.id] ?? null,
		contacted: contactedIds.has(m.id),
	}));
}

/**
 * Open-slot recruiting picker (#37, #1727). A sheet laid out like the Assign
 * sheet: the same member rows, order and role history, annotated but never
 * filtered, and no guests (a nudge goes to members only). On pick, shows that
 * member's WhatsApp/Email RECRUIT draft (or the no-contact state). The app
 * drafts; the VPE sends.
 */
export function NudgeRecruitPicker({
	roleName,
	duties,
	evaluating,
	meetingDate,
	shareUrl,
	personalNudgeBase,
	targets,
	roleRecency,
	onContacted,
	onUncontacted,
}: {
	roleName: string;
	/** What this OPEN role still owes (#667) — already filtered by the registry's
	 *  `done`, so a Toastmaster ask stays quiet about a theme somebody has
	 *  already set. Per-ROLE rather than per-target: nobody holds the slot yet,
	 *  so the only completions that can suppress a clause are the meeting-wide
	 *  ones the caller already resolved. */
	duties?: readonly RoleDuty[];
	/** The speaker an open Evaluator slot evaluates and their form (#1163), from
	 *  `evaluatorFormBrief`. Threaded to the draft; null when no speaker is set. */
	evaluating?: EvaluatorFormBrief | null;
	meetingDate: string;
	shareUrl: string;
	/** Where the draft's personal link points (#667). The `?as=` seed is built
	 *  per PICKED member, which is why this is the base and not a finished URL. */
	personalNudgeBase?: PersonalNudgeBase | null;
	targets: RecruitTarget[];
	/** memberId → ISO date they last held THIS role (`roleRecency[roleId]`), for
	 *  the same history line Assign shows. Absent ⇒ every row reads "Never". */
	roleRecency?: Readonly<Record<string, string>>;
	/** Mark a member contacted (auto-fired on nudge tap, or manual toggle). `via`
	 *  distinguishes the nudge-draft tap ("nudge") from the manual checkbox
	 *  ("manual") for the activity log. */
	onContacted?: (memberId: string, via: "nudge" | "manual") => void;
	/** Manual toggle only — clear the contacted flag. */
	onUncontacted?: (memberId: string) => void;
}) {
	const [open, setOpen] = useState(false);
	const [picked, setPicked] = useState<RecruitTarget | null>(null);
	// Assign's own row builder, so the order and history cannot drift from it.
	const people = useMemo(() => {
		const byId = new Map(targets.map((t) => [t.id, t]));
		const targetOf = (id: string): RecruitTarget => {
			const t = byId.get(id);
			if (!t) throw new Error(`no recruit target for row ${id}`);
			return t;
		};
		const roleByMemberId: Record<string, string> = {};
		for (const t of targets) {
			if (t.alreadyRole) roleByMemberId[t.id] = t.alreadyRole;
		}
		return buildPickerRows(
			targets,
			roleByMemberId,
			targets.filter((t) => t.notAvailable).map((t) => t.id),
			reviveRecency(roleRecency),
		).map((row) => ({
			kind: "member" as const,
			id: row.id,
			name: row.name,
			preferredName: row.preferredName,
			rank: pickerTier(row),
			row,
			target: targetOf(row.id),
		}));
	}, [targets, roleRecency]);
	// `picked` is a point-in-time snapshot from the moment it was selected; once
	// onContacted/onUncontacted flip `contacted` upstream, `targets` changes but
	// the frozen `picked` object doesn't. Re-derive the live record each render
	// so the open detail panel (the "Contacted" checkbox) stays current.
	const livePicked = picked
		? (targets.find((t) => t.id === picked.id) ?? picked)
		: null;

	return (
		<>
			<Sheet
				open={open}
				onOpenChange={(v) => {
					setOpen(v);
					if (!v) setPicked(null);
				}}
			>
				{/* The trigger lets Radix return focus to this button on close. */}
				<SheetTrigger asChild>
					<Button size="sm" variant="outline">
						Nudge someone
					</Button>
				</SheetTrigger>
				<SheetContent side="bottom" className={PICKER_SHEET_CLASS}>
					<SheetHeader>
						<SheetTitle>Nudge {roleName}</SheetTitle>
						<SheetDescription>
							Pick a member to ask. You send the message; nothing goes out from
							here.
						</SheetDescription>
					</SheetHeader>
					<div className="px-4 pb-4">
						{livePicked ? (
							<div className="space-y-2">
								<div className="text-sm font-semibold">{livePicked.name}</div>
								<NudgeButtons
									name={livePicked.name}
									preferredName={livePicked.preferredName}
									phone={livePicked.phone}
									email={livePicked.email}
									preferredContact={livePicked.preferredContact}
									roleName={roleName}
									duties={duties}
									evaluating={evaluating}
									meetingDate={meetingDate}
									shareUrl={shareUrl}
									personalUrl={
										personalNudgeBase
											? personalNudgeUrl(personalNudgeBase, livePicked.id)
											: null
									}
									mode="recruit"
									onContacted={() => onContacted?.(livePicked.id, "nudge")}
								/>
								<label className="flex items-center gap-2 text-xs">
									<input
										type="checkbox"
										checked={livePicked.contacted}
										onChange={(e) =>
											e.target.checked
												? onContacted?.(livePicked.id, "manual")
												: onUncontacted?.(livePicked.id)
										}
									/>
									Contacted
								</label>
								<Button
									size="sm"
									variant="ghost"
									onClick={() => setPicked(null)}
								>
									← Back to list
								</Button>
							</div>
						) : (
							<PersonPicker
								people={people}
								placeholder="Search members…"
								emptyText="No members found."
								onPick={(p) => setPicked(p.target)}
								nameClassName={(p) => pickerNameClass(p.row)}
								renderSubline={(p) => <PickerHistory row={p.row} />}
								renderMeta={(p) => {
									const t = p.target;
									return (
										<span className="flex flex-wrap items-center justify-end">
											{t.notAvailable ? (
												<span className="ml-2 text-xs text-warning-strong">
													Not available
												</span>
											) : null}
											{t.alreadyRole ? (
												<span className="ml-2 text-xs text-muted-foreground">
													Already: {t.alreadyRole}
												</span>
											) : null}
											{t.contacted ? (
												<span className="ml-2 text-xs text-success-strong">
													Contacted
												</span>
											) : null}
											{!t.phone && !t.email ? (
												<span className="ml-2 text-xs text-muted-foreground">
													no contact
												</span>
											) : null}
										</span>
									);
								}}
							/>
						)}
					</div>
				</SheetContent>
			</Sheet>
		</>
	);
}
