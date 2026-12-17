import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link, useRouter } from "@tanstack/react-router";
import { CalendarDays, Loader2, MailCheck, Mic, Sparkles } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { ClubHomeHeader } from "#/components/club/club-home-header";
import { CoverSheet, type CoverSlot } from "#/components/club/cover-sheet";
import { GuestOnboarding } from "#/components/club/guest-onboarding";
import { useRequireIdentity } from "#/components/club/identity-gate";
import { SignInSheetHost } from "#/components/club/one-tap-sign-in";
import { SeasonGrid } from "#/components/club/season-grid";
import { ClubHomeSkeleton } from "#/components/club/season-grid-skeleton";
import { pickedIdentity } from "#/components/club/sign-in-identity";
import { ViewingAs } from "#/components/club/viewing-as";
import { EvaluationResourceLinks } from "#/components/pathways/evaluation-resource-link";
import { CLUB_HOME_WRAPPER_CLASS } from "#/components/route-layout";
import { SignInCodeField } from "#/components/sign-in-code-field";
import { Badge } from "#/components/ui/badge";
import { Button } from "#/components/ui/button";
import { Input } from "#/components/ui/input";
import { Label } from "#/components/ui/label";
import { WhatsNewBanner } from "#/components/whats-new-banner";
import { showWriteError } from "#/components/write-error-toast";
import { authClient } from "#/lib/auth-client";
import {
	coverSlotFromCommitment,
	opensCoverSheet,
} from "#/lib/cover-sheet-logic";
import { formatMeetingDate, formatMeetingTimeRange } from "#/lib/format";
import { type StoredMember, useEffectiveMember } from "#/lib/member-identity";
import { clubOgImage, OG_IMAGE_SIZE_META } from "#/lib/og-image-url";
import { DUTY_TOAST_MS, roleFreedDutyText } from "#/lib/role-duty-copy";
import type { Orientation } from "#/lib/season-grid-view";
import { shareMeta } from "#/lib/share-meta";
import { getPublicClubProfileFn } from "#/server/clubs";
import { listMemberCommitments } from "#/server/meetings";
import { getClubOgVersion } from "#/server/og-card";
import {
	getPublicSeasonGrid,
	type SeasonGridCount,
} from "#/server/season-grid";
import { requestSignIn } from "#/server/sign-in-request";
import { releaseSlot } from "#/server/slots";

type Search = { view: Orientation; count: SeasonGridCount };

export const Route = createFileRoute("/club/$clubId/")({
	// Default to the Roles × Meetings sign-up sheet — the interactive orientation.
	validateSearch: (search: Record<string, unknown>): Search => ({
		view: search.view === "members" ? "members" : "roles",
		count:
			search.count === 4 || search.count === "4"
				? 4
				: search.count === "all"
					? "all"
					: 8,
	}),
	loaderDeps: ({ search }) => ({ count: search.count }),
	loader: async ({ context, deps }) => {
		// Parallel — the profile is decorative and must not delay the sign-up
		// sheet, which is the primary surface. It must not be able to BREAK it
		// either: `Promise.all` rejects on the first rejection, so without the
		// catch a profile query failure would 500 the whole public club page.
		// `AboutClub` already renders nothing for a null profile, so degrading
		// to "no About block" is free.
		const [grid, profile, ogVersion] = await Promise.all([
			getPublicSeasonGrid({
				data: { clubId: context.clubUuid, count: deps.count },
			}),
			getPublicClubProfileFn({ data: context.clubUuid }).catch(() => null),
			// Only the preview's cache-buster: a failure drops `?v=`, never the page.
			getClubOgVersion({ data: { clubId: context.clubUuid } }).catch(
				() => null,
			),
		]);
		return { grid, profile, ogVersion };
	},
	pendingMs: 150,
	pendingComponent: ClubHomeSkeleton,
	component: ClubHome,
	head: ({ match, params, loaderData }) => ({
		meta: shareMeta({
			image: clubOgImage(match.context.clubUuid, loaderData?.ogVersion),
			extra: OG_IMAGE_SIZE_META,
			title: `${match.context.clubName} — sign up for meeting roles`,
			description: `Pick your name and claim a role at an upcoming ${match.context.clubName} meeting.`,
			path: `/club/${params.clubId}`,
		}),
	}),
});

