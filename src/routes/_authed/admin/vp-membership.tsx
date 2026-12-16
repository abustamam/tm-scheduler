import { createFileRoute, redirect, useRouter } from "@tanstack/react-router";
import {
	ChevronDown,
	CopyPlus,
	Link2,
	Loader2,
	MoreHorizontal,
	Pencil,
	Printer,
	Split,
	Trash2,
	Undo2,
	Unlink,
	UserPlus,
} from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { GuestEditDialog } from "#/components/club/guest-edit-dialog";
import {
	GuestLinkDialog,
	type OtherAdminClub,
} from "#/components/club/guest-link-dialog";
import { MemberAvatar } from "#/components/club/member-avatar";
import { NudgeButtons } from "#/components/club/nudge-buttons";
import { PageContainer } from "#/components/page-container";
import { SmsPhoneLink } from "#/components/sms-phone-link";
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
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "#/components/ui/dropdown-menu";
import { Input } from "#/components/ui/input";
import { WhatsAppPhoneLink } from "#/components/whatsapp-phone-link";
import { showWriteError } from "#/components/write-error-toast";
import { initialsOf, toneFromSeed } from "#/lib/avatar";
import { effectiveAdminClub } from "#/lib/effective-admin";
import {
	formatMeetingDate,
	formatMeetingTime,
	formatShortDate,
} from "#/lib/format";
import {
	convertNoticeDescription,
	isStrandedConvertedGuest,
} from "#/lib/guest-convert";
import { inviteKindFor, isInvitableGuest } from "#/lib/guest-invite";
import {
	customTemplateFor,
	type GuestInviteTemplates,
	guestInviteValues,
} from "#/lib/guest-invite-template";
import { type BroughtCount, guestKindCaption } from "#/lib/guest-profile";
import {
	undoConversionConfirmText,
	undoLeftWithMemberLines,
} from "#/lib/guest-undo-confirm";
import { mailtoHref } from "#/lib/mailto";
import { navPageTitle } from "#/lib/page-title";
import { greetingName } from "#/lib/person-name";
import { cn } from "#/lib/utils";
import { getClubByIdentifier } from "#/server/clubs";
import { getGuestInviteTemplates } from "#/server/guest-invite-template";
import {
	addGuestToClub,
	convertGuestToMember,
	deleteGuest,
	type GuestStage,
	getGuestInviteContext,
	getGuestPipeline,
	getLinkCandidates,
	getOtherAdminClubs,
	type LinkCandidate,
	linkGuestToMember,
	type ManualGuestStage,
	type NextMeetingSummary,
	type PipelineGuestRow,
	recordGuestInvite,
	separateGuest,
	setGuestStage,
	undoGuestConversion,
	unlinkGuestFromMember,
} from "#/server/guest-pipeline";
import { type GuestProfileRow, getGuestProfiles } from "#/server/guests";

export const Route = createFileRoute("/_authed/admin/vp-membership")({
	beforeLoad: ({ context }) => {
		if (!effectiveAdminClub(context)) {
			throw redirect({ to: "/dashboard" });
		}
	},
	loader: async ({ context }) => {
		const club = effectiveAdminClub(context);
		if (!club) {
			return {
				guests: [],
				clubId: "",
				clubName: "",
				clubSlug: null,
				inviteContext: NO_INVITE_CONTEXT,
				guestInviteTemplates: NO_INVITE_TEMPLATES,
				guestInviteTemplatesFailed: false,
				profiles: NO_PROFILES,
				otherAdminClubs: NO_OTHER_CLUBS,
				readOnly: false,
			};
		}
		let guestInviteTemplatesFailed = false;
		const [
			guests,
			resolved,
			inviteContext,
			guestInviteTemplates,
			profiles,
			otherAdminClubs,
		] = await Promise.all([
			getGuestPipeline({ data: club.clubId }),
			getClubByIdentifier({ data: club.clubId }),
			getGuestInviteContext({ data: club.clubId }),
			// The club's own invite wording (#1547): a failed read drafts with the
			// built-in text rather than taking the pipeline down.
			// The page says so (`guestInviteTemplatesFailed`) rather than silently
			// drafting wording the club did not write.
			getGuestInviteTemplates({ data: club.clubId }).catch(() => {
				guestInviteTemplatesFailed = true;
				return NO_INVITE_TEMPLATES;
			}),
			// Captions and counts are decoration on this page: a failed read
			// degrades to none of them rather than taking the pipeline down.
			getGuestProfiles({ data: club.clubId }).catch(() => NO_PROFILES),
			// The viewer's OTHER clubs (#1127): also decoration, and failing closed
			// (no cross-club menu items) is the safe way for it to fail.
			getOtherAdminClubs({ data: club.clubId }).catch(() => NO_OTHER_CLUBS),
		]);
		return {
			guests,
			profiles,
			otherAdminClubs,
			clubId: club.clubId,
			clubName: club.name,
			clubSlug: resolved?.slug ?? null,
			inviteContext,
			guestInviteTemplates,
			guestInviteTemplatesFailed,
			// A READ-ONLY impersonation passes the admin-view read that loads this
			// page but not the admin write `recordGuestInvite` runs, so its invite
			// links would open a draft and then fail to record (#899).
			readOnly:
				context.impersonating?.mode === "read_only" &&
				context.impersonating.clubId === club.clubId,
		};
	},
	component: VpMembership,
	head: ({ match }) => ({
		meta: [
			{
				title: navPageTitle("/admin/vp-membership", match.context),
			},
		],
	}),
});

/** The next meeting, plus its video call link for a template that opts into
 *  `{joinLink}` (#1547). Optional: a deploy that predates the field reads as none. */
type InviteContext = NextMeetingSummary & { joinLink?: string | null };

const NO_INVITE_CONTEXT: InviteContext = {
	timezone: "UTC",
	nextMeeting: null,
	joinLink: null,
};

const NO_INVITE_TEMPLATES: GuestInviteTemplates = {};

const NO_PROFILES: { rows: GuestProfileRow[]; brought: BroughtCount[] } = {
	rows: [],
	brought: [],
};

/** Convert a guest; `confirmedEmail` is the officer's answer for an unconfirmed address (#1157). */
type ConvertGuest = (
	guest: PipelineGuestRow,
	confirmedEmail?: string | null,
) => Promise<boolean>;

const NO_OTHER_CLUBS: OtherAdminClub[] = [];

const STAGES: { id: GuestStage; label: string; blurb: string; tone: string }[] =
	[
		{
			id: "prospect",
			label: "Prospects",
			blurb: "New visitors — reach out",
			tone: "text-link",
		},
		{
			id: "following_up",
			label: "Following up",
			blurb: "In conversation",
			tone: "text-foreground",
		},
		{
			id: "joined",
			label: "Joined",
			blurb: "Became members 🎉",
			tone: "text-success-strong",
		},
		{
			id: "lost",
			label: "Lost",
			blurb: "Not moving forward",
			tone: "text-muted-foreground",
		},
	];

const MANUAL_STAGES: { id: ManualGuestStage; label: string }[] = [
	{ id: "prospect", label: "Prospect" },
	{ id: "following_up", label: "Following up" },
	{ id: "lost", label: "Lost" },
];

