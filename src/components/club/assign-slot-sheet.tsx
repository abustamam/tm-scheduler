import { Loader2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import {
	PICKER_SHEET_CLASS,
	PickerHistory,
	pickerNameClass,
	reviveRecency,
} from "#/components/club/member-picker-parts";
import {
	PersonPicker,
	type PickerPerson,
} from "#/components/club/person-picker";
import { Badge } from "#/components/ui/badge";
import { Button } from "#/components/ui/button";
import { Input } from "#/components/ui/input";
import {
	Sheet,
	SheetContent,
	SheetDescription,
	SheetHeader,
	SheetTitle,
} from "#/components/ui/sheet";
import {
	type SignInIdentity,
	showWriteError,
} from "#/components/write-error-toast";
import { useOnlineStatus } from "#/hooks/use-online-status";
import {
	buildPickerRows,
	type PickerRow,
	pickerTier,
	resolveAssignAction,
} from "#/lib/agenda";
import { keptSpeechNote } from "#/lib/kept-speech-note";
import { assignGuestSlot } from "#/server/guests";
import { claimSlot, reassignSlot } from "#/server/slots";
import {
	assignRoleViaQueue,
	type OfflineMinutesHandle,
} from "./offline-role-writes";
import { useReturnPath } from "./sign-in-identity";
import { SignInPrompt } from "./sign-in-prompt";

type AssignPerson = PickerPerson &
	({ kind: "guest"; row?: undefined } | { kind: "member"; row: PickerRow });

type AssignSlot = {
	id: string;
	roleDefinitionId: string;
	status: "open" | "claimed" | "confirmed";
	isSpeakerRole: boolean;
	label: string;
	/** What a QUEUED assignment records (#1638): the role's name for the
	 *  conflict toast, and who the officer sees holding it now. Optional, and
	 *  only read with `offlineMinutes`. */
	roleName?: string;
	assigneeName?: string | null;
	assigneeId?: string | null;
	assigneeGuestId?: string | null;
	/** The speech the current holder has (#1712), for the "kept" note on the
	 *  reassign and guest-assign toasts. Null or absent: none. */
	speechTitle?: string | null;
};

/** roleDefinitionId → memberId → ISO date the member last held that role (#146). */
type RoleRecency = Record<string, Record<string, string>>;

export function AssignSlotSheet({
	slot,
	roster,
	roleByMemberId,
	unavailableIds,
	roleRecency,
	actorMemberId,
	canReassign = false,
	allowGuests = false,
	clubGuests = [],
	offlineMinutes,
	onOpenChange,
	onAssigned,
	signInIdentity,
}: {
	slot: AssignSlot | null;
	roster: {
		id: string;
		name: string;
		preferredName?: string | null;
		stage?: string;
	}[];
	roleByMemberId: Record<string, string>;
	unavailableIds: string[];
	roleRecency: RoleRecency;
	/** Who is asserting the CLAIM of an open slot — `claimSlot` still carries an
	 *  actor on the wire (the TMOD's asserted claim, #747). `reassignSlot` does
	 *  not: it reads the session (#763). */
	actorMemberId: string | null;
	/** The picked member: a sign-in refusal, and the reassign dead end, open the
	 *  one-tap sheet for them (#1863). Absent: `/signin`, as before. */
	signInIdentity?: SignInIdentity;
	/**
	 * May this viewer reassign a HELD slot (#1003)? `reassignSlot` refuses a
	 * caller with no session since #763, so a non-manager TMOD identified by a
	 * name-pick is offered the picker on an OPEN slot only, and a held one shows
	 * who holds it and how to get the control. Defaults FALSE (fail closed); the
	 * agenda passes `viewer.canReassignHeld`.
	 */
	canReassign?: boolean;
	/** Admin-only: offer the "assign a guest" path (#151). Never on the public
	 *  self-serve/TMOD view. */
	allowGuests?: boolean;
	/** Existing club guests to pick from (admin path only). */
	clubGuests?: {
		id: string;
		name: string;
		preferredName?: string | null;
		stage?: string;
	}[];
	/**
	 * The meeting route's one offline-write queue (#1638). With it, a member
	 * assignment goes through `offlineMinutes.mutate`: today's `claimSlot` /
	 * `reassignSlot` while online with nothing queued, a queued op otherwise.
	 * Guests cannot be assigned offline, so their options are hidden while the
	 * browser is offline or anything is waiting to drain. Without it the sheet
	 * calls the server directly, as it always did.
	 */
	offlineMinutes?: OfflineMinutesHandle;
	onOpenChange: (open: boolean) => void;
	onAssigned: () => void | Promise<void>;
}) {
	const [busy, setBusy] = useState(false);
	// `/` until mounted, then this page without `?as=`: safe in SSR (#1863).
	const returnPath = useReturnPath();
	const online = useOnlineStatus();
	const guestsAvailable =
		allowGuests &&
		(!offlineMinutes || (online && offlineMinutes.pendingCount === 0));
	// Revive the ISO recency for the role being assigned into Dates for the rows.
	const lastServedAt = slot
		? reviveRecency(roleRecency[slot.roleDefinitionId])
		: {};
	const rows = buildPickerRows(
		roster,
		roleByMemberId,
		unavailableIds,
		lastServedAt,
	);
	const people: AssignPerson[] = [
		...rows.map(
			(row): AssignPerson => ({
				kind: "member",
				id: row.id,
				name: row.name,
				preferredName: row.preferredName,
				rank: pickerTier(row),
				row,
			}),
		),
		...(guestsAvailable
			? clubGuests.map(
					(g): AssignPerson => ({
						kind: "guest",
						id: g.id,
						name: g.name,
						preferredName: g.preferredName,
						stage: g.stage,
						rank: 0,
					}),
				)
			: []),
	];
	const isReassign =
		slot !== null && resolveAssignAction(slot).kind === "reassign";
	// The visibility rule sits beside the claim-vs-reassign decision it guards:
	// a held slot's picker renders only where `reassignSlot` would accept it.
	const reassignBlocked = isReassign && !canReassign;

	/** The toast options carrying the kept-speech note, or none (#1712). */
	function keptNoteOptions() {
		if (!slot) return undefined;
		const note = keptSpeechNote({
			isSpeakerRole: slot.isSpeakerRole,
			assigneeId: slot.assigneeId ?? null,
			assigneeGuestId: slot.assigneeGuestId ?? null,
			assigneeName: slot.assigneeName ?? null,
			speechTitle: slot.speechTitle ?? null,
			isSelf:
				actorMemberId !== null && (slot.assigneeId ?? null) === actorMemberId,
		});
		return note ? { description: note } : undefined;
	}

	async function pick(memberId: string) {
		if (!slot || reassignBlocked) return;
		const action = resolveAssignAction(slot);
		if (action.kind === "claim" && !actorMemberId) {
			toast.error("Your account isn't linked to a club member yet.");
			return;
		}
		setBusy(true);
		try {
			// Today's exact call; `offlineMinutes` only decides whether it is made
			// now or queued.
			const direct = () =>
				action.kind === "claim"
					? claimSlot({
							data: {
								slotId: slot.id,
								memberId,
								actorMemberId,
								speakerDetails: action.speakerTba
									? { speechTitle: "TBA" }
									: undefined,
							},
						})
					: reassignSlot({ data: { slotId: slot.id, memberId } });
			if (offlineMinutes) {
				const row = roster.find((r) => r.id === memberId);
				await assignRoleViaQueue(offlineMinutes, {
					slot: {
						id: slot.id,
						roleName: slot.roleName ?? slot.label,
						assigneeName: slot.assigneeName ?? null,
						assigneeId: slot.assigneeId,
						assigneeGuestId: slot.assigneeGuestId,
					},
					member: { id: memberId, name: row?.name ?? null },
					// What today's call passes: the claim's actor, and none for a reassign.
					actorMemberId: action.kind === "claim" ? actorMemberId : null,
					// The speaker "TBA" the claim sends (a reassign sends none).
					speakerDetails:
						action.kind === "claim" && action.speakerTba
							? { speechTitle: "TBA" }
							: undefined,
					direct,
				});
			} else {
				await direct();
			}
			// The speech is unlinked only when the slot moves to a DIFFERENT person.
			const kept =
				isReassign && memberId !== slot.assigneeId
					? keptNoteOptions()
					: undefined;
			const message = isReassign ? "Role reassigned." : "Role assigned.";
			if (kept) toast.success(message, kept);
			else toast.success(message);
			await onAssigned();
		} catch (err) {
			showWriteError(err, "Something went wrong.", signInIdentity);
		} finally {
			setBusy(false);
		}
	}

	async function assignGuest(payload: {
		guestId?: string;
		newGuest?: { name: string; email?: string; phone?: string };
	}) {
		if (!slot) return;
		setBusy(true);
		try {
			// No actor on the wire: assignGuestSlot is admin-gated and credits the
			// membership the server resolved from the session (#396).
			await assignGuestSlot({ data: { slotId: slot.id, ...payload } });
			const kept = keptNoteOptions();
			if (kept) toast.success("Guest assigned.", kept);
			else toast.success("Guest assigned.");
			await onAssigned();
		} catch (err) {
			showWriteError(err, "Something went wrong.", signInIdentity);
		} finally {
			setBusy(false);
		}
	}

	function onCreateGuest(e: React.FormEvent<HTMLFormElement>) {
		e.preventDefault();
		const form = new FormData(e.currentTarget);
		const name = String(form.get("guestName") ?? "").trim();
		if (!name) {
			toast.error("A guest name is required.");
			return;
		}
		void assignGuest({
			newGuest: {
				name,
				email: String(form.get("guestEmail") ?? "").trim() || undefined,
				phone: String(form.get("guestPhone") ?? "").trim() || undefined,
			},
		});
	}

	return (
		<Sheet open={slot !== null} onOpenChange={onOpenChange}>
			<SheetContent side="bottom" className={PICKER_SHEET_CLASS}>
				<SheetHeader>
					<SheetTitle>
						{isReassign ? "Reassign" : "Assign"} {slot?.label ?? "role"}
					</SheetTitle>
					<SheetDescription className="flex items-center gap-2">
						Pick a member to fill this role.
						{busy ? <Loader2 className="size-4 animate-spin" /> : null}
					</SheetDescription>
				</SheetHeader>
				<div className="px-4 pb-4">
					{reassignBlocked ? (
						<SignInPrompt
							clubId={signInIdentity?.clubId}
							memberId={signInIdentity?.memberId}
							returnTo={returnPath}
							lead="Someone already holds this role. Sign in to reassign it."
							fallback={(text) => (
								<p className="text-sm text-muted-foreground">{text}</p>
							)}
						/>
					) : (
						<PersonPicker
							key={slot?.id ?? "closed"}
							people={people}
							disabled={busy}
							placeholder={
								guestsAvailable
									? "Search members and guests…"
									: "Search members…"
							}
							emptyText={
								guestsAvailable ? "No matching people." : "No members found."
							}
							onPick={(person) =>
								person.kind === "guest"
									? void assignGuest({ guestId: person.id })
									: void pick(person.id)
							}
							nameClassName={(person) =>
								person.row ? pickerNameClass(person.row) : undefined
							}
							renderSubline={(person) =>
								person.kind === "guest" ? null : (
									<PickerHistory row={person.row} />
								)
							}
							renderMeta={(person) =>
								person.kind === "guest" ? (
									<Badge variant="outline">Guest</Badge>
								) : (
									<span className="flex items-center gap-1">
										{person.row.currentRole ? (
											<Badge variant="secondary">
												{person.row.currentRole}
											</Badge>
										) : null}
										{person.row.unavailable ? (
											<Badge variant="outline">Not available</Badge>
										) : null}
									</span>
								)
							}
						/>
					)}

					{guestsAvailable && !reassignBlocked ? (
						<div className="mt-4 space-y-3 border-t pt-4">
							<p className="font-semibold text-sm">Add a new guest</p>
							<p className="text-muted-foreground text-xs">
								Guests aren't roster members — they won't appear in the member
								picker or roster.
							</p>
							<form onSubmit={onCreateGuest} className="space-y-2">
								<Input
									name="guestName"
									placeholder="New guest name"
									aria-label="New guest name"
									required
								/>
								<div className="grid grid-cols-2 gap-2">
									<Input
										name="guestEmail"
										type="email"
										placeholder="Email (optional)"
										aria-label="Guest email"
									/>
									<Input
										name="guestPhone"
										placeholder="Phone (optional)"
										aria-label="Guest phone"
									/>
								</div>
								<Button
									type="submit"
									size="sm"
									variant="outline"
									disabled={busy}
								>
									Add &amp; assign guest
								</Button>
							</form>
						</div>
					) : null}
				</div>
			</SheetContent>
		</Sheet>
	);
}