function ClubHome() {
	const { clubId } = Route.useParams();
	const { clubUuid, clubName, shell, effectiveMemberId, authCtx } =
		Route.useRouteContext();
	const { grid, profile } = Route.useLoaderData();
	const { view, count } = Route.useSearch();
	// Shell-wrapped signed-in member → session identity; anonymous → localStorage
	// pick (#317). `source` hides the anon-only "not you?" + claim affordances.
	const session =
		effectiveMemberId && authCtx?.user
			? { id: effectiveMemberId, name: authCtx.user.name || authCtx.user.email }
			: null;
	const { member, source } = useEffectiveMember(clubId, session);
	const { requireIdentity, promptIdentity } = useRequireIdentity();
	// A refused write opens the one-tap sheet for a picked member (#1863).
	const signInIdentity = pickedIdentity(clubUuid, member?.id);
	const router = useRouter();
	const navigate = Route.useNavigate();
	const [busySlotId, setBusySlotId] = useState<string | null>(null);
	// A late own release waits here for the cover sheet (#1439).
	const [coverSlots, setCoverSlots] = useState<CoverSlot[]>([]);

	const commitments = useQuery({
		queryKey: ["commitments", member?.id],
		queryFn: () => {
			if (!member) return Promise.resolve([]);
			return listMemberCommitments({ data: member.id });
		},
		enabled: !!member,
	});

	async function refetchAll() {
		await router.invalidate();
		await commitments.refetch();
	}

	async function doRelease(slotId: string) {
		if (!member) return;
		// Only your own commitments render a Release, so every row is an own role.
		const c = commitments.data?.find((x) => x.slotId === slotId);
		if (c && opensCoverSheet({ isOwnRole: true, scheduledAt: c.scheduledAt })) {
			setCoverSlots([
				coverSlotFromCommitment(c, { clubSlug: clubId, urlKey: c.urlKey }),
			]);
			return;
		}
		setBusySlotId(slotId);
		try {
			// No actor on the wire (#763): the server reads the session.
			await releaseSlot({ data: { slotId } });
			// Only your own commitments render a Release, so the holder is the viewer.
			toast.success(roleFreedDutyText(1), { duration: DUTY_TOAST_MS });
			await refetchAll();
		} catch (err) {
			showWriteError(err, "Something went wrong.", signInIdentity);
		} finally {
			setBusySlotId(null);
		}
	}

	return (
		<div className={CLUB_HOME_WRAPPER_CLASS}>
			{/* Always mounted: a member can be picked during a claim click, before
			    this page holds an identity. Renders nothing until opened. */}
			<SignInSheetHost />
			{/* Header — the club name is the H1 (#542, F-005). */}
			<ClubHomeHeader clubName={clubName} memberName={member?.name ?? null} />
			{source === "anon" ? (
				<ViewingAs member={member} promptIdentity={promptIdentity} />
			) : null}
			{/* #947: one "What's new" line for a member who picked their name and
			    has no account. Signed-in members get the header panel instead. */}
			<WhatsNewBanner
				clubId={clubUuid}
				show={source === "anon" && member !== null}
			/>

			{/* Guest onboarding — the club's basics, the "New to Toastmasters?"
			    strip and the visit funnel (#318 / #319). Hidden from anyone who
			    already belongs here: `shell` covers a signed-in member, `member`
			    the anonymous roster pick — the dominant path in this no-auth
			    product, and the one a `shell`-only gate misses. A member who just
			    picked their own name came for the sign-up sheet, not for their
			    own club's meeting time explained back to them. */}
			<GuestOnboarding
				hasIdentity={shell || member !== null}
				clubId={clubId}
				clubName={clubName}
				profile={profile}
			/>

			{/* "This is me" — graduate a public picker into a real account (#266). */}
			{member && source === "anon" ? (
				<ClaimAccountCard member={member} />
			) : null}

			{/* Sign-up sheet — the primary surface. Claim an OPEN role or release
			    your own right in the grid; everyone else is greyed out. */}
			<section className="space-y-3">
				<div>
					<h2 className="text-base font-semibold">Sign-up sheet</h2>
					<p className="text-sm text-muted-foreground">
						Tap an{" "}
						<span className="font-semibold text-warning-foreground">open</span>{" "}
						role to claim it, or your own to release it.
					</p>
				</div>
				<SeasonGrid
					data={grid}
					orientation={view}
					count={count}
					currentMemberId={member?.id ?? null}
					// WHERE that id came from (#762). This shell serves both a
					// signed-in member and an anonymous name-pick, and three of the
					// grid's writes need a session — `useEffectiveMember` has already
					// answered the question, so the grid reads its answer rather than
					// forming a second one.
					currentMemberSource={source}
					clubId={clubUuid}
					publicShell
					requireIdentity={requireIdentity}
					onOrientationChange={(v) =>
						navigate({ search: (prev) => ({ ...prev, view: v }) })
					}
					onCountChange={(c) =>
						navigate({ search: (prev) => ({ ...prev, count: c }) })
					}
					onChanged={refetchAll}
				/>
			</section>

			{/* Your upcoming roles — a compact summary of your commitments. */}
			<section className="space-y-3">
				<h2 className="text-base font-semibold">Your upcoming roles</h2>
				{!member ? (
					<p className="rounded-xl border bg-card p-4 text-sm text-muted-foreground">
						Claim a role in the sheet above to see it here.
					</p>
				) : commitments.isPending ? (
					<div className="rounded-xl border bg-card p-4 text-sm text-muted-foreground">
						<span className="flex items-center gap-2">
							<Loader2 className="size-4 animate-spin" aria-hidden />
							Loading your roles…
						</span>
					</div>
				) : commitments.data && commitments.data.length > 0 ? (
					<ul className="grid gap-3 md:grid-cols-2">
						{commitments.data.map((c) => (
							<li
								key={c.slotId}
								className="rounded-xl border bg-card p-4 shadow-sm"
							>
								<div className="flex items-start justify-between gap-3">
									<div className="min-w-0 flex-1">
										<div className="flex items-center gap-2">
											<p className="font-semibold">{c.roleName}</p>
											{c.isSpeakerRole ? (
												<Mic className="size-4 text-primary" aria-hidden />
											) : null}
										</div>
										{c.isSpeakerRole && c.speechTitle ? (
											<p className="text-sm text-muted-foreground">
												&ldquo;{c.speechTitle}&rdquo;
											</p>
										) : null}
										{/* Third commitment card, same gate as /me and /dashboard.
										    This is the ANONYMOUS roster-pick path, which CLAUDE.md
										    calls the dominant one in this no-auth product — the
										    members most likely to want the form mid-meeting reach it
										    here, not through a session. */}
										{c.isSpeakerRole ||
										c.evaluatesSlotId !== null ||
										c.roleCategory === "evaluator" ? (
											<EvaluationResourceLinks
												projectName={c.evaluatedProjectName ?? c.ownProjectName}
												fallback={!(c.evaluatedProjectName ?? c.ownProjectName)}
											/>
										) : null}
										<Link
											to="/club/$clubId/meeting/$meetingId"
											params={{ clubId, meetingId: c.urlKey }}
											className="mt-1 flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"
										>
											<CalendarDays className="size-4" aria-hidden />
											{formatMeetingDate(c.scheduledAt, c.timezone)} &middot;{" "}
											{formatMeetingTimeRange(
												c.scheduledAt,
												c.lengthMinutes,
												c.timezone,
											)}
											{c.theme ? (
												<span className="truncate"> &middot; {c.theme}</span>
											) : null}
										</Link>
									</div>
									<div className="flex shrink-0 flex-col items-end gap-2">
										<Badge
											variant={
												c.status === "confirmed" ? "default" : "secondary"
											}
										>
											{c.status}
										</Badge>
										{/* #1003 / ADR-0026: `releaseSlot` needs a session since
										    #763, so a name-pick (`source === "anon"`) sees the
										    role and its status but is not offered a Release the
										    server would refuse. Same rule as the season grid. */}
										{source === "session" ? (
											<Button
												size="sm"
												variant="outline"
												onClick={() => doRelease(c.slotId)}
												disabled={busySlotId === c.slotId}
											>
												{busySlotId === c.slotId ? (
													<Loader2 className="size-4 animate-spin" />
												) : (
													"Release"
												)}
											</Button>
										) : null}
									</div>
								</div>
							</li>
						))}
					</ul>
				) : (
					<p className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">
						No roles yet — tap an open role in the sheet above to claim one.
					</p>
				)}
			</section>
			<CoverSheet
				slots={coverSlots}
				signInIdentity={signInIdentity}
				onClose={() => setCoverSlots([])}
				onChanged={refetchAll}
			/>
		</div>
	);
}