/** The one error toast every write on this page shows. */
function toastError(err: unknown) {
	toast.error(err instanceof Error ? err.message : "Something went wrong.");
}

function VpMembership() {
	const {
		guests,
		profiles,
		clubId,
		clubName,
		clubSlug,
		inviteContext,
		guestInviteTemplates,
		guestInviteTemplatesFailed,
		readOnly,
		otherAdminClubs,
	} = Route.useLoaderData();
	// Kind / home club / introducer per guest (#1050), keyed for the rows.
	const profileById = new Map(profiles.rows.map((p) => [p.guestId, p]));
	// Visiting Toastmasters are outside the follow-up funnel (#1608): the four
	// lanes hold `visitor` guests only, and the rest are listed apart. A guest
	// with no profile entry reads as a visitor.
	const isVisiting = (g: { id: string }) =>
		profileById.get(g.id)?.kind === "visiting_toastmaster";
	const funnelGuests = guests.filter((g) => !isVisiting(g));
	const visitingToastmasters = guests
		.filter(isVisiting)
		.sort((a, b) => a.name.localeCompare(b.name));
	const router = useRouter();
	const [busyId, setBusyId] = useState<string | null>(null);

	// The absolute guest-book URL is derived in the browser so the QR/printed
	// link match the origin the admin is on (dev, preview, or prod). The QR is
	// STABLE — the guest-book route resolves the current meeting itself.
	const [origin, setOrigin] = useState("");
	useEffect(() => setOrigin(window.location.origin), []);
	const guestBookUrl = clubSlug ? `${origin}/club/${clubSlug}/guest-book` : "";
	// The next meeting's PUBLIC agenda, for the invite draft (#899). Built from
	// the slim summary only — never `join_url`, never a personal `?as=` link.
	const next = inviteContext.nextMeeting;
	const inviteShareUrl = next
		? `${origin}/club/${encodeURIComponent(clubSlug ?? clubId)}/meeting/${encodeURIComponent(next.urlKey)}`
		: "";

	/**
	 * Record that this officer opened an invite draft (#899). Fire-and-forget
	 * from the link's `onClick`: the draft has already opened in their own app,
	 * so a failed record must not block it — it only surfaces a toast.
	 */
	function recordInvite(guestId: string, meetingId: string) {
		recordGuestInvite({ data: { clubId, guestId, meetingId } })
			.then(() => router.invalidate())
			.catch((err: unknown) =>
				showWriteError(err, "Couldn't record that invite."),
			);
	}

	async function move(guestId: string, stage: ManualGuestStage) {
		setBusyId(guestId);
		try {
			await setGuestStage({ data: { clubId, guestId, stage } });
			await router.invalidate();
		} catch (err) {
			toastError(err);
		} finally {
			setBusyId(null);
		}
	}

	/**
	 * Convert, from "Joined… → New member", which is its confirmation. Resolves
	 * whether it worked, so the dialog stays open on a refusal (#617 refuses a
	 * guest already on the roster) and the admin can pick the link instead.
	 */
	async function convert(
		guest: PipelineGuestRow,
		confirmedEmail?: string | null,
	): Promise<boolean> {
		setBusyId(guest.id);
		try {
			const res = await convertGuestToMember({
				// `confirmedEmail` is sent only when the officer was asked about an
				// address typed on the public guest book (#1157): a card with a
				// vouched address, or none, sends nothing, as it always did.
				data: {
					clubId,
					guestId: guest.id,
					...(confirmedEmail !== undefined ? { confirmedEmail } : {}),
				},
			});
			// Convert reuses the person's existing membership in this club when
			// there is one, and #501 made it WAKE that row when it had lapsed —
			// otherwise the new member was hidden from the roster, the sign-up
			// sheet, the season grid and every picker, behind this very toast
			// saying it had worked. That wake-up also writes an elevated
			// `club_role` back down, and ends any open officer term the row was
			// still carrying (#805) — both would otherwise hand back club-admin
			// authority. The notice rides the existing success surface rather than
			// a dialog: it is information, not a decision.
			//
			// Composed by `convertNoticeDescription` rather than assembled here,
			// because which sentences apply is a rule with a wrong answer in it —
			// two permission changes can ride one button press and either can be
			// absent. A pure function is the half a unit test can hold.
			//
			// Silent unless the server reported a reactivation, which it does only
			// when the reused row was NOT already active, or a shared roster
			// address (#759), which it reports on a FRESH membership too. Reuse of
			// a live membership is ordinary dedup, and a notice fired on the
			// common path is one admins learn to ignore.
			const description = convertNoticeDescription(res);
			toast.success(
				`${guest.name} is now a member. 🎉`,
				description ? { description } : undefined,
			);
			await router.invalidate();
			return true;
		} catch (err) {
			toastError(err);
			return false;
		} finally {
			setBusyId(null);
		}
	}

	return (
		<PageContainer className="space-y-6">
			<div>
				<h1 className="font-display text-3xl font-semibold tracking-[-0.02em]">
					VP Membership
				</h1>
				<p className="mt-1 text-sm text-muted-foreground">
					Your guest pipeline — capture visitors at the door, follow up, and
					convert prospects into members.
				</p>
			</div>

			{/* Guest-book QR — stable, printable table-tent front door. */}
			<div className="grid gap-4 rounded-2xl border border-border bg-surface-raised p-5 shadow-[0_14px_30px_rgba(23,58,64,.06)] sm:grid-cols-[auto_1fr] sm:items-center">
				<div className="qr-tent flex flex-col items-center gap-3 rounded-xl bg-white p-4 text-center">
					{guestBookUrl ? (
						<QRCodeSVG value={guestBookUrl} size={168} marginSize={0} />
					) : (
						<div className="flex size-[168px] items-center justify-center">
							<Loader2 className="size-6 animate-spin text-muted-foreground" />
						</div>
					)}
					<div className="max-w-[200px] text-sm font-semibold text-black">
						Scan to sign the {clubName} guest book
					</div>
				</div>
				<div className="min-w-0 space-y-3">
					<div>
						<h2 className="text-sm font-bold tracking-[-0.01em]">
							Guest book link
						</h2>
						<p className="text-xs text-muted-foreground">
							Print it as a table tent, or share the link. Guests self-register
							and are recorded at the current meeting — no app or login needed.
						</p>
					</div>
					<div className="break-all rounded-lg border border-border bg-surface-soft px-3 py-2 font-mono text-xs text-foreground">
						{guestBookUrl || "…"}
					</div>
					<Button
						type="button"
						variant="outline"
						size="sm"
						onClick={() => window.print()}
						disabled={!guestBookUrl}
					>
						<Printer className="size-4" aria-hidden />
						Print sign
					</Button>
				</div>
			</div>

			{/* Pipeline, bucketed by stage. The id is a fragment target: `/tour`'s
			    screenshot capture (#901) links straight to it, and
			    `scroll-mt-24` lands it below the sticky top bar, not under it. */}
			{guestInviteTemplatesFailed ? (
				<output
					data-testid="invite-templates-failed"
					className="block rounded-md border border-warning/60 bg-warning/10 px-3 py-2 text-sm text-warning-foreground"
				>
					Couldn't load your club's custom invite wording; drafts below use the
					default text.
				</output>
			) : null}

			<div id="guest-pipeline" className="scroll-mt-24 space-y-6">
				{STAGES.map((stage) => {
					const inStage = funnelGuests.filter((g) => g.stage === stage.id);
					return (
						<Section
							key={stage.id}
							title={stage.label}
							titleTone={stage.tone}
							count={inStage.length}
							subtitle={stage.blurb}
						>
							{inStage.length === 0 ? (
								<EmptyRow>No guests here yet.</EmptyRow>
							) : (
								inStage.map((g) => (
									<GuestRow
										key={g.id}
										guest={g}
										profile={profileById.get(g.id) ?? null}
										clubId={clubId}
										busy={busyId === g.id}
										onMove={move}
										onConvert={convert}
										otherAdminClubs={otherAdminClubs ?? NO_OTHER_CLUBS}
										timezone={inviteContext.timezone}
										invite={{
											clubName,
											readOnly,
											nextMeeting: next,
											shareUrl: inviteShareUrl,
											templates: guestInviteTemplates ?? NO_INVITE_TEMPLATES,
											joinLink: inviteContext.joinLink ?? null,
											onRecord: recordInvite,
										}}
									/>
								))
							)}
						</Section>
					);
				})}
			</div>

			{visitingToastmasters.length > 0 ? (
				<details
					data-testid="visiting-toastmasters"
					className="rounded-2xl border border-border bg-surface-raised"
				>
					<summary className="cursor-pointer px-5 py-3 text-sm font-bold">
						Visiting Toastmasters ({visitingToastmasters.length})
					</summary>
					<p className="px-5 pb-2 text-xs text-muted-foreground">
						Toastmasters from other clubs. They take roles and sign the guest
						book, and are not followed up.
					</p>
					<div className="border-t border-border">
						{visitingToastmasters.map((g) => (
							<GuestRow
								key={g.id}
								guest={g}
								profile={profileById.get(g.id) ?? null}
								clubId={clubId}
								busy={busyId === g.id}
								onMove={move}
								onConvert={convert}
								otherAdminClubs={otherAdminClubs ?? NO_OTHER_CLUBS}
								timezone={inviteContext.timezone}
								invite={{
									clubName,
									readOnly,
									nextMeeting: next,
									shareUrl: inviteShareUrl,
									templates: guestInviteTemplates ?? NO_INVITE_TEMPLATES,
									joinLink: inviteContext.joinLink ?? null,
									onRecord: recordInvite,
								}}
							/>
						))}
					</div>
				</details>
			) : null}

			<BroughtBySection brought={profiles.brought} />

			{/* Print: show only the QR tent, hide the app chrome + pipeline. */}
			<style>{`
				@media print {
					body * { visibility: hidden !important; }
					.qr-tent, .qr-tent * { visibility: visible !important; }
					.qr-tent {
						position: fixed; inset: 0; margin: auto;
						width: 60vw; height: max-content;
						border: 1px solid #d5e0dc; border-radius: 16px;
					}
					@page { margin: 24px; }
				}
			`}</style>
		</PageContainer>
	);
}

