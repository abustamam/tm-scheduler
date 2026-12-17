import { useRouter } from "@tanstack/react-router";
import { Check, Loader2, UserMinus, X } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "#/components/ui/popover";
import {
	type SignInIdentity,
	showWriteError,
} from "#/components/write-error-toast";
import { opensCoverSheet } from "#/lib/cover-sheet-logic";
import {
	meetingRoleOptions,
	type RoleOption,
	slotAction,
} from "#/lib/member-role-picker";
import { DUTY_TOAST_MS, roleFreedDutyText } from "#/lib/role-duty-copy";
import { cn } from "#/lib/utils";
import type { SeasonGridData } from "#/server/season-grid";
import { claimSlot, reassignSlot, releaseSlot } from "#/server/slots";

/**
 * The member × meeting role picker (#officer-assign). Wraps a grid cell; opening
 * it shows the meeting's role slots and lets an officer (or the member on their
 * own row) assign / release / reassign roles for that member, plus toggle "Not
 * available" (delegated to the grid, which owns the release-and-mark confirm).
 * All role writes reuse the existing trust-guarded slot server fns.
 */
export function MemberRolePicker({
	data,
	meetingId,
	meetingDate,
	targetMemberId,
	targetName,
	isOwnRow,
	canReassign,
	actorMemberId,
	declined,
	canMarkAvailable = true,
	onMarkUnavailable,
	onMarkAvailable,
	onChanged,
	scheduledAt,
	onOwnLateRelease,
	signInIdentity,
	children,
}: {
	data: SeasonGridData;
	meetingId: string;
	meetingDate: string;
	targetMemberId: string;
	targetName: string;
	isOwnRow: boolean;
	/** May bump a slot held by someone else (officer action). When false, taken
	 *  slots are shown for context but aren't clickable. */
	canReassign: boolean;
	actorMemberId: string;
	/** The picked member: a sign-in refusal opens the one-tap sheet (#1863). */
	signInIdentity?: SignInIdentity;
	declined: boolean;
	/**
	 * Whether taking a decline BACK is offered (#762, ADR-0026).
	 *
	 * `onMarkAvailable` reaches `clearAvailability`, which destroys an answer a
	 * person put there and so needs a session bound to this club's roster;
	 * `onMarkUnavailable` reaches `setAvailability`, which an asserted roster
	 * pick may still use to fill a blank. So the two halves of this one item
	 * have different gates, and the un-decline half has to disappear rather
	 * than refuse on tap.
	 *
	 * Defaults TRUE so the officer surfaces that have always had a session need
	 * no change; the public season grid passes its own answer.
	 */
	canMarkAvailable?: boolean;
	onMarkUnavailable: () => void;
	onMarkAvailable: () => void;
	onChanged: () => void | Promise<void>;
	/** The meeting's start, for the 48h gate on an own release (#1439). */
	scheduledAt?: string | Date;
	/** Where your OWN release inside 48h goes instead of releasing at once:
	 *  the host opens the cover sheet for this slot. Absent: immediate. */
	onOwnLateRelease?: (slotId: string) => void;
	children: React.ReactNode;
}) {
	const router = useRouter();
	const [open, setOpen] = useState(false);
	const [busy, setBusy] = useState<string | null>(null);
	const options = meetingRoleOptions(data, meetingId, targetMemberId);
	const who = isOwnRow ? "You" : targetName;

	async function undoRelease(o: RoleOption) {
		setBusy(o.slotId);
		try {
			await claimSlot({
				data: { slotId: o.slotId, memberId: targetMemberId, actorMemberId },
			});
			toast.success(`Assigned ${o.label}.`);
			await onChanged();
		} catch (err) {
			showWriteError(err, "Couldn't undo.", signInIdentity);
		} finally {
			setBusy(null);
		}
	}

	async function act(o: RoleOption) {
		const action = slotAction(o.state);
		if (
			action === "release" &&
			onOwnLateRelease &&
			scheduledAt !== undefined &&
			opensCoverSheet({ isOwnRole: isOwnRow, scheduledAt })
		) {
			setOpen(false);
			onOwnLateRelease(o.slotId);
			return;
		}
		setBusy(o.slotId);
		try {
			if (action === "release") {
				// No actor on the wire (#763): the server reads the session.
				await releaseSlot({ data: { slotId: o.slotId } });
				if (isOwnRow) {
					// Undo re-claims for the same member (#1427). Release needs a session
					// already, so the claim is the session's own. Another member's row
					// gets none: a re-claim would credit the officer's pick, not them.
					// A speaker role gets none: release unlinks any speech and this
					// picker holds no speech details to send back, so a re-claim could
					// not restore it.
					toast.success(roleFreedDutyText(1), {
						duration: DUTY_TOAST_MS,
						...(o.isSpeakerRole
							? {}
							: {
									action: {
										label: "Undo",
										onClick: () => undoRelease(o),
									},
								}),
					});
				} else {
					toast.success(`Released ${o.label}.`);
				}
			} else if (action === "reassign") {
				await reassignSlot({
					data: { slotId: o.slotId, memberId: targetMemberId },
				});
				toast.success(`${who} now has ${o.label}.`);
			} else {
				await claimSlot({
					data: { slotId: o.slotId, memberId: targetMemberId, actorMemberId },
				});
				// Speaking slots start with no speech attached — nudge for details.
				if (o.isSpeakerRole) {
					toast.success(`Assigned ${o.label}.`, {
						description: "Add speech title & project on the meeting page.",
						action: {
							label: "Add details",
							onClick: () =>
								router.navigate({
									to: "/meetings/$id",
									params: { id: meetingId },
								}),
						},
					});
				} else {
					toast.success(`Assigned ${o.label}.`);
				}
			}
			await onChanged();
		} catch (err) {
			showWriteError(err, "Couldn't update.", signInIdentity);
		} finally {
			setBusy(null);
		}
	}

	return (
		<Popover open={open} onOpenChange={setOpen}>
			<PopoverTrigger asChild>{children}</PopoverTrigger>
			<PopoverContent align="center" className="w-72 p-0">
				<div className="border-b border-border px-3 py-2">
					<div className="text-sm font-semibold">{targetName}</div>
					<div className="text-xs text-muted-foreground">{meetingDate}</div>
				</div>
				<div className="max-h-72 overflow-y-auto py-1">
					{options.map((o) => {
						const action = slotAction(o.state);
						const locked = o.state === "other" && !canReassign;
						return (
							<button
								key={o.slotId}
								type="button"
								disabled={busy !== null || locked}
								onClick={() => act(o)}
								className={cn(
									"flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm transition-colors hover:bg-surface-soft disabled:opacity-50",
								)}
							>
								<span
									className={cn(
										"flex size-4 shrink-0 items-center justify-center rounded-[4px] border",
										o.state === "mine"
											? "border-success bg-success text-success-foreground"
											: "border-border",
									)}
								>
									{busy === o.slotId ? (
										<Loader2 className="size-3 animate-spin" />
									) : o.state === "mine" ? (
										<Check className="size-3" />
									) : null}
								</span>
								<span className="shrink-0">{o.label}</span>
								{o.state === "other" ? (
									<span className="min-w-0 flex-1 truncate text-right text-xs text-muted-foreground">
										{o.holderName}
									</span>
								) : (
									<span className="flex-1" />
								)}
								{o.state === "other" && canReassign ? (
									<span className="shrink-0 text-xs font-bold tracking-[0.04em] text-warning-foreground uppercase">
										bump
									</span>
								) : action === "release" ? (
									<X className="size-3.5 shrink-0 text-muted-foreground" />
								) : null}
							</button>
						);
					})}
				</div>
				{/* The un-decline half is session-gated (#762); with no session the
				    row is not rendered at all rather than refusing on tap. The
				    DECLINE half stays — an asserted caller may still record a first
				    answer. */}
				{declined && !canMarkAvailable ? null : (
					<div className="border-t border-border p-1">
						<button
							type="button"
							disabled={busy !== null}
							onClick={() => {
								setOpen(false);
								if (declined) onMarkAvailable();
								else onMarkUnavailable();
							}}
							className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm text-muted-foreground transition-colors hover:bg-surface-soft"
						>
							<UserMinus className="size-4 shrink-0" aria-hidden />
							{declined
								? `Mark ${isOwnRow ? "yourself" : "them"} available`
								: `Mark ${isOwnRow ? "yourself" : "them"} not available`}
						</button>
					</div>
				)}
			</PopoverContent>
		</Popover>
	);
}