/**
 * Persistent "Save this to your account" prompt on the public sign-up surface
 * (#266, Part B). Sends the sign-in email (a code and a link; `requestSignIn` rate-limits it)
 * with a callback that binds the picked Person to the new account after
 * verification (`/claim?person=<memberId>`). Hidden for already-signed-in
 * visitors. Linking stays safe server-side (`claimPersonForUser`): the picked
 * name is only attached when the verified email matches, so this can't hijack a
 * name that belongs to someone else.
 */
export function ClaimAccountCard({ member }: { member: StoredMember }) {
	const { data: session, isPending } = authClient.useSession();
	// Where the link, and the code, land: finishing the claim for this person.
	const claimTarget = `/claim?person=${member.id}`;
	const [email, setEmail] = useState("");
	const [status, setStatus] = useState<"idle" | "sending" | "sent" | "error">(
		"idle",
	);
	const [error, setError] = useState<string | null>(null);
	const [resending, setResending] = useState(false);
	const [resendNote, setResendNote] = useState<string | null>(null);
	const [resendError, setResendError] = useState<string | null>(null);

	// Only offer this to visitors who aren't already signed in.
	if (isPending || session) return null;

	/** The one place the email is requested; the form and the resend share it. */
	async function requestEmail(): Promise<string | null> {
		let result: Awaited<ReturnType<typeof requestSignIn>>;
		try {
			result = await requestSignIn({
				data: {
					email: email.trim(),
					callbackURL: claimTarget,
					surface: "claim",
				},
			});
		} catch {
			result = {
				ok: false,
				message: "Something went wrong. Please try again.",
			};
		}
		return result.ok ? null : result.message;
	}

	async function onSubmit(e: React.FormEvent) {
		e.preventDefault();
		if (!email.trim() || status === "sending") return;
		setStatus("sending");
		setError(null);
		const message = await requestEmail();
		if (message) {
			setStatus("error");
			setError(message);
			return;
		}
		setStatus("sent");
	}

	async function onResend() {
		if (resending) return;
		setResending(true);
		setResendNote(null);
		setResendError(null);
		const message = await requestEmail();
		setResending(false);
		if (message) {
			setResendError(message);
			return;
		}
		setResendNote("Sent again.");
	}

	if (status === "sent") {
		return (
			<div className="flex items-start gap-3 rounded-xl border border-success/40 bg-success/5 p-4">
				<MailCheck
					className="mt-0.5 size-5 shrink-0 text-success"
					aria-hidden
				/>
				<div className="min-w-0 flex-1 space-y-3 text-sm">
					<p className="font-semibold text-foreground">Check your email</p>
					<p className="text-muted-foreground">
						We sent a sign-in code and link to{" "}
						<span className="font-semibold text-foreground">{email}</span>. Use
						either one to save{" "}
						<span className="font-semibold text-foreground">{member.name}</span>{" "}
						to your account.
					</p>
					<SignInCodeField email={email.trim()} target={() => claimTarget} />
					{resendError ? (
						<p className="text-sm text-destructive" role="alert">
							{resendError}
						</p>
					) : null}
					{resendNote ? (
						<output className="block text-muted-foreground">
							{resendNote}
						</output>
					) : null}
					<Button
						type="button"
						variant="outline"
						className="min-h-11 w-full sm:w-auto"
						disabled={resending}
						onClick={onResend}
					>
						{resending ? "Sending…" : "Send it again"}
					</Button>
				</div>
			</div>
		);
	}

	return (
		<div className="rounded-xl border bg-card p-4 shadow-sm">
			<div className="flex items-start gap-3">
				<Sparkles className="mt-0.5 size-5 shrink-0 text-primary" aria-hidden />
				<div className="min-w-0 flex-1 space-y-3">
					<div>
						<p className="text-sm font-semibold text-foreground">
							Save this to your account
						</p>
						<p className="text-sm text-muted-foreground">
							Create a free account so your roles and speech history follow you.
							We'll email you a sign-in code and link — no password needed.
						</p>
					</div>
					<form onSubmit={onSubmit} className="space-y-2">
						<Label htmlFor="claim-email" className="sr-only">
							Your email
						</Label>
						<div className="flex flex-col gap-2 sm:flex-row">
							<Input
								id="claim-email"
								type="email"
								inputMode="email"
								autoComplete="email"
								required
								placeholder="you@example.com"
								value={email}
								onChange={(e) => setEmail(e.target.value)}
								className="flex-1"
							/>
							<Button type="submit" disabled={status === "sending"}>
								{status === "sending" ? (
									<Loader2 className="size-4 animate-spin" aria-hidden />
								) : (
									"Email me a code"
								)}
							</Button>
						</div>
						{error ? (
							<p className="text-sm text-destructive" role="alert">
								{error}
							</p>
						) : null}
					</form>
				</div>
			</div>
		</div>
	);
}