function Section({
	title,
	titleTone,
	subtitle,
	count,
	children,
}: {
	title: string;
	titleTone: string;
	subtitle: string;
	count: number;
	children: React.ReactNode;
}) {
	return (
		<div>
			<div className="mb-2.5 flex items-baseline justify-between gap-3">
				<div>
					<h2 className={cn("text-sm font-bold tracking-[-0.01em]", titleTone)}>
						{title}{" "}
						<span className="text-muted-foreground tabular-nums">
							· {count}
						</span>
					</h2>
					<p className="text-xs text-muted-foreground">{subtitle}</p>
				</div>
			</div>
			<div className="overflow-hidden rounded-2xl border border-border bg-surface-raised shadow-[0_14px_30px_rgba(23,58,64,.06)]">
				{children}
			</div>
		</div>
	);
}

/**
 * "Visitors introduced" (#1050, Easy-Speak's report of the same name): each
 * member who brought a guest, and how many. The counts come from the same rows
 * each guest's "Brought by" line reads (`countBroughtByMember`), so they add up
 * to exactly the guests shown with an introducer.
 */
function BroughtBySection({ brought }: { brought: BroughtCount[] }) {
	const total = brought.reduce((n, b) => n + b.count, 0);
	return (
		<Section
			title="Visitors introduced"
			titleTone="text-foreground"
			count={total}
			subtitle="Who brought your guests — set it from a guest's Edit"
		>
			{brought.length === 0 ? (
				<EmptyRow>No introductions recorded yet.</EmptyRow>
			) : (
				<ul data-slot="brought-by-counts">
					{brought.map((b) => (
						<li
							key={b.memberId}
							className="flex items-center justify-between gap-3 border-b border-border px-5 py-2.5 text-sm last:border-b-0"
						>
							<span className="min-w-0 truncate font-semibold">{b.name}</span>
							<span className="shrink-0 tabular-nums text-muted-foreground">
								{b.count} guest{b.count === 1 ? "" : "s"}
							</span>
						</li>
					))}
				</ul>
			)}
		</Section>
	);
}

function EmptyRow({ children }: { children: React.ReactNode }) {
	return (
		<p className="px-5 py-8 text-center text-sm text-muted-foreground">
			{children}
		</p>
	);
}

interface InviteProps {
	clubName: string;
	/** Read-only impersonation: the write would be refused, so offer nothing. */
	readOnly: boolean;
	nextMeeting: NextMeetingSummary["nextMeeting"];
	shareUrl: string;
	/** The club's own invite wording; `{}` means the built-in text (#1547). */
	templates: GuestInviteTemplates;
	/** The next meeting's video call link, for `{joinLink}`; null when unset. */
	joinLink: string | null;
	onRecord: (guestId: string, meetingId: string) => void;
}

/**
 * "Invited to Thu, Oct 9 · by Sam · invited to 3 meetings" (#899). A row means
 * an officer OPENED a draft; the app cannot see whether it was sent, and says
 * "Invited" on that understanding. A meeting that has since started reads
 * "Last invited to …". An upcoming invite is the state an officer acts on, so
 * the lead renders as a badge; a past one stays muted text.
 */
function inviteHistory(
	guest: Pick<PipelineGuestRow, "lastInvite" | "inviteCount">,
	timezone: string,
	now: Date,
): { upcoming: boolean; lead: string; detail: string } | null {
	const last = guest.lastInvite;
	if (!last) return null;
	const at = new Date(last.meetingAt);
	const date = formatMeetingDate(at, timezone);
	const upcoming = at.getTime() >= now.getTime();
	const lead = upcoming ? `Invited to ${date}` : `Last invited to ${date}`;
	const by = last.invitedByName ? ` · by ${last.invitedByName}` : "";
	const count =
		guest.inviteCount > 1 ? ` · invited to ${guest.inviteCount} meetings` : "";
	return { upcoming, lead, detail: `${by}${count}` };
}

/**
 * The invite control on a Prospects / Following up row (#899): "Invite to
 * {date}" followed by `NudgeButtons`' own WhatsApp / Email drafts. Tapping one
 * opens the officer's own app (the human sends) and records the invite through
 * `onContacted`. Disabled, with the reason visible and as a `title`, when
 * there is no next meeting or no contact — the no-meeting reason wins.
 */
