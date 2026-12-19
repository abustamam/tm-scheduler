import { Loader2, Trash2 } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { SuggestFillsDialog } from "#/components/agenda/suggest-fills-dialog";
import { AssignSlotSheet } from "#/components/club/assign-slot-sheet";
import { EditSpeechSheet } from "#/components/club/edit-speech-sheet";
import { CLAIM_CLASS } from "#/components/club/grid-cell";
import { NudgeButtons } from "#/components/club/nudge-buttons";
import {
	buildRecruitTargets,
	NudgeRecruitPicker,
} from "#/components/club/nudge-recruit-picker";
import type { OfflineMinutesHandle } from "#/components/club/offline-role-writes";
import { SignInSheetHost } from "#/components/club/one-tap-sign-in";
import { useQueuedWriteFlag } from "#/components/club/queued-write-flag";
import { pickedIdentity } from "#/components/club/sign-in-identity";
import { ProjectPicker } from "#/components/pathways/project-picker";
import { useProjectOptions } from "#/components/pathways/use-project-options";
import { Badge } from "#/components/ui/badge";
import { Button } from "#/components/ui/button";
import {
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "#/components/ui/dialog";
import { Input } from "#/components/ui/input";
import { Label } from "#/components/ui/label";
import {
	Sheet,
	SheetClose,
	SheetContent,
	SheetDescription,
	SheetFooter,
	SheetHeader,
	SheetTitle,
} from "#/components/ui/sheet";
import {
	type SignInIdentity,
	showWriteError,
} from "#/components/write-error-toast";
import {
	buildRoleCounts,
	isVisitingSlot,
	slotAccessibleLabel,
	slotAssigneeDisplay,
	slotLabel,
	summarizeAgenda,
	VISITING_TOASTMASTER_LEGEND,
} from "#/lib/agenda";
import { opensCoverSheet } from "#/lib/cover-sheet-logic";
import { evaluatorFormBrief } from "#/lib/evaluator-form";
import { keptSpeechNote } from "#/lib/kept-speech-note";
import { isMeetingCancelled } from "#/lib/meeting-cancellation-notice";
import { isMeetingLocked } from "#/lib/meeting-lifecycle";
import type { MeetingViewer } from "#/lib/meeting-viewer";
import type { StoredMember } from "#/lib/member-identity";
import {
	dutyNudgeUrls,
	outstandingDutiesForSlot,
	type PersonalNudgeBase,
	personalNudgeUrl,
} from "#/lib/nudge";
import type { ContactMethod } from "#/lib/preferred-contact";
import {
	DEFAULT_SPEECH_WINDOW,
	windowForProjectId,
} from "#/lib/project-speech-windows";
import { DUTY_TOAST_MS, roleFreedDutyText } from "#/lib/role-duty-copy";
import { rolesGuideUrl } from "#/lib/role-guide";
import { speechWindow, speechWindowInputError } from "#/lib/speech-window";
import { cn } from "#/lib/utils";
import type { getMeeting } from "#/server/meetings";

export type AgendaSlot = Awaited<
	ReturnType<typeof getMeeting>
>["slots"][number];
type RoleRecency = Awaited<ReturnType<typeof getMeeting>>["roleRecency"];

/**
 * Whether the viewer is offered "Edit speech" on a slot: the button's gate, and
 * the gate `?speech=` must obey, so a link never opens a sheet the page does
 * not offer. A speaker slot that is filled, held by the viewer (who may
 * release it) or managed by them, and for a holder, a signed-in session.
 */
export function canEditSpeech(
	slot: Pick<AgendaSlot, "isSpeakerRole" | "status" | "assigneeId">,
	viewer: Pick<
		MeetingViewer,
		"currentMemberId" | "canManage" | "canReleaseOwn" | "canEditOwnSpeech"
	>,
): boolean {
	if (!slot.isSpeakerRole || slot.status === "open") return false;
	const isMine =
		viewer.currentMemberId !== null &&
		slot.assigneeId === viewer.currentMemberId;
	return (
		viewer.canManage ||
		(isMine && viewer.canReleaseOwn && viewer.canEditOwnSpeech)
	);
}

/** True when the slot carries any speech detail. Release unlinks the speech
 *  (#1427), so Undo is withheld for these: a re-claim cannot restore it. */
function slotHasSpeech(slot: AgendaSlot): boolean {
	return Boolean(
		slot.speechTitle ||
			slot.pathwayPath ||
			slot.projectName ||
			slot.projectLevel ||
			slot.projectId ||
			slot.minMinutes != null ||
			slot.maxMinutes != null ||
			slot.presentationUrl,
	);
}

/** Speaker details captured when claiming/booking a speaking slot. */
export interface SpeakerDetails {
	speechTitle?: string;
	pathwayPath?: string;
	projectName?: string;
	projectLevel?: string;
	/** Linked catalog project (#418); free text above stays the display. */
	projectId?: string | null;
	minMinutes?: number;
	maxMinutes?: number;
}

/**
 * Slot mutations the route wires to the appropriate server functions. The
 * component owns the UI (busy state, sheets, toasts) and calls these; each route
 * supplies handlers with the correct identity/auth argument shape (session admin
 * vs. self-asserted member). A handler must throw on failure so the component can
 * surface an error toast. `onMutated` re-fetches the route data after a success.
 */
export interface MeetingAgendaActions {
	claim: (slot: AgendaSlot, speakerDetails?: SpeakerDetails) => Promise<void>;
	release: (slot: AgendaSlot) => Promise<void>;
	addSpeaker: () => Promise<void>;
	removeSpeaker: () => Promise<void>;
	onMutated: () => void | Promise<void>;
	/** Manager-only (rendered under `canManage`). */
	confirm?: (slot: AgendaSlot) => Promise<void>;
	/** Manager-only (rendered under `canManage`). */
	unconfirm?: (slot: AgendaSlot) => Promise<void>;
	/** Manager-only (rendered under `canManage`). */
	moveSpeaker?: (slot: AgendaSlot, direction: "up" | "down") => Promise<void>;
	/** Manager-only (rendered under `canManage`), paired-evaluator cards only. */
	moveEvaluator?: (slot: AgendaSlot, direction: "up" | "down") => Promise<void>;
	/** Manager-only (rendered under `canManage`). */
	removeRole?: (slot: AgendaSlot) => Promise<void>;
	/** Self-serve only (rendered under `canTakeOver`). */
	takeover?: (slot: AgendaSlot) => Promise<void>;
}

export interface MeetingAgendaProps {
	/** The route's one offline queue (#1638). With it, assigning a role from the
	 *  sheet is queued offline; without it nothing changes. */
	offlineMinutes?: OfflineMinutesHandle;
	slots: AgendaSlot[];
	/** A speaker slot whose "Edit speech" sheet opens on arrival (`?speech=`),
	 *  when this viewer may edit it; otherwise nothing happens. Fires once. */
	openSpeechSlotId?: string;
	/** Called once the request above is settled, so the route can strip it. */
	onOpenSpeechHandled?: () => void;
	/** Members-only stored introductions by slot id (#1480); `null` for a viewer
	 *  who may not read them, which hides the field on the Edit speech sheet. */
	speechIntroductions?: Record<string, string> | null;
	viewer: MeetingViewer;
	actions: MeetingAgendaActions;
	/** Roster for the assign picker — only needed where `viewer.canAssign`. */
	roster: {
		id: string;
		name: string;
		// Optional so the public route (no contact — PII-safe) still satisfies
		// the prop; the recruit picker that consumes them only renders under
		// `viewer.canManage` (#37).
		phone?: string | null;
		email?: string | null;
		// Declared so the recruit draft's greeting is a typed contract rather than
		// a field that happens to survive on the object (#486). The public route
		// omits it and `greetingName` falls back to the first token.
		preferredName?: string | null;
		preferredContact?: ContactMethod | null;
	}[];
	roleRecency: RoleRecency;
	/** memberId → their current role label this meeting, lifted to the ROUTE
	 *  (#396 PR 2) so this component and the planned-attendance rail read one
	 *  derivation instead of each computing their own from `slots` — a second
	 *  copy would silently disagree the moment `slotLabel` changes. */
	roleByMemberId: Readonly<Record<string, string>>;
	/** Member ids who marked themselves (or were marked) `not_coming` for this
	 *  meeting — annotates the recruit picker and the assign sheet so a manager
	 *  doesn't nudge or assign someone who already said they're out. */
	unavailableMemberIds: string[];
	/** The subset of `unavailableMemberIds` the viewer did NOT say themselves:
	 *  members the ROLL marked Absent while their own plan answer is not "not
	 *  coming" (#1344). Read only on the viewer's own card, which then says
	 *  "You're marked absent." instead of "You said you can't make it." — they
	 *  said nothing; the roll recorded it. Defaults to none, so a caller that
	 *  does not supply it keeps the first-person "said" copy. */
	markedAbsentMemberIds?: string[];
	/** Role ids managed by the speaker pair buttons — the remove-role control
	 *  renders disabled (with the reason) on their non-speaker cards (#225). Only
	 *  consulted for managers; defaults to none. */
	pairedRoleIds?: Set<string>;
	/** Existing club guests for the admin "assign a guest" picker (#151). Admin
	 *  surface only (gated on `viewer.canManage`); empty on the public view. */
	clubGuests?: { id: string; name: string }[];
	/** Absolute public meeting URL + friendly date, for tap-to-nudge (#37). */
	shareUrl: string;
	meetingDate: string;
	/**
	 * Where a ROLE draft's link points (#667): the holder's own meeting page,
	 * with `?as=` appended per recipient — so the person being chased lands on
	 * the page that lists what they owe instead of the club-wide agenda.
	 *
	 * Optional, and absent falls every draft back to `shareUrl`. The route
	 * supplies it; the component cannot build it, because the path is keyed on
	 * the club SLUG and the meeting's URL key and this component is handed
	 * neither (its `meeting` row carries uuids).
	 */
	personalNudgeBase?: PersonalNudgeBase | null;
	/** The full meeting row; the agenda reads its status for the claim gates. */
	meeting: Awaited<ReturnType<typeof getMeeting>>["meeting"];
	/** The route's one "is it over?" answer (`isMeetingOver`, #393), computed
	 *  from its frozen `now` and handed in rather than recomputed here, so the
	 *  agenda cannot read a different instant from the rest of the page (and
	 *  the server and client render agree at club-local midnight). Optional and
	 *  FAIL-CLOSED: absent reads as over, so a caller that forgets it shows no
	 *  "can't make it" flag rather than one on a meeting that has happened. The
	 *  route's wiring is pinned in `meeting-agenda.test.tsx`. */
	meetingOver?: boolean;
	/** Public surface: resolve/collect identity before opening the claim flow when there's no identity. */
	requireIdentity?: () => Promise<StoredMember | null>;
	/** Member ids already contacted for this meeting (#340). Admin-only; empty on
	 *  the public/member view. */
	contactedMemberIds: string[];
	/** Mark/unmark a member contacted (#340). Manager surface only. */
	onContacted?: (
		memberId: string,
		via: "nudge" | "manual",
	) => void | Promise<void>;
	onUncontacted?: (memberId: string) => void | Promise<void>;
	/**
	 * Where the viewer's OWN release of a role less than 48h before the meeting
	 * goes instead of `actions.release` (#1439): the route opens the cover
	 * sheet, which owns the release and its toast. Absent: the release is
	 * immediate, as before. An officer releasing someone else's row and any
	 * release further out never reach it.
	 */
	onOwnLateRelease?: (slot: AgendaSlot) => void;
	/**
	 * Content the caller wants directly under a slot's row (#1461): the route
	 * puts a slot's cover chip here. Returns null/undefined for no content.
	 * The agenda stays unaware of what it is.
	 */
	slotExtra?: (slot: AgendaSlot) => ReactNode;
	/**
	 * Slot ids whose holder is in that role for the first time here (#1679).
	 * For an officer outside preview or this meeting's Toastmaster (#1686): the
	 * route passes it for them only, and the marker re-checks `viewer.canAssign`
	 * (an officer or the Toastmaster), so a plain member, a guest or a
	 * signed-out viewer never sees it even if a caller passes it by mistake.
	 */
	firstTimeSlotIds?: ReadonlySet<string>;
}

const CATEGORY_LABELS: Record<string, string> = {
	leadership: "Leadership",
	speaker: "Speakers",
	evaluator: "Evaluation",
	functionary: "Functionaries",
};

/**
 * The shared meeting agenda: roles/slots, speeches, and the union of slot
 * actions, each gated by the `viewer` capabilities object. It renders the same
 * for the signed-in workspace and the public club surface — the surrounding
 * shell/header is the route's responsibility. Where a capability is absent, the
 * corresponding control simply isn't rendered.
 */
export function MeetingAgenda({
	slots,
	openSpeechSlotId,
	onOpenSpeechHandled,
	viewer,
	actions,
	roster,
	roleRecency,
	roleByMemberId,
	unavailableMemberIds,
	markedAbsentMemberIds = [],
	pairedRoleIds = new Set<string>(),
	clubGuests = [],
	shareUrl,
	meetingDate,
	personalNudgeBase = null,
	meeting,
	meetingOver = true,
	requireIdentity,
	contactedMemberIds,
	onContacted,
	onUncontacted,
	onOwnLateRelease,
	slotExtra,
	firstTimeSlotIds,
	speechIntroductions = null,
	offlineMinutes: rawOfflineMinutes,
}: MeetingAgendaProps) {
	const { currentMemberId } = viewer;
	// A name-picked viewer's refused write opens the one-tap sheet (#1863).
	const signInIdentity = pickedIdentity(meeting.clubId, currentMemberId);
	// `run` below outlives the render that created it: a pick made during the
	// click (`requireIdentity`) re-renders the page before the server answers,
	// and a refusal must name that member, not the one at click time.
	const signInIdentityRef = useRef(signInIdentity);
	signInIdentityRef.current = signInIdentity;
	// Claiming an open slot requires the capability AND either an identity or a
	// `requireIdentity` resolver to collect one at click time — a `lockedViewer`
	// sets `canClaim` false so a locked/past meeting is read-only. Without a
	// resolver, a memberless viewer stays locked out even with `canClaim` true:
	// e.g. a superadmin impersonating a club (ADR-0020) is a memberless
	// effective admin on the authed route, which passes no `requireIdentity` —
	// unlike the public route's prospective (no-identity) visitor, who resolves
	// identity at the claim click (see `handleClaimClick`). Same for every slot,
	// so compute once.
	const canClaim =
		(currentMemberId !== null || requireIdentity !== undefined) &&
		viewer.canClaim;
	const [busySlotId, setBusySlotId] = useState<string | null>(null);
	const [claimSlotState, setClaimSlotState] = useState<AgendaSlot | null>(null);
	const [assignSlot, setAssignSlot] = useState<AgendaSlot | null>(null);
	const [suggestOpen, setSuggestOpen] = useState(false);
	const [editSpeechSlot, setEditSpeechSlot] = useState<AgendaSlot | null>(null);
	// `?speech=<slotId>` (the "add your speech details" link): open the sheet once, for a
	// viewer who may edit THAT speech. Anyone else gets the plain page.
	const speechHandledRef = useRef<string | null>(null);
	const onOpenSpeechHandledRef = useRef(onOpenSpeechHandled);
	onOpenSpeechHandledRef.current = onOpenSpeechHandled;
	useEffect(() => {
		if (!openSpeechSlotId) {
			// The request is consumed: a later request for the same slot (a second
			// tap on the link, after the sheet was closed) must act again.
			speechHandledRef.current = null;
			return;
		}
		if (speechHandledRef.current === openSpeechSlotId) return;
		speechHandledRef.current = openSpeechSlotId;
		const slot = slots.find((s) => s.id === openSpeechSlotId);
		// An id that names no slot (a stale link) opens nothing but is still consumed.
		if (slot && canEditSpeech(slot, viewer)) setEditSpeechSlot(slot);
		onOpenSpeechHandledRef.current?.();
	}, [openSpeechSlotId, slots, viewer]);
	const [takeoverSlot, setTakeoverSlot] = useState<AgendaSlot | null>(null);
	const [contactPendingId, setContactPendingId] = useState<string | null>(null);

	/**
	 * The rail's `contacted()` guard (`meeting-attendance-panel.tsx`), which this
	 * surface has to carry too now that it records outreach (#662). Wiring
	 * `onContacted` straight onto the draft links would re-open on the agenda card
	 * the exact defect the rail already measured and fixed.
	 *
	 * The two draft links are bare `<a>`s, and no `disabled` attribute exists on an
	 * anchor, so a fat-finger fires this once per tap — four taps, four calls.
	 * Neither layer below absorbs it: the route's `markAsked` resolves `current`
	 * from a `rungOverride` captured at render, so same-tick taps all read `null`,
	 * and the server's `setPlanStatus` MATCHES an existing `reached_out` row, so
	 * `returning()` is non-empty and every duplicate lands another `plan_set` in
	 * `activity_log`. Not corruption — `demoteFrom` still stops a late nudge
	 * overwriting a real answer — but N rows in the feed for one tap.
	 *
	 * `contactedSet` covers the already-recorded case; `contactPendingId` covers
	 * the same-tick burst the set cannot see, because the route only refreshes it
	 * after the round trip.
	 */
	const contactedSet = new Set(contactedMemberIds);
	function recordContact(memberId: string) {
		if (contactPendingId !== null || contactedSet.has(memberId)) return;
		setContactPendingId(memberId);
		void Promise.resolve(onContacted?.(memberId, "nudge")).finally(() => {
			setContactPendingId(null);
		});
	}

	// Number repeated roles ("Speaker 1", "Speaker 2", …).
	const roleCounts = buildRoleCounts(slots);
	const summary = summarizeAgenda(slots);
	// "Suggest fills" (#58): managers only — `roleRecency` and the full roster are
	// manager-only payloads, so a TMOD's `canAssign` alone is not enough — and
	// `canAssign` keeps it off a locked/past meeting (`lockedViewer` zeroes both).
	const canSuggestFills =
		viewer.canManage &&
		viewer.canAssign &&
		slots.some((s) => s.status === "open");
	const speakerSlots = slots.filter((s) => s.isSpeakerRole);
	// A visiting Toastmaster reads "Name (V)" on screen as on paper, so the key
	// shows once, under the list, whenever one holds a slot (#1164).
	const showsVisitingMarker = slots.some(isVisitingSlot);
	// The paired evaluator lineup, for the same ↑↓ reorder speakers get. Pairing
	// is positional (Evaluator N evaluates Speaker N), so reordering evaluators
	// is how a manager decides who evaluates whom. `pairedRoleIds` holds the
	// speaker role too, hence the !isSpeakerRole arm.
	const evaluatorSlots = slots.filter(
		(s) => !s.isSpeakerRole && pairedRoleIds.has(s.roleDefinitionId),
	);
	// The render gate below tests MEMBERSHIP in that list rather than re-stating
	// its predicate: a divergence between the two would render arrows on a card
	// the list doesn't contain, and the first/last comparisons would then both be
	// false — an enabled ↑ on the top row that silently does nothing.
	const evaluatorSlotIds = new Set(evaluatorSlots.map((s) => s.id));

	// Recruiting pool for open-slot nudges (#37) — every active member, annotated
	// (not filtered) with availability + the role they already hold this meeting.
	// One set, read by both the recruit picker and the "can't make it" flag.
	const unavailableSet = new Set(unavailableMemberIds);
	const recruitTargets = buildRecruitTargets(
		roster,
		unavailableSet,
		roleByMemberId,
		new Set(contactedMemberIds),
	);

	// Claim is not even rendered on a cancelled or completed meeting (#1090): the
	// server refuses it, so a disabled button is only noise. Keyed off the
	// STATUS, not `!canClaim`: a signed-out or memberless viewer's Claim can
	// drive a sign-in flow and must still render.
	const claimOffered =
		!isMeetingCancelled(meeting.status) && !isMeetingLocked(meeting.status);

	// "Can't make it" flag (#764). Since ADR-0026 an unverified "not coming" no
	// longer frees the member's roles, so a role can stay assigned to someone who
	// said they won't be there — the card has to say so to EVERY viewer, which is
	// why this reads the shared payload's ids and the route's `meetingOver`
	// rather than a per-audience capability: an admin keeps `canClaim` on a
	// past-but-open meeting that a member sees frozen, and the flag must not
	// differ between them. So a manager on a past-but-not-completed meeting does
	// NOT see it: the meeting has happened, and nobody needs a new holder.
	//
	// `viewer.canClaim` is redundant on the one route that renders this today —
	// `resolveMeetingViewer` only returns a `lockedViewer` when the meeting is
	// completed or (for a non-manager) over, both of which make `meetingOver`
	// true. It is kept because this component cannot see that coupling: it takes
	// the viewer and `meetingOver` as two independent props, and a locked viewer
	// is the one thing that disables Claim and Release, so it must hide this too.
	const flagsUnavailableHolders =
		viewer.canClaim && !meetingOver && meeting.status !== "cancelled";

	// Preserve category order as it appears (slots arrive pre-sorted).
	const categories: string[] = [];
	for (const s of slots) {
		if (!categories.includes(s.category)) categories.push(s.category);
	}

	// The assign sheet's own queue calls, watched (#1648): the sheet is not
	// edited, so it cannot report that its write was queued. It still receives a
	// handle named `offlineMinutes` (the wiring guard reads that text), but this
	// one wraps `mutate` with the shared queued-write flag.
	const assignQueued = useQueuedWriteFlag();
	const offlineMinutes = useMemo(() => {
		if (!rawOfflineMinutes) return undefined;
		return {
			...rawOfflineMinutes,
			mutate: (
				...[direct, makeOp, options]: Parameters<OfflineMinutesHandle["mutate"]>
			) =>
				assignQueued.run((track) =>
					rawOfflineMinutes.mutate(track(direct), makeOp, options),
				),
		};
	}, [rawOfflineMinutes, assignQueued]);

	async function run(slotKey: string, fn: () => Promise<void>) {
		setBusySlotId(slotKey);
		try {
			await fn();
			await actions.onMutated();
		} catch (err) {
			showWriteError(err, "Something went wrong.", signInIdentityRef.current);
		} finally {
			setBusySlotId(null);
		}
	}

	async function handleClaimClick(slot: AgendaSlot) {
		if (slot.status !== "open" || !canClaim) return;
		if (currentMemberId === null && requireIdentity) {
			const me = await requireIdentity();
			if (!me) return; // dismissed → abort
		}
		setClaimSlotState(slot);
	}

	async function doRelease(slot: AgendaSlot) {
		if (
			onOwnLateRelease &&
			opensCoverSheet({
				isOwnRole:
					currentMemberId !== null && slot.assigneeId === currentMemberId,
				scheduledAt: meeting.scheduledAt,
			})
		) {
			onOwnLateRelease(slot);
			return;
		}
		const isSelf =
			currentMemberId !== null && slot.assigneeId === currentMemberId;
		// Release unlinks the speech but keeps it with the member (ADR-0009, #1712).
		const note = keptSpeechNote({
			isSpeakerRole: slot.isSpeakerRole,
			assigneeId: slot.assigneeId,
			assigneeGuestId: slot.assigneeGuestId,
			assigneeName: slot.assigneeName,
			speechTitle: slot.speechTitle,
			isSelf,
		});
		await run(slot.id, async () => {
			await actions.release(slot);
			// An officer releasing someone else's role keeps the plain line.
			if (isSelf) {
				// UNDO ONLY FOR YOUR OWN ROLE (#1427). Release already needs a session,
				// so Undo is a re-claim by that same session. An officer releasing
				// ANOTHER member's role gets none: a re-claim would make the officer
				// the holder, and restoring the original holder is an assignment.
				// A failed re-claim (someone took it) goes through `run`'s write-error.
				// A speaker role with a speech attached gets none either: release
				// unlinks the speech and a re-claim brings the slot back as TBA, so
				// "Role back." would not be true.
				toast.success(roleFreedDutyText(1), {
					duration: DUTY_TOAST_MS,
					...(note ? { description: note } : {}),
					...(slotHasSpeech(slot)
						? {}
						: {
								action: {
									label: "Undo",
									onClick: () =>
										run(slot.id, async () => {
											await actions.claim(slot);
											toast.success("Role back.");
										}),
								},
							}),
				});
			} else {
				if (note) toast.success("Role released.", { description: note });
				else toast.success("Role released.");
			}
		});
	}

	async function doConfirm(slot: AgendaSlot) {
		await run(slot.id, async () => {
			await actions.confirm?.(slot);
			toast.success("Role confirmed.");
		});
	}

	async function doUnconfirm(slot: AgendaSlot) {
		await run(slot.id, async () => {
			await actions.unconfirm?.(slot);
			toast.success("Role unconfirmed.");
		});
	}

	async function doMoveSpeaker(slot: AgendaSlot, direction: "up" | "down") {
		await run(
			slot.id,
			() => actions.moveSpeaker?.(slot, direction) ?? Promise.resolve(),
		);
	}

	async function doMoveEvaluator(slot: AgendaSlot, direction: "up" | "down") {
		await run(
			slot.id,
			() => actions.moveEvaluator?.(slot, direction) ?? Promise.resolve(),
		);
	}

	async function doTakeover(slot: AgendaSlot) {
		await run(slot.id, async () => {
			await actions.takeover?.(slot);
			// No Undo here on purpose (#1427): it would write someone else's slot.
			toast.success(`You've taken over ${slot.roleName}.`);
			setTakeoverSlot(null);
		});
	}

	async function doRemoveRole(slot: AgendaSlot) {
		await run(slot.id, async () => {
			await actions.removeRole?.(slot);
			toast.success("Role removed.");
		});
	}

	async function doAddSpeaker() {
		await run("add-speaker", async () => {
			await actions.addSpeaker();
		});
	}

	async function doRemoveSpeaker() {
		if (speakerSlots.length <= 1) {
			const ok = window.confirm(
				"This meeting will have no speakers. Continue?",
			);
			if (!ok) return;
		}
		await run("remove-speaker", async () => {
			await actions.removeSpeaker();
		});
	}

	return (
		<>
			{/* Always mounted: the pick can be made during the click, so the host
			    must exist before an identity does. It renders nothing until the
			    toast's "Sign in" opens it. */}
			<SignInSheetHost />
			{viewer.canManage ? (
				<section className="rounded-xl border bg-card p-4">
					<div className="flex flex-wrap items-center justify-between gap-3">
						<div className="flex flex-wrap gap-x-6 gap-y-1 text-sm">
							<span>
								<span className="text-muted-foreground">Open roles: </span>
								<span className="font-semibold">
									{summary.open === 0 ? "All filled" : summary.open}
								</span>
							</span>
							<span>
								<span className="text-muted-foreground">Confirmed: </span>
								<span className="font-semibold">
									{summary.confirmed} of {summary.total}
								</span>
							</span>
							<span>
								<span className="text-muted-foreground">
									Prepared speeches:{" "}
								</span>
								<span className="font-semibold">
									{summary.speakerFilled} of {summary.speakerTotal}
								</span>
							</span>
						</div>
						{/* No "Remind unfilled" control: the app sends no reminders
						    (ADR-0028); officers nudge from the slot cards. A disabled
						    "(soon)" placeholder was dead weight two audits flagged
						    (#542, F-010). */}
						{canSuggestFills ? (
							<Button
								type="button"
								variant="outline"
								size="sm"
								onClick={() => setSuggestOpen(true)}
							>
								Suggest fills
							</Button>
						) : null}
					</div>
					<div className="mt-3">
						<div className="mb-1 flex items-center justify-between text-xs text-muted-foreground">
							<span>Roles filled</span>
							<span>{summary.pct}%</span>
						</div>
						<div className="h-2 overflow-hidden rounded-full bg-muted">
							<div
								className="h-full rounded-full bg-primary transition-[width]"
								style={{ width: `${summary.pct}%` }}
							/>
						</div>
					</div>
				</section>
			) : null}

			{categories.map((category) => (
				<section key={category} className="space-y-2">
					<h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
						{CATEGORY_LABELS[category] ?? category}
					</h2>
					<ul className="space-y-2">
						{slots
							.filter((s) => s.category === category)
							.map((slot) => {
								const isMine =
									currentMemberId !== null &&
									slot.assigneeId === currentMemberId;
								const busy = busySlotId === slot.id;
								const isOpen = slot.status === "open";
								// Same rule as the deck and the run sheet (#394): a half-filled
								// Min/Max pair shows no range at all, rather than the one
								// bound that happens to be set.
								const timeWindow = speechWindow(slot);
								// Remove-role (#225): enabled only on an open, unassigned,
								// non-paired slot (matching the server's rules). Everywhere
								// else a manager sees the control disabled with the reason —
								// never silently missing — except on speaker cards, where
								// "− Remove speaker" below is the real affordance. Pairing
								// wins over "assigned": releasing wouldn't make a paired
								// slot removable.
								const paired = pairedRoleIds.has(slot.roleDefinitionId);
								const canRemoveRole = isOpen && !slot.assigneeId && !paired;
								const removeRoleDisabledReason = paired
									? "Remove the paired speaker role instead"
									: "Unassign first";
								// The holder's MEMBER id, or null when the slot is open or
								// held by a guest. Read into a const so the narrowing survives
								// into the confirm-nudge callback below — TypeScript discards
								// a narrowing of `slot.assigneeId` the moment it crosses a
								// closure boundary.
								const holderMemberId = slot.assigneeId;
								// Not `isOpen` alone: an open slot carries no holder, and a
								// guest's id is not a member id, whatever the list holds.
								const holderCantMakeIt =
									flagsUnavailableHolders &&
									holderMemberId != null &&
									!slot.assigneeIsGuest &&
									unavailableSet.has(holderMemberId);
								// An officer's column is #1797's; everyone else gets full-width 44px
								// rows below `sm` (#1843). `canAssign` is deliberately in: it keeps the
								// meeting's Toastmaster on the officer column too; #1797's open
								// question 4 owns what the Toastmaster sees on this card.
								const officerView = viewer.canManage || viewer.canAssign;
								const memberRowClass = officerView
									? undefined
									: "w-full min-h-11 sm:w-auto sm:min-h-0";
								const memberLinkClass = officerView
									? undefined
									: "flex min-h-11 w-full items-center justify-center sm:inline sm:min-h-0 sm:w-auto";
								return (
									<li
										key={slot.id}
										// Anchor for the meeting page's "Your jobs" card (#1376).
										id={`slot-${slot.id}`}
										className="scroll-mt-28 rounded-xl border bg-card p-4 shadow-sm"
									>
										<div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
											{/* The flag sits OUTSIDE (below) the claim button, in a wrapper
											    that takes over its flex-1: a button's children are
											    presentational, so a status region inside it is not
											    announced as one. */}
											<div className="min-w-0 flex-1">
												<button
													type="button"
													onClick={() => handleClaimClick(slot)}
													disabled={!isOpen || !canClaim || !claimOffered}
													className="w-full min-w-0 text-left disabled:cursor-default"
												>
													<p className="font-semibold">
														{slotLabel(slot, roleCounts)}
													</p>

													{slot.assigneeName ? (
														<p className="text-sm text-muted-foreground">
															{/* The same string print and the deck carry: "Name",
															    "Name · Guest" or "Name (V)" (#1164). */}
															{slotAssigneeDisplay(slot)}
															{isMine ? (
																<span className="text-primary"> (you)</span>
															) : null}
															{viewer.canAssign &&
															firstTimeSlotIds?.has(slot.id) ? (
																<span
																	data-testid="first-time-marker"
																	className="ml-2 rounded-full bg-secondary px-2 py-0.5 text-xs font-semibold text-secondary-foreground"
																>
																	1st time
																</span>
															) : null}
														</p>
													) : (
														<p className="text-sm text-muted-foreground">
															Open
														</p>
													)}

													{slot.isSpeakerRole && slot.speechTitle ? (
														<div className="mt-1 text-sm">
															<p className="font-semibold">
																&ldquo;{slot.speechTitle}&rdquo;
															</p>
															<p className="text-xs text-muted-foreground">
																{[
																	slot.pathwayPath,
																	slot.projectName,
																	slot.projectLevel,
																]
																	.filter(Boolean)
																	.join(" · ")}
																{timeWindow
																	? ` · ${timeWindow.min}–${timeWindow.max} min`
																	: ""}
															</p>
														</div>
													) : null}

													{slot.evaluates ? (
														<p className="mt-1 text-xs text-muted-foreground">
															Evaluates{" "}
															<span className="font-semibold text-foreground">
																{slot.evaluates.speechTitle
																	? `“${slot.evaluates.speechTitle}”`
																	: (slot.evaluates.speakerName ?? "a speaker")}
															</span>
														</p>
													) : null}
												</button>
												{holderCantMakeIt ? (
													// `<output>`: its implicit role IS `status`, the
													// repo's convention (see `sync-status.tsx`); `block`
													// puts it on its own line below the whole claim
													// button, speech details included. It names the
													// ROLE so two cards held by one person differ, and
													// on the viewer's own card it drops the third
													// person the "(you)" row already replaced.
													<output className="mt-1 block text-xs text-warning-foreground">
														{isMine
															? markedAbsentMemberIds.includes(holderMemberId)
																? "You're marked absent."
																: "You said you can't make it."
															: `${slot.assigneeName} can't make it.`}{" "}
														{slotLabel(slot, roleCounts)} needs a new holder.
													</output>
												) : null}
											</div>

											<div
												className={cn(
													"flex shrink-0 flex-col gap-2 empty:hidden",
													// Below `sm` a member's or guest's actions are full-width 44px rows
													// under the role text (#1843); an officer keeps the right-aligned
													// column (#1797 owns its redesign).
													officerView
														? "items-end"
														: "items-stretch sm:items-end",
												)}
											>
												{/* Accessible names carry the ROW ("Move Speaker 2 up"),
												    not just the lineup: every card in a lineup renders an
												    identical-looking pair, so a bare "Move speaker up" is
												    announced N times with nothing to tell them apart when
												    browsing by control. For an UNORDERED role (#624) the
												    card title is the bare role name on every card, so
												    `slotAccessibleLabel` appends the holder instead
												    ("Move Contestant (Rehanna Khan) up"). */}
												{viewer.canManage && slot.isSpeakerRole ? (
													<div className="flex gap-1">
														<Button
															size="sm"
															variant="ghost"
															aria-label={`Move ${slotAccessibleLabel(slot, roleCounts)} up`}
															disabled={busy || speakerSlots[0]?.id === slot.id}
															onClick={() => doMoveSpeaker(slot, "up")}
														>
															↑
														</Button>
														<Button
															size="sm"
															variant="ghost"
															aria-label={`Move ${slotAccessibleLabel(slot, roleCounts)} down`}
															disabled={
																busy ||
																speakerSlots[speakerSlots.length - 1]?.id ===
																	slot.id
															}
															onClick={() => doMoveSpeaker(slot, "down")}
														>
															↓
														</Button>
													</div>
												) : null}

												{viewer.canManage && evaluatorSlotIds.has(slot.id) ? (
													<div className="flex gap-1">
														<Button
															size="sm"
															variant="ghost"
															aria-label={`Move ${slotAccessibleLabel(slot, roleCounts)} up`}
															disabled={
																busy || evaluatorSlots[0]?.id === slot.id
															}
															onClick={() => doMoveEvaluator(slot, "up")}
														>
															↑
														</Button>
														<Button
															size="sm"
															variant="ghost"
															aria-label={`Move ${slotAccessibleLabel(slot, roleCounts)} down`}
															disabled={
																busy ||
																evaluatorSlots[evaluatorSlots.length - 1]
																	?.id === slot.id
															}
															onClick={() => doMoveEvaluator(slot, "down")}
														>
															↓
														</Button>
													</div>
												) : null}

												{viewer.canAssign &&
												(isOpen || viewer.canReassignHeld) ? (
													<Button
														size="sm"
														variant="outline"
														onClick={() => setAssignSlot(slot)}
													>
														{isOpen ? "Assign…" : "Reassign…"}
													</Button>
												) : null}

												{viewer.canManage && !isOpen && slot.assigneeName ? (
													<NudgeButtons
														name={slot.assigneeName}
														preferredName={slot.holderPreferredName}
														phone={slot.holderPhone}
														email={slot.holderEmail}
														preferredContact={slot.holderPreferredContact}
														roleName={slot.roleName}
														duties={outstandingDutiesForSlot(slot, meeting)}
														evaluating={evaluatorFormBrief(slot.evaluates)}
														meetingDate={meetingDate}
														shareUrl={shareUrl}
														// The holder's own page when they are a MEMBER. A
														// guest holder has no `members` row and so no
														// `?as=` identity to seed, which is the same
														// `assigneeId`-vs-`assigneeGuestId` distinction
														// `onContacted` below turns on — and there the
														// absent value is what keeps the draft links
														// working, exactly as the `shareUrl` fallback does
														// here.
														personalUrl={
															holderMemberId && personalNudgeBase
																? personalNudgeUrl(
																		personalNudgeBase,
																		holderMemberId,
																	)
																: null
														}
														dutyUrls={
															holderMemberId && personalNudgeBase
																? dutyNudgeUrls(
																		personalNudgeBase,
																		holderMemberId,
																		outstandingDutiesForSlot(slot, meeting),
																	)
																: undefined
														}
														// A GUEST holder's link instead (#933): the role's card
														// on the public roles guide, with its Before/During
														// steps, rather than the bare agenda. Null for a member,
														// whose own page above carries the same guide.
														guideUrl={
															!holderMemberId && personalNudgeBase
																? rolesGuideUrl({
																		origin: personalNudgeBase.origin,
																		clubId: personalNudgeBase.clubId,
																		roleKey: slot.roleKey,
																	})
																: null
														}
														mode="confirm"
														// Chasing the person who already HOLDS the role is
														// outreach, and it records as such — through the SAME
														// `onContacted` seam the recruit picker twelve lines
														// below already reaches, which the route wires to
														// `setContacted` (#662). Without it, whether an ask
														// counted depended on which of two surfaces the officer
														// used: the identical `mode="confirm"` draft in the
														// attendance rail records it, so a nudge sent from the
														// card the officer is actually looking at left that same
														// member reading "Ask" on the rail beside it.
														//
														// `via: "nudge"` for the same reason the recruit picker
														// and the rail's `markAsked` both spell it that way —
														// one action must not reach `activity_log` under two
														// different names.
														//
														// `setContacted`'s `demoteFrom: ["reached_out"]` floor
														// is what makes firing this unconditionally safe: a
														// holder who has already replied "coming" keeps that
														// answer, so the write can never turn a real reply back
														// into an ask.
														//
														// MEMBER-HELD SLOTS ONLY. A guest holder carries
														// `assigneeGuestId` and no `members` row, so a plan
														// write for them has no foreign key to land on and
														// throws — for the one case that looks perfectly fine
														// on screen, since `assigneeName` is populated for a
														// guest too. `assigneeId` is the field that tells them
														// apart, and an absent `onContacted` leaves the draft
														// links working exactly as they did.
														onContacted={
															holderMemberId
																? () => recordContact(holderMemberId)
																: undefined
														}
													/>
												) : null}

												{viewer.canManage && isOpen ? (
													<NudgeRecruitPicker
														roleName={slot.roleName}
														duties={outstandingDutiesForSlot(slot, meeting)}
														evaluating={evaluatorFormBrief(slot.evaluates)}
														meetingDate={meetingDate}
														shareUrl={shareUrl}
														personalNudgeBase={personalNudgeBase}
														targets={recruitTargets}
														roleRecency={roleRecency[slot.roleDefinitionId]}
														onContacted={(id, via) => onContacted?.(id, via)}
														onUncontacted={(id) => onUncontacted?.(id)}
													/>
												) : null}

												{viewer.canManage && !slot.isSpeakerRole ? (
													canRemoveRole ? (
														<Button
															size="sm"
															variant="ghost"
															aria-label={`Remove ${slot.roleName}`}
															disabled={busy}
															onClick={() => doRemoveRole(slot)}
														>
															<Trash2 className="size-4" />
														</Button>
													) : (
														<Button
															size="sm"
															variant="ghost"
															aria-label={`Remove ${slot.roleName} — unavailable: ${removeRoleDisabledReason}`}
															disabled
															title={removeRoleDisabledReason}
														>
															<Trash2 className="size-4" />
														</Button>
													)
												) : null}

												{isOpen && claimOffered ? (
													// Same amber treatment as the sign-up grid's
													// Claim cells — one visual language for one verb.
													<Button
														size="sm"
														variant="outline"
														className={cn(CLAIM_CLASS, memberRowClass)}
														aria-label={`Claim ${slot.roleName} — open`}
														onClick={() => handleClaimClick(slot)}
														disabled={busy || !canClaim}
													>
														Claim
													</Button>
												) : isOpen ? null : (isMine && viewer.canReleaseOwn) ||
													viewer.canManage ? (
													<>
														<Button
															size="sm"
															variant="outline"
															className={memberRowClass}
															onClick={() => doRelease(slot)}
															disabled={busy}
														>
															{busy ? (
																<Loader2 className="size-4 animate-spin" />
															) : (
																"Release"
															)}
														</Button>
														{canEditSpeech(slot, viewer) ? (
															<button
																type="button"
																onClick={() => setEditSpeechSlot(slot)}
																className={cn(
																	"text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground",
																	memberLinkClass,
																)}
															>
																Edit speech
															</button>
														) : null}
														{viewer.canManage && slot.status === "claimed" ? (
															<Button
																size="sm"
																onClick={() => doConfirm(slot)}
																disabled={busy}
															>
																{busy ? (
																	<Loader2 className="size-4 animate-spin" />
																) : (
																	"Confirm"
																)}
															</Button>
														) : null}
														{viewer.canManage && slot.status === "confirmed" ? (
															<Button
																size="sm"
																variant="secondary"
																onClick={() => doUnconfirm(slot)}
																disabled={busy}
															>
																{busy ? (
																	<Loader2 className="size-4 animate-spin" />
																) : (
																	"Unconfirm"
																)}
															</Button>
														) : null}
													</>
												) : (
													<>
														<Badge
															variant="secondary"
															className={
																officerView
																	? undefined
																	: "self-start sm:self-auto"
															}
														>
															Filled
														</Badge>
														{viewer.canTakeOver ? (
															<button
																type="button"
																aria-label={`Take over ${slot.roleName}`}
																onClick={() => setTakeoverSlot(slot)}
																className={cn(
																	"text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground",
																	memberLinkClass,
																)}
															>
																take over
															</button>
														) : null}
													</>
												)}
											</div>
										</div>
										{slotExtra?.(slot)}
									</li>
								);
							})}
					</ul>
					{viewer.canManageSpeakers && category === "speaker" ? (
						<div className="flex gap-2">
							<Button
								size="sm"
								variant="outline"
								disabled={busySlotId === "add-speaker"}
								onClick={doAddSpeaker}
							>
								+ Add speaker
							</Button>
							{speakerSlots.length > 0 ? (
								<Button
									size="sm"
									variant="outline"
									disabled={busySlotId === "remove-speaker"}
									onClick={doRemoveSpeaker}
								>
									− Remove speaker
								</Button>
							) : null}
						</div>
					) : null}
				</section>
			))}

			{showsVisitingMarker ? (
				<p className="text-xs text-muted-foreground">
					{VISITING_TOASTMASTER_LEGEND}
				</p>
			) : null}

			{viewer.canManageSpeakers && speakerSlots.length === 0 ? (
				<section className="space-y-2">
					<h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
						{CATEGORY_LABELS.speaker}
					</h2>
					<Button
						size="sm"
						variant="outline"
						onClick={doAddSpeaker}
						disabled={busySlotId === "add-speaker"}
					>
						+ Add speaker
					</Button>
				</section>
			) : null}

			<ClaimSheet
				slot={claimSlotState}
				claimantMemberId={currentMemberId}
				signInIdentity={signInIdentity}
				canClaim={canClaim}
				roleCounts={roleCounts}
				onClaim={actions.claim}
				onOpenChange={(open) => {
					if (!open) setClaimSlotState(null);
				}}
				onClaimed={async () => {
					setClaimSlotState(null);
					await actions.onMutated();
				}}
			/>

			<AssignSlotSheet
				slot={
					assignSlot
						? {
								id: assignSlot.id,
								roleDefinitionId: assignSlot.roleDefinitionId,
								status: assignSlot.status,
								isSpeakerRole: assignSlot.isSpeakerRole,
								label: slotLabel(assignSlot, roleCounts),
								roleName: assignSlot.roleName,
								assigneeName: assignSlot.assigneeName,
								assigneeId: assignSlot.assigneeId,
								assigneeGuestId: assignSlot.assigneeGuestId,
								speechTitle: assignSlot.speechTitle,
							}
						: null
				}
				offlineMinutes={offlineMinutes}
				roster={roster}
				roleByMemberId={roleByMemberId}
				unavailableIds={unavailableMemberIds}
				roleRecency={roleRecency}
				actorMemberId={currentMemberId}
				signInIdentity={signInIdentity}
				canReassign={viewer.canReassignHeld}
				allowGuests={viewer.canManage}
				clubGuests={clubGuests}
				onOpenChange={(open) => {
					if (!open) setAssignSlot(null);
				}}
				onAssigned={async () => {
					setAssignSlot(null);
					// A QUEUED assignment changed nothing on the server: re-running the
					// route loader offline replaces the page with the error screen
					// (#1648). The queue refreshes the route when it drains.
					if (assignQueued.consume()) return;
					await actions.onMutated();
				}}
			/>

			{/* Gate the BUTTON on open slots, not the dialog: a confirm that fills
			    the last open slots refreshes to zero of them, and unmounting here
			    would drop the failed rows the dialog stays open to show (#58). */}
			{canSuggestFills || suggestOpen ? (
				<SuggestFillsDialog
					open={suggestOpen}
					onOpenChange={setSuggestOpen}
					slots={slots}
					roster={roster}
					roleByMemberId={roleByMemberId}
					unavailableIds={unavailableMemberIds}
					roleRecency={roleRecency}
					roleCounts={roleCounts}
					actorMemberId={currentMemberId}
					signInIdentity={signInIdentity}
					onMutated={actions.onMutated}
				/>
			) : null}

			<EditSpeechSheet
				slot={
					editSpeechSlot
						? {
								id: editSpeechSlot.id,
								label: slotLabel(editSpeechSlot, roleCounts),
								speechTitle: editSpeechSlot.speechTitle,
								pathwayPath: editSpeechSlot.pathwayPath,
								projectName: editSpeechSlot.projectName,
								projectLevel: editSpeechSlot.projectLevel,
								projectId: editSpeechSlot.projectId ?? null,
								assigneeId: editSpeechSlot.assigneeId ?? null,
								minMinutes: editSpeechSlot.minMinutes,
								maxMinutes: editSpeechSlot.maxMinutes,
								presentationUrl: editSpeechSlot.presentationUrl ?? null,
								introduction: speechIntroductions
									? (speechIntroductions[editSpeechSlot.id] ?? null)
									: undefined,
							}
						: null
				}
				onOpenChange={(open) => {
					if (!open) setEditSpeechSlot(null);
				}}
				signInIdentity={signInIdentity}
				onSaved={async () => {
					setEditSpeechSlot(null);
					await actions.onMutated();
				}}
			/>

			<Dialog
				open={takeoverSlot !== null}
				onOpenChange={(open) => {
					if (!open) setTakeoverSlot(null);
				}}
			>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>Take over this role?</DialogTitle>
						<DialogDescription>
							This is {takeoverSlot?.assigneeName ?? "someone"}'s slot — take it
							over?
						</DialogDescription>
					</DialogHeader>
					<DialogFooter>
						<DialogClose asChild>
							<Button type="button" variant="ghost">
								Cancel
							</Button>
						</DialogClose>
						<Button
							type="button"
							onClick={() => takeoverSlot && doTakeover(takeoverSlot)}
							disabled={takeoverSlot ? busySlotId === takeoverSlot.id : false}
						>
							{takeoverSlot && busySlotId === takeoverSlot.id ? (
								<Loader2 className="size-4 animate-spin" />
							) : (
								"Take it over"
							)}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</>
	);
}

export function ClaimSheet({
	slot,
	claimantMemberId,
	canClaim,
	roleCounts,
	onClaim,
	onOpenChange,
	onClaimed,
	signInIdentity,
}: {
	slot: AgendaSlot | null;
	/** Who is claiming — whose declared paths the project picker offers. Null on
	 *  the public surface until a name is picked, which is also when the picker
	 *  first has a subject to load. */
	claimantMemberId: string | null;
	canClaim: boolean;
	roleCounts: Record<string, number>;
	onClaim: (slot: AgendaSlot, speakerDetails?: SpeakerDetails) => Promise<void>;
	onOpenChange: (open: boolean) => void;
	onClaimed: () => void | Promise<void>;
	/** The picked member: a sign-in refusal opens the one-tap sheet (#1863). */
	signInIdentity?: SignInIdentity;
}) {
	const [submitting, setSubmitting] = useState(false);
	const [projectId, setProjectId] = useState<string | null>(null);
	const [openedFor, setOpenedFor] = useState<string | null>(null);
	const [minText, setMinText] = useState(String(DEFAULT_SPEECH_WINDOW.min));
	const [maxText, setMaxText] = useState(String(DEFAULT_SPEECH_WINDOW.max));
	const paths = useProjectOptions(claimantMemberId, slot !== null);

	// A claim sheet always starts blank — abandoning one slot's pick must not
	// carry it into the next slot the same person opens. Adjusted during render
	// (React's documented pattern) rather than in an effect, since `slot` is
	// rebuilt inline by the caller every render and so can't be an effect dep.
	// Both sides normalize to null: comparing a bare `slot?.id` (undefined with
	// no slot) against null state never settles, and render-phase updates that
	// never settle are an infinite re-render.
	const openSlotId = slot?.id ?? null;
	if (openSlotId !== openedFor) {
		setOpenedFor(openSlotId);
		setProjectId(null);
		setMinText(String(DEFAULT_SPEECH_WINDOW.min));
		setMaxText(String(DEFAULT_SPEECH_WINDOW.max));
	}
	// Picking (or clearing) a project re-fills the window; still editable (#1674).
	function pickProject(id: string | null) {
		setProjectId(id);
		const w = windowForProjectId(paths, id);
		setMinText(String(w.min));
		setMaxText(String(w.max));
	}

	async function claimNonSpeaker() {
		if (!slot) return;
		if (!canClaim) {
			toast.error("Pick your name first.");
			return;
		}
		setSubmitting(true);
		try {
			await onClaim(slot);
			toast.success(`You're on as ${slot.roleName}.`);
			await onClaimed();
		} catch (err) {
			showWriteError(err, "Something went wrong.", signInIdentity);
		} finally {
			setSubmitting(false);
		}
	}

	async function claimSpeaker(e: React.FormEvent<HTMLFormElement>) {
		e.preventDefault();
		if (!slot) return;
		if (!canClaim) {
			toast.error("Pick your name first.");
			return;
		}
		const form = new FormData(e.currentTarget);
		const speechTitle = String(form.get("speechTitle") ?? "").trim();
		const minRaw = form.get("minMinutes");
		const maxRaw = form.get("maxMinutes");
		const minMinutes = minRaw ? Number(minRaw) : undefined;
		const maxMinutes = maxRaw ? Number(maxRaw) : undefined;
		// Both or neither (#394). A half-filled pair is unreadable downstream —
		// the deck, the run sheet and the Timer's marks would each have to guess
		// the bound that wasn't typed — so it never reaches the server.
		const windowError = speechWindowInputError(minMinutes, maxMinutes);
		if (windowError) {
			toast.error(windowError);
			return;
		}
		setSubmitting(true);
		try {
			await onClaim(slot, {
				speechTitle: speechTitle || undefined,
				// Free text is sent as typed; when `projectId` is set the server
				// overwrites all three from the catalog (#418).
				pathwayPath: String(form.get("pathwayPath") ?? "").trim() || undefined,
				projectName: String(form.get("projectName") ?? "").trim() || undefined,
				projectLevel:
					String(form.get("projectLevel") ?? "").trim() || undefined,
				projectId,
				minMinutes,
				maxMinutes,
			});
			toast.success("You're booked to speak!");
			setProjectId(null);
			await onClaimed();
		} catch (err) {
			showWriteError(err, "Something went wrong.", signInIdentity);
		} finally {
			setSubmitting(false);
		}
	}

	const isSpeaker = slot?.isSpeakerRole ?? false;
	const title = slot ? slotLabel(slot, roleCounts) : "";

	return (
		<Sheet open={slot !== null} onOpenChange={onOpenChange}>
			<SheetContent side="bottom" className="max-h-[90svh] overflow-y-auto">
				<SheetHeader>
					<SheetTitle>{title || "Claim this role"}</SheetTitle>
					{slot?.description ? (
						<SheetDescription>{slot.description}</SheetDescription>
					) : null}
				</SheetHeader>

				{isSpeaker ? (
					<form onSubmit={claimSpeaker} className="space-y-4 px-4">
						<div className="space-y-2">
							<Label htmlFor="speechTitle">Speech title</Label>
							<Input
								id="speechTitle"
								name="speechTitle"
								placeholder="TBA if not decided yet"
								autoFocus
							/>
						</div>
						<ProjectPicker
							paths={paths}
							value={projectId}
							onChange={pickProject}
							fallback={{
								pathwayPath: null,
								projectName: null,
								projectLevel: null,
							}}
						/>
						<div className="grid grid-cols-2 gap-3">
							<div className="space-y-2">
								<Label htmlFor="minMinutes">Min minutes</Label>
								<Input
									id="minMinutes"
									name="minMinutes"
									type="number"
									inputMode="numeric"
									min={1}
									value={minText}
									onChange={(e) => setMinText(e.target.value)}
									placeholder="4"
								/>
							</div>
							<div className="space-y-2">
								<Label htmlFor="maxMinutes">Max minutes</Label>
								<Input
									id="maxMinutes"
									name="maxMinutes"
									type="number"
									inputMode="numeric"
									min={1}
									value={maxText}
									onChange={(e) => setMaxText(e.target.value)}
									placeholder="6"
								/>
							</div>
						</div>
						<SheetFooter className="px-0">
							<Button type="submit" disabled={submitting} className="w-full">
								{submitting ? (
									<Loader2 className="size-4 animate-spin" />
								) : (
									"Claim speaking slot"
								)}
							</Button>
							<SheetClose asChild>
								<Button type="button" variant="ghost" className="w-full">
									Cancel
								</Button>
							</SheetClose>
						</SheetFooter>
					</form>
				) : (
					<SheetFooter>
						<Button
							type="button"
							onClick={claimNonSpeaker}
							disabled={submitting}
							className="w-full"
						>
							{submitting ? (
								<Loader2 className="size-4 animate-spin" />
							) : (
								"Claim"
							)}
						</Button>
						<SheetClose asChild>
							<Button type="button" variant="ghost" className="w-full">
								Cancel
							</Button>
						</SheetClose>
					</SheetFooter>
				)}
			</SheetContent>
		</Sheet>
	);
}