function GuestInvite({
	guest,
	phone,
	email,
	invite,
	timezone,
}: {
	guest: PipelineGuestRow;
	phone: string | null;
	email: string | null;
	invite: InviteProps;
	timezone: string;
}) {
	const next = invite.nextMeeting;
	const meetingDate = next ? formatMeetingDate(next.scheduledAt, timezone) : "";
	const reason = invite.readOnly
		? "Read-only view: invites can't be recorded"
		: !next
			? "Schedule the next meeting first"
			: !phone && !email
				? "Add an email or phone to invite"
				: null;
	// Already invited to this very meeting: the control becomes a re-send
	// rather than repeating the date as if new. Read from every invited meeting,
	// not `lastInvite`, which is only the latest-opened draft. A disabled control
	// keeps the date so its reason ("Add an email or phone…") reads against it.
	const alreadyInvited =
		!!next && !reason && guest.invitedMeetingIds.includes(next.id);
	const label = !next
		? "Invite"
		: alreadyInvited
			? "Resend invite"
			: `Invite to ${meetingDate}`;
	if (reason || !next) {
		return (
			<fieldset
				aria-label={label}
				aria-disabled="true"
				data-slot="guest-invite"
				title={reason ?? undefined}
				className="m-0 flex min-w-0 items-center gap-1.5 border-0 p-0"
			>
				<span className="text-xs font-semibold text-muted-foreground opacity-60">
					{label}
				</span>
				<span
					data-slot="guest-invite-reason"
					className="text-xs text-muted-foreground"
				>
					{reason}
				</span>
			</fieldset>
		);
	}
	const meetingId = next.id;
	const kind = inviteKindFor(guest);
	const body = customTemplateFor(invite.templates, kind, "body");
	const subject = customTemplateFor(invite.templates, kind, "subject");
	// A field the club has not edited stays on the built-in builder, so a club
	// that never opened the editor sees no change (#1547).
	const custom =
		body === null && subject === null
			? undefined
			: {
					body,
					subject,
					values: guestInviteValues({
						guestName: greetingName(guest),
						clubName: invite.clubName,
						meeting: next,
						shareUrl: invite.shareUrl,
						joinLink: invite.joinLink,
						guest,
						timeZone: timezone,
					}),
				};
	return (
		<fieldset
			aria-label={label}
			data-slot="guest-invite"
			className="m-0 flex min-w-0 items-center gap-1.5 border-0 p-0"
		>
			<span className="text-xs font-semibold">{label}</span>
			<NudgeButtons
				mode="invite"
				inviteKind={kind}
				name={guest.name}
				preferredName={guest.preferredName}
				phone={phone}
				email={email}
				meetingDate={meetingDate}
				meetingTime={formatMeetingTime(next.scheduledAt, timezone)}
				location={next.location}
				clubName={invite.clubName}
				shareUrl={invite.shareUrl}
				custom={custom}
				onContacted={() => invite.onRecord(guest.id, meetingId)}
			/>
		</fieldset>
	);
}

function GuestRow({
	guest,
	profile,
	clubId,
	busy,
	onMove,
	onConvert,
	otherAdminClubs,
	timezone,
	invite,
}: {
	guest: PipelineGuestRow;
	/** Kind / home club / introducer (#1050); null if the read did not have it. */
	profile: GuestProfileRow | null;
	clubId: string;
	busy: boolean;
	onMove: (guestId: string, stage: ManualGuestStage) => void;
	onConvert: ConvertGuest;
	/** The viewer's other admin/officer clubs (#1127). */
	otherAdminClubs: OtherAdminClub[];
	timezone: string;
	invite: InviteProps;
}) {
	// STRANDED, not joined: converted once, then the membership was removed from
	// the roster, which nulls `converted_membership_id` and leaves `stage` saying
	// `joined` forever (#618). Every control here used to be gated on the stage
	// alone, so the card rendered a green "Member" badge for a member who no
	// longer existed and offered nothing at all — the stage buttons were hidden,
	// Convert was hidden, and delete was hidden. Treating it as not-joined is what
	// gives the row its controls back; the badge below says which case it is
	// rather than silently pretending the stage column reads something it doesn't.
	// `GuestRowActions` derives the same pair for the controls.
	const stranded = isStrandedConvertedGuest(guest);
	const visits =
		guest.visitCount === 0
			? "No recorded visits"
			: `${guest.visitCount} visit${guest.visitCount === 1 ? "" : "s"}`;
	const firstVisit = guest.firstVisitAt
		? `first ${formatShortDate(guest.firstVisitAt, timezone)}`
		: null;
	const outsideFunnel = profile?.kind === "visiting_toastmaster";
	// The Visiting Toastmasters section also shows the last visit (#1608).
	const lastVisit =
		outsideFunnel && guest.lastVisitAt
			? `last ${formatShortDate(guest.lastVisitAt, timezone)}`
			: null;
	const invitable = isInvitableGuest({
		stage: guest.stage,
		kind: profile?.kind ?? "visitor",
	});
	const invited = inviteHistory(guest, timezone, new Date());
	// Phone and email used to be joined into one string, which can't carry a
	// link. They are elements now, so the "·" between them is an element too —
	// and it must agree with what `WhatsAppPhoneLink` actually RENDERS (it trims
	// and renders nothing for a blank value), not with the raw column, or a
	// whitespace-only phone leaves a separator dangling in front of the email.
	//
	// A boolean for the phone but the VALUE for the email, because the two are
	// rendered by different owners: `WhatsAppPhoneLink` trims the phone itself,
	// so this call site only has to decide whether to render it, while the
	// `mailto:` below is built here — and it must use the same trimmed string the
	// gate tested, or `" a@b.com "` ships as `mailto: a@b.com `.
	const hasPhone = (guest.phone ?? "").trim() !== "";
	// The VOUCHED address, else the card's unconfirmed note from the public guest
	// book (#1157). The note is shown and linked like the address (a follow-up is
	// a draft an officer sends), but flagged: nobody has confirmed it.
	const vouchedEmail = (guest.email ?? "").trim();
	const bookEmail = (guest.bookEmail ?? "").trim();
	const email = vouchedEmail || bookEmail;
	const unconfirmed = !vouchedEmail && bookEmail !== "";
	const kindCaption = profile
		? guestKindCaption(profile.kind, profile.homeClub)
		: null;
	const broughtBy = profile?.introducedByName ?? null;

	return (
		<div className="flex flex-col gap-3 border-b border-border px-5 py-3.5 last:border-b-0 sm:flex-row sm:items-center sm:justify-between">
			{/* The identity side keeps a floor and the controls wrap instead. With
			    the controls `shrink-0`, a laptop-width pane squeezed the name,
			    contact and invite badge into a ~40px column, one word a line. */}
			<div className="flex min-w-0 items-center gap-3 sm:w-60 sm:shrink-0">
				<MemberAvatar
					tone={toneFromSeed(guest.id)}
					initials={initialsOf(guest.name)}
					size={38}
				/>
				<div className="min-w-0 leading-[1.3]">
					<div className="truncate text-sm font-bold">{guest.name}</div>
					{kindCaption ? (
						<div
							data-slot="guest-kind-caption"
							className="truncate text-xs font-semibold text-success"
						>
							{kindCaption}
						</div>
					) : null}
					{invited ? (
						<div
							data-slot="guest-invite-history"
							className="text-xs text-muted-foreground"
						>
							{invited.upcoming ? (
								<span
									data-slot="guest-invited-badge"
									className="mr-0.5 inline-block rounded-full border border-border bg-surface-soft px-2 py-0.5 text-xs font-semibold text-success"
								>
									{invited.lead}
								</span>
							) : (
								invited.lead
							)}
							{invited.detail}
						</div>
					) : null}
					{hasPhone || email ? (
						// `gap-y-0.5`: this line could not wrap while it was one truncated
						// string, and now it can — two elements with no leading between
						// them read as one smudged block on a narrow card.
						<div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
							{hasPhone ? (
								<span className="inline-flex items-center gap-1.5">
									<WhatsAppPhoneLink phone={guest.phone} name={guest.name} />
									<SmsPhoneLink phone={guest.phone} name={guest.name} />
								</span>
							) : null}
							{email ? (
								// The separator is BOUND to the email, not a sibling of it. As
								// its own flex item in a wrappable container it could be pushed
								// to the end of line 1 with the address starting line 2 —
								// a dangling "·" reading as punctuation on the phone number.
								// Wrapping the pair in one flex child makes them wrap together.
								// `min-w-0` moves onto this child so the address can still
								// truncate inside it.
								<span className="flex min-w-0 items-center gap-x-2">
									{hasPhone ? <span aria-hidden>·</span> : null}
									{/* `mailtoHref`, not raw interpolation. A stored
									    "a@b.com?bcc=x&subject=y" would otherwise become live
									    mailto HEADERS — the reader's own client would silently
									    blind-copy a third party on a message they thought was
									    private. The two free-text writers of a guest's address
									    (now `people.email`, #1125) are validated in the same
									    change; rows written before that persist, so both halves
									    are needed. */}
									{/* `data-slot="wa-email"` + `text-primary`, matching the phone
									    link beside it. Third instance of the same pair: the
									    unlayered `a { color }` rule in styles.css beats any
									    layered utility, so this address rendered --lagoon-deep
									    (#328f97, 3.81:1) at 12px — under AA — while its peer
									    rendered --lagoon-ink (5.82:1). */}
									<a
										href={mailtoHref(email)}
										data-slot="wa-email"
										className="min-w-0 truncate text-primary hover:underline"
									>
										{email}
									</a>
									{unconfirmed ? (
										<span
											data-slot="unconfirmed-email-badge"
											title="Typed on the public guest book. Not confirmed by an officer."
											className="shrink-0 rounded-full border border-border bg-surface-soft px-2 py-0.5 text-xs font-semibold text-muted-foreground"
										>
											Unconfirmed
										</span>
									) : null}
								</span>
							) : null}
						</div>
					) : null}
					<div className="text-xs text-muted-foreground">
						{visits}
						{firstVisit ? ` · ${firstVisit}` : ""}
						{lastVisit ? ` · ${lastVisit}` : ""}
					</div>
					{broughtBy ? (
						<div
							data-slot="guest-brought-by"
							className="truncate text-xs text-muted-foreground"
						>
							Brought by {broughtBy}
						</div>
					) : null}
				</div>
			</div>

			{/* Three controls, not eight (asked for directly, 2026-09-28): the
			    invite, which is the job this page exists for, stays out; moving
			    lanes is ONE dropdown; everything rare sits behind ⋯. */}
			<div className="flex min-w-0 flex-wrap items-center gap-1.5 sm:justify-end">
				{invitable ? (
					<GuestInvite
						guest={guest}
						phone={hasPhone ? guest.phone : null}
						email={email || null}
						invite={invite}
						timezone={timezone}
					/>
				) : null}
				{stranded ? (
					<span
						data-slot="stranded-badge"
						title="This guest was converted to a member, and that member has since been removed from the roster."
						className="rounded-full bg-surface-raised px-2.5 py-1 text-xs font-bold text-muted-foreground"
					>
						Member removed
					</span>
				) : null}
				<GuestRowActions
					guest={guest}
					clubId={clubId}
					busy={busy}
					onMove={onMove}
					onConvert={onConvert}
					otherAdminClubs={otherAdminClubs}
					outsideFunnel={outsideFunnel}
					timezone={timezone}
				/>
			</div>
		</div>
	);
}

/**
 * What deleting this guest will actually do, spelled out: held roles go back to
 * Open, and their visit history goes with them. A guest who really visited
 * should be moved to Lost instead — delete is for mistakes (#364).
 */
function deleteBlurb(guest: PipelineGuestRow): string {
	const held =
		guest.heldSlotCount > 0
			? `They hold ${guest.heldSlotCount} role${
					guest.heldSlotCount === 1 ? "" : "s"
				}, which will be reset to Open. `
			: "";
	const kept =
		guest.visitCount > 0
			? " If they really visited, move them to Lost instead so the record is kept."
			: "";
	return `${held}Their visits and minutes entries go with them. This can't be undone.${kept}`;
}

/**
 * A guest row's lane dropdown, its ⋯ menu, and the dialogs both open.
 *
 * The lane dropdown shows where the guest is and moves them: Prospect,
 * Following up and Lost directly, and "Joined…" through `GuestJoinedDialog`,
 * which is where Convert and "Already a member?" now live as the two answers to
 * one question. They used to be two buttons side by side whose difference —
 * whether a NEW roster member gets created — neither label said.
 *
 * The ⋯ menu holds what is rare: Edit, Delete (#364), and the two reversals,
 * Unlink (#635) and Undo conversion (#618). Each row owns its dialog state.
 */
function GuestRowActions({
	guest,
	clubId,
	busy: rowBusy,
	onMove,
	onConvert,
	otherAdminClubs,
	outsideFunnel,
	timezone,
}: {
	guest: PipelineGuestRow;
	clubId: string;
	busy: boolean;
	onMove: (guestId: string, stage: ManualGuestStage) => void;
	onConvert: ConvertGuest;
	otherAdminClubs: OtherAdminClub[];
	/** A Visiting Toastmaster (#1608): no lane to move between; Joined… only. */
	outsideFunnel: boolean;
	/** The club's zone, for the dates in the undo message (#1769). */
	timezone: string;
}) {
	const router = useRouter();
	const [joinedOpen, setJoinedOpen] = useState(false);
	const [editOpen, setEditOpen] = useState(false);
	const [linkOpen, setLinkOpen] = useState(false);
	const [deleteOpen, setDeleteOpen] = useState(false);
	const [ownBusy, setOwnBusy] = useState(false);
	const busy = rowBusy || ownBusy;
	// Derived here from `guest`, not passed beside it, so the two cannot
	// disagree. STRANDED = converted once, then the membership was removed
	// (#618): it gets the lane dropdown and Delete back.
	const stranded = isStrandedConvertedGuest(guest);
	const joined = guest.stage === "joined" && !stranded;

	// THREE states, not two, and both single-boolean versions of this were wrong.
	//
	// Gating on `convertedMembershipId` alone put an Unlink on every REAL convert,
	// where it fails every time — telling the admin the guest is "not linked to a
	// member" while the card beside it says Member. Gating on `linkReversible`
	// alone then offered a real convert the LINK action, which the seam refuses
	// for the opposite reason.
	//
	// A real convert gets neither: it already created a Person and a membership,
	// so there is nothing to link and nothing Unlink can safely undo (#618 owns
	// that, and only when the conversion carries the record its undo replays — a
	// conversion older than that would be refused, and an action that always
	// fails is worse than none).
	const linkedByLink = guest.linkReversible;
	const convertedForReal =
		Boolean(guest.convertedMembershipId) && !guest.linkReversible;
	const canUndoConversion = convertedForReal && guest.conversionUndoable;
	const manualStage = MANUAL_STAGES.find((s) => s.id === guest.stage);
	// A stranded guest's stage column still reads `joined`, which is no lane it
	// can be moved "from"; the trigger says what to do instead of naming a lane
	// it is not really in. The accessible name reads the same words.
	const laneLabel = manualStage?.label ?? "Move to…";

	// Across clubs (#1127). A converted guest (`stage` joined, stranded or not) is
	// never the source of Add, Link or Separate, so none is offered for one.
	// "Add to" lists only the viewer's own clubs the Person is not in yet, which
	// the server worked out (`addableTo`); the labels come from the club list.
	const crossClubOpen = guest.stage !== "joined";
	const addTargets = crossClubOpen
		? otherAdminClubs.filter((c) => guest.addableTo?.includes(c.clubId))
		: [];
	const canLinkAcrossClubs = crossClubOpen && otherAdminClubs.length > 0;
	const canSeparate = crossClubOpen && guest.sharedWithOtherClub === true;

	/** Disable the row's controls while `work` runs, and toast if it throws. */
	async function withBusyToast(work: () => Promise<void>) {
		setOwnBusy(true);
		try {
			await work();
		} catch (err) {
			toastError(err);
		} finally {
			setOwnBusy(false);
		}
	}

	function onUnlink() {
		void withBusyToast(async () => {
			await unlinkGuestFromMember({ data: { clubId, guestId: guest.id } });
			toast.success(`${guest.name} is no longer linked.`);
			await router.invalidate();
		});
	}

	function onUndoConversion() {
		// A confirm, like Convert's own dialog — this one deletes a roster row,
		// and the menu sits on a card the admin may have opened for another reason.
		if (
			!window.confirm(
				undoConversionConfirmText(
					guest.name,
					guest.conversionCreatedMembership,
					guest.conversionEditedSince,
				),
			)
		) {
			return;
		}
		void withBusyToast(async () => {
			const res = await undoGuestConversion({
				data: { clubId, guestId: guest.id },
			});
			const base = res.statusLeftAs
				? `${guest.name} is a guest again. Their membership was left ` +
					`standing as ${res.statusLeftAs}, and it keeps its roles.`
				: `${guest.name} is a guest again.`;
			const stayed = undoLeftWithMemberLines(
				guest.name,
				res.leftWithMember,
				timezone,
			);
			if (stayed.length === 0) {
				toast.success(base);
			} else {
				// A list the officer must act on stays up until dismissed.
				toast.success(base, {
					description: (
						<ul className="list-disc pl-4">
							{stayed.map((line) => (
								<li key={line}>{line}</li>
							))}
						</ul>
					),
					duration: Number.POSITIVE_INFINITY,
					closeButton: true,
				});
			}
			await router.invalidate();
		});
	}

	function onAddToClub(club: OtherAdminClub) {
		void withBusyToast(async () => {
			await addGuestToClub({
				data: { fromClubId: clubId, guestId: guest.id, toClubId: club.clubId },
			});
			toast.success(`${guest.name} added to ${club.name} as a prospect.`);
			await router.invalidate();
		});
	}

	function onSeparate() {
		if (
			!window.confirm(
				`Separate ${guest.name} from the other clubs? They get a record of ` +
					`their own here, with no email or phone. The other clubs keep the ` +
					`person and contact they had.`,
			)
		) {
			return;
		}
		void withBusyToast(async () => {
			await separateGuest({ data: { clubId, guestId: guest.id } });
			toast.success(`${guest.name} is now separate from other clubs.`);
			await router.invalidate();
		});
	}

	function onDelete() {
		void withBusyToast(async () => {
			const res = await deleteGuest({ data: { clubId, guestId: guest.id } });
			toast.success(
				res.slotsReopened > 0
					? `${guest.name} deleted. ${res.slotsReopened} role${
							res.slotsReopened === 1 ? "" : "s"
						} reset to Open.`
					: `${guest.name} deleted.`,
			);
			setDeleteOpen(false);
			await router.invalidate();
		});
	}

	return (
		<>
			{joined ? (
				<span className="rounded-full bg-success px-2.5 py-1 text-xs font-bold text-success-foreground">
					Member
				</span>
			) : outsideFunnel ? (
				<Button
					type="button"
					variant="outline"
					size="sm"
					disabled={busy}
					onClick={() => setJoinedOpen(true)}
				>
					<UserPlus className="size-4" aria-hidden />
					Joined…
				</Button>
			) : (
				<DropdownMenu>
					<DropdownMenuTrigger asChild>
						<Button
							type="button"
							variant="outline"
							size="sm"
							disabled={busy}
							aria-label={`Lane for ${guest.name}: ${laneLabel}`}
						>
							{busy ? (
								<Loader2 className="size-4 animate-spin" aria-hidden />
							) : null}
							{laneLabel}
							<ChevronDown className="size-4 opacity-60" aria-hidden />
						</Button>
					</DropdownMenuTrigger>
					<DropdownMenuContent align="end">
						<DropdownMenuLabel>Move to</DropdownMenuLabel>
						<DropdownMenuRadioGroup
							value={manualStage?.id ?? ""}
							onValueChange={(value) => {
								const next = MANUAL_STAGES.find((s) => s.id === value);
								if (next && next.id !== guest.stage) onMove(guest.id, next.id);
							}}
						>
							{MANUAL_STAGES.map((s) => (
								<DropdownMenuRadioItem key={s.id} value={s.id}>
									{s.label}
								</DropdownMenuRadioItem>
							))}
						</DropdownMenuRadioGroup>
						<DropdownMenuSeparator />
						<DropdownMenuItem onSelect={() => setJoinedOpen(true)}>
							<UserPlus aria-hidden />
							Joined…
						</DropdownMenuItem>
					</DropdownMenuContent>
				</DropdownMenu>
			)}

			<DropdownMenu>
				<DropdownMenuTrigger asChild>
					<Button
						type="button"
						variant="outline"
						size="sm"
						disabled={busy}
						aria-label={`More actions for ${guest.name}`}
					>
						<MoreHorizontal className="size-4" aria-hidden />
					</Button>
				</DropdownMenuTrigger>
				<DropdownMenuContent align="end">
					{/* Edit is offered at every stage: the guest row is only ever the
					    record of the visitor. */}
					<DropdownMenuItem onSelect={() => setEditOpen(true)}>
						<Pencil aria-hidden />
						Edit
					</DropdownMenuItem>
					{linkedByLink ? (
						<DropdownMenuItem onSelect={onUnlink}>
							<Unlink aria-hidden />
							Unlink
						</DropdownMenuItem>
					) : null}
					{canUndoConversion ? (
						<DropdownMenuItem onSelect={onUndoConversion}>
							<Undo2 aria-hidden />
							Undo conversion
						</DropdownMenuItem>
					) : null}
					{/* Across clubs (#1127, #1175): only an officer of 2+ clubs sees "Add
					    to" and "Same person as…", and only for the clubs they run;
					    "Separate" is for this club's admin whenever another club holds
					    the same Person. */}
					{addTargets.length > 0 || canLinkAcrossClubs || canSeparate ? (
						<DropdownMenuSeparator />
					) : null}
					{addTargets.map((club) => (
						<DropdownMenuItem
							key={club.clubId}
							onSelect={() => onAddToClub(club)}
						>
							<CopyPlus aria-hidden />
							Add to {club.name}
						</DropdownMenuItem>
					))}
					{canLinkAcrossClubs ? (
						<DropdownMenuItem onSelect={() => setLinkOpen(true)}>
							<Link2 aria-hidden />
							Same person as…
						</DropdownMenuItem>
					) : null}
					{canSeparate ? (
						<DropdownMenuItem onSelect={onSeparate}>
							<Split aria-hidden />
							Separate from other clubs
						</DropdownMenuItem>
					) : null}
					{/* Not once they have converted — the server rejects it too. */}
					{joined ? null : (
						<>
							<DropdownMenuSeparator />
							<DropdownMenuItem
								variant="destructive"
								onSelect={() => setDeleteOpen(true)}
							>
								<Trash2 aria-hidden />
								Delete
							</DropdownMenuItem>
						</>
					)}
				</DropdownMenuContent>
			</DropdownMenu>

			{joined ? null : (
				<GuestJoinedDialog
					guest={guest}
					clubId={clubId}
					open={joinedOpen}
					onOpenChange={setJoinedOpen}
					onConvert={onConvert}
				/>
			)}

			{canLinkAcrossClubs ? (
				<GuestLinkDialog
					guestId={guest.id}
					guestName={guest.name}
					clubId={clubId}
					otherClubs={otherAdminClubs}
					open={linkOpen}
					onOpenChange={setLinkOpen}
				/>
			) : null}

			{/* The SHARED dialog (#727) — the same component the meeting page's
			    attendance rail opens from a guest's name. `PipelineGuestRow` is a
			    superset of `GuestEditFields`, so this row goes straight in. Do NOT
			    inline a copy back here: the form's three-way `name` / `form.get` /
			    `defaultValue` wiring is guarded in ONE file (`goes-by-field.guard
			    .test.ts`), and a second copy is a second place for it to rot
			    silently — a mismatch wipes the stored value on every save. */}
			<GuestEditDialog
				guest={guest}
				clubId={clubId}
				open={editOpen}
				onOpenChange={setEditOpen}
			/>

			{/* The confirm names exactly what delete will do — including how many
			    role slots get reset to Open — so a guest holding roles is never a
			    silent surprise. */}
			<Dialog open={deleteOpen} onOpenChange={setDeleteOpen}>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>Delete {guest.name}?</DialogTitle>
						<DialogDescription>{deleteBlurb(guest)}</DialogDescription>
					</DialogHeader>
					<DialogFooter>
						<DialogClose asChild>
							<Button type="button" variant="outline" disabled={busy}>
								Cancel
							</Button>
						</DialogClose>
						<Button
							type="button"
							variant="destructive"
							disabled={busy}
							onClick={onDelete}
						>
							{busy ? "Deleting…" : "Delete guest"}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</>
	);
}

/** A plain shape check; the server's `email()` is the authority. */
const CONFIRM_EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * "Joined…": the one question behind what used to be two buttons — is this a
 * NEW member, or someone already on the roster?
 *
 * New member is Convert: it creates their roster membership and re-points any
 * roles they hold. Already on the roster is the link (#635), for a human who
 * became a member without going through Convert — the public self-add (#616)
 * minted a `members` row with no awareness of the guest pipeline — so they show
 * in both the member picker and the guest chips, and their member row reads
 * "Never done this role" for roles they did. #617 refuses Convert for exactly
 * these rows, so the link is their only path.
 *
 * Choosing "New member" here IS the confirmation; Convert's old
 * `window.confirm` said the same thing one tap later.
 */
function GuestJoinedDialog({
	guest,
	clubId,
	open,
	onOpenChange,
	onConvert,
}: {
	guest: PipelineGuestRow;
	clubId: string;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onConvert: ConvertGuest;
}) {
	const router = useRouter();
	const stranded = isStrandedConvertedGuest(guest);
	const [step, setStep] = useState<"choose" | "link" | "confirm">("choose");
	// The address typed on the public guest book, when no officer has vouched for
	// one (#1157): converting asks about it before it can become a sign-in
	// address. A card with a vouched address, or none, converts as it always did.
	const bookEmail = (guest.bookEmail ?? "").trim();
	const needsEmailConfirm = !(guest.email ?? "").trim() && bookEmail !== "";
	// No default: the officer picks one, so neither answer is a click-through.
	const [emailChoice, setEmailChoice] = useState<"use" | "off" | null>(null);
	const [emailInput, setEmailInput] = useState(bookEmail);
	const confirmedEmail = emailInput.trim();
	const emailChoiceReady =
		emailChoice === "off" ||
		(emailChoice === "use" && CONFIRM_EMAIL_PATTERN.test(confirmedEmail));
	const [busy, setBusy] = useState(false);
	const [query, setQuery] = useState("");
	const [candidates, setCandidates] = useState<LinkCandidate[] | null>(null);
	const [picked, setPicked] = useState<LinkCandidate | null>(null);

	function setOpen(next: boolean) {
		onOpenChange(next);
		if (!next) {
			// Reopening starts at the question, not wherever it was left.
			setStep("choose");
			setPicked(null);
			setQuery("");
			setEmailChoice(null);
			setEmailInput(bookEmail);
		}
	}

	// Loaded when the link step opens rather than with the board: this is one
	// query per guest card, and a club with fifty prospects should not pay fifty
	// roster scans to render a page where most cards are never opened.
	useEffect(() => {
		if (!open || step !== "link" || candidates) return;
		let cancelled = false;
		getLinkCandidates({ data: { clubId, guestId: guest.id } })
			.then((rows) => {
				if (!cancelled) setCandidates(rows);
			})
			.catch((err: unknown) => {
				if (cancelled) return;
				setCandidates([]);
				toast.error(
					err instanceof Error ? err.message : "Couldn't load the roster.",
				);
			});
		return () => {
			cancelled = true;
		};
	}, [open, step, candidates, clubId, guest.id]);

	const filtered = (candidates ?? [])
		.filter((c) => c.name.toLowerCase().includes(query.trim().toLowerCase()))
		// Suggested names first; the rest stay in the roster's own name order.
		.sort((a, b) => Number(b.suggested) - Number(a.suggested));

	async function onNewMember() {
		if (needsEmailConfirm) {
			setStep("confirm");
			return;
		}
		setBusy(true);
		try {
			if (await onConvert(guest)) setOpen(false);
		} finally {
			setBusy(false);
		}
	}

	async function onConfirmedConvert() {
		if (!emailChoiceReady) return;
		setBusy(true);
		try {
			if (await onConvert(guest, emailChoice === "use" ? confirmedEmail : null))
				setOpen(false);
		} finally {
			setBusy(false);
		}
	}

	async function onLink(member: LinkCandidate) {
		setBusy(true);
		try {
			await linkGuestToMember({
				data: { clubId, guestId: guest.id, memberId: member.id },
			});
			toast.success(`${guest.name} is linked to ${member.name}.`);
			setCandidates(null);
			setOpen(false);
			await router.invalidate();
		} catch (err) {
			toastError(err);
		} finally {
			setBusy(false);
		}
	}

	return (
		<Dialog open={open} onOpenChange={setOpen}>
			<DialogContent className="sm:max-w-md">
				{step === "choose" ? (
					<>
						<DialogHeader>
							<DialogTitle>{guest.name} joined?</DialogTitle>
							<DialogDescription>
								{stranded
									? "Their earlier membership was removed from the roster. Which is it now?"
									: "Which is it?"}
							</DialogDescription>
						</DialogHeader>
						<div className="grid gap-2">
							<button
								type="button"
								data-slot="joined-new-member"
								disabled={busy}
								onClick={() => void onNewMember()}
								className="flex items-start gap-3 rounded-lg border border-border bg-card px-3 py-3 text-left transition-colors hover:bg-accent disabled:opacity-60"
							>
								{busy ? (
									<Loader2
										className="mt-0.5 size-4 shrink-0 animate-spin"
										aria-hidden
									/>
								) : (
									<UserPlus className="mt-0.5 size-4 shrink-0" aria-hidden />
								)}
								<span>
									<span className="block font-semibold">New member</span>
									<span className="block text-sm text-muted-foreground">
										Adds them to the roster. Any roles they hold move onto their
										new member record.
									</span>
								</span>
							</button>
							<button
								type="button"
								data-slot="joined-already-member"
								disabled={busy}
								onClick={() => setStep("link")}
								className="flex items-start gap-3 rounded-lg border border-border bg-card px-3 py-3 text-left transition-colors hover:bg-accent disabled:opacity-60"
							>
								<Link2 className="mt-0.5 size-4 shrink-0" aria-hidden />
								<span>
									<span className="block font-semibold">
										Already on the roster
									</span>
									<span className="block text-sm text-muted-foreground">
										A member who signed in as a guest. Links this guest to their
										member record; nobody new is added.
									</span>
								</span>
							</button>
						</div>
					</>
				) : step === "confirm" ? (
					<>
						<DialogHeader>
							<DialogTitle>Confirm {guest.name}'s email</DialogTitle>
							<DialogDescription data-slot="unconfirmed-email-notice">
								Typed on the public guest book — not confirmed. Ask {guest.name}{" "}
								whether this is their address before using it to sign in.
							</DialogDescription>
						</DialogHeader>
						<p
							data-slot="unconfirmed-email-address"
							className="break-all rounded-lg bg-surface-raised p-3 text-sm font-semibold"
						>
							{bookEmail}
						</p>
						<fieldset className="flex flex-col gap-2">
							<legend className="sr-only">What to do with this address</legend>
							<label className="flex items-center gap-2 text-sm">
								<input
									type="radio"
									name="convert-email-choice"
									value="use"
									checked={emailChoice === "use"}
									disabled={busy}
									onChange={() => setEmailChoice("use")}
								/>
								Use this address
							</label>
							{emailChoice === "use" ? (
								<Input
									type="email"
									aria-label="Email address"
									value={emailInput}
									onChange={(e) => setEmailInput(e.target.value)}
									disabled={busy}
									autoComplete="off"
								/>
							) : null}
							<label className="flex items-center gap-2 text-sm">
								<input
									type="radio"
									name="convert-email-choice"
									value="off"
									checked={emailChoice === "off"}
									disabled={busy}
									onChange={() => setEmailChoice("off")}
								/>
								Leave it off for now
							</label>
						</fieldset>
						<DialogFooter>
							<Button
								type="button"
								variant="outline"
								onClick={() => setStep("choose")}
								disabled={busy}
							>
								Back
							</Button>
							<Button
								type="button"
								data-slot="convert-confirmed"
								onClick={() => void onConfirmedConvert()}
								disabled={busy || !emailChoiceReady}
							>
								{busy ? "Converting…" : "Convert"}
							</Button>
						</DialogFooter>
					</>
				) : (
					<>
						<DialogHeader>
							<DialogTitle>Link {guest.name} to a member</DialogTitle>
							<DialogDescription>
								Their guest history — including roles they've done — moves onto
								that member. No new roster row is created.
							</DialogDescription>
						</DialogHeader>

						{picked ? (
							<div className="space-y-3 text-sm">
								<p>
									Link <span className="font-semibold">{guest.name}</span> to{" "}
									<span className="font-semibold">{picked.name}</span>?
								</p>
								{picked.sharesMeeting ? (
									// Warn, do not refuse. Holding two roles at one meeting is
									// legal and ordinary at a small club; it is just surprising
									// enough that it should not happen silently.
									<p
										data-slot="link-same-meeting-warning"
										className="rounded-lg bg-surface-raised p-3 text-muted-foreground"
									>
										Heads up: {picked.name} already has a role at a meeting
										where {guest.name} does. After linking, one person holds
										both.
									</p>
								) : null}
								<DialogFooter>
									<Button
										type="button"
										variant="outline"
										onClick={() => setPicked(null)}
										disabled={busy}
									>
										Back
									</Button>
									<Button
										type="button"
										onClick={() => void onLink(picked)}
										disabled={busy}
									>
										{busy ? "Linking…" : "Link them"}
									</Button>
								</DialogFooter>
							</div>
						) : (
							<div className="space-y-3">
								<Input
									placeholder="Search the roster…"
									value={query}
									onChange={(e) => setQuery(e.target.value)}
									autoComplete="off"
								/>
								{candidates === null ? (
									<p className="text-muted-foreground text-sm">Loading…</p>
								) : filtered.length === 0 ? (
									<p className="text-muted-foreground text-sm">
										No members match “{query}”.
									</p>
								) : (
									<ul className="flex max-h-[40svh] flex-col gap-2 overflow-y-auto">
										{filtered.map((c) => (
											<li key={c.id}>
												<button
													type="button"
													onClick={() => setPicked(c)}
													className="flex w-full items-center justify-between gap-3 rounded-lg border border-border bg-card px-3 py-2.5 text-left transition-colors hover:bg-accent"
												>
													<span className="truncate font-semibold">
														{c.name}
													</span>
													{c.suggested ? (
														<span className="shrink-0 rounded-full bg-success px-2 py-0.5 text-success-foreground text-xs font-bold">
															Same name
														</span>
													) : null}
												</button>
											</li>
										))}
									</ul>
								)}
								<DialogFooter>
									<Button
										type="button"
										variant="outline"
										onClick={() => setStep("choose")}
									>
										Back
									</Button>
								</DialogFooter>
							</div>
						)}
					</>
				)}
			</DialogContent>
		</Dialog>
	);
}
