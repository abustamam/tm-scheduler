// src/routes/club.$clubId.meeting.$meetingId_.me.tsx
//
// The personal meeting page (#665): a one-tap surface where a member says
// whether they are coming, sees the roles they hold, and gets the checklist of
// what each role still owes (#660).
//
// ## What links here: the nudge drafts (#667)
//
// One producer, and only one. `buildNudge`'s ROLE arms (`confirm` / `recruit`)
// link here instead of the public agenda, built by `personalNudgeUrl`
// (`#/lib/nudge`) from `personalMeetingHref` plus `?as=<memberId>` — so the
// member an officer is chasing lands on the page that lists what their role
// still owes. `club.$clubId.meeting.$meetingId.tsx` supplies the three pieces
// (`nudgePersonalBase`); the agenda's slot cards, its recruit picker and the
// attendance rail each append the `?as=` of the row they are drafting to.
//
// What does NOT link here, deliberately: the role-less `attendance` and
// `arriving` drafts, which ask about the MEETING and keep `nudgeShareUrl`; a
// slot held by a GUEST, who has no `members` row and so no `?as=` identity to
// seed. (The automated role-reminder email, once also left out of this, no
// longer exists: #902 removed it under ADR-0028.)
//
// This header said "nothing links here yet" until #667, and three drafts before
// that claimed the opposite while it was still true. Either way the rule is the
// same: do not assert a call site without grepping for it first — the next
// reader greps, finds nothing, and concludes the grep is broken.
//
// ## `$meetingId_` and why the segment is a KEY
//
// The trailing underscore keeps this OUT from under
// `club.$clubId.meeting.$meetingId.tsx`, exactly as the agenda editor beside it
// does: that page renders no `<Outlet />`, so nesting the plain way would make
// this content unreachable. The URL is unchanged; the parent becomes the club
// shell, which is what supplies `IdentityGateProvider`.
//
// Its entry point is a chat link built from `meetingUrlKey` (a club-local
// `YYYY-MM-DD`), so the segment is passed to the seam as an unresolved KEY and
// `resolvePublicMeetingKey` accepts date, date-HHmm or uuid. Every WRITE uses
// `view.meeting.id`, the RESOLVED uuid, because the write fns validate
// `z.string().uuid()` — passing the segment would reject a date-keyed link at
// the write instead of the read, after the page rendered fine.
//
// ## A key that names no meeting is the meeting-not-found page (#877)
//
// The seam collapses an unknown meeting and a rejected `?as=` into one `null`,
// deliberately, so on its own it cannot say which one happened — and a visitor
// with no identity yet never reaches it at all: they got the name picker for a
// meeting that does not exist, picked a name, and only THEN learned the link was
// dead. So the loader checks the meeting first, through the same public,
// archive-gated reader the duty pages beside this one use, and a miss renders
// the same page they do. It returns no MEETING data: the page's data still
// comes from the query below, and the loader's payload is dehydrated into the
// document, so shipping the agenda here would be a second copy nobody reads.
//
// ## The role guide rides the loader (#933)
//
// What it does return is the club's roles guide — `getPublicClubRoles`, the
// same rows `/club/$clubId/roles-guide` renders to anyone — so each role the
// member holds can show its Before/During text under its duties. It is the
// club's public reference prose, per CLUB rather than per member, so it needs
// no identity and does not wait for one: it is read in parallel with the
// existence check and matched to the held roles by key (name for a key-less
// custom role) in the body. It reads the same for every viewer — signed out,
// another club's member, anyone holding the link — and is empty for an
// archived club, whose page is the not-found one anyway. A role the club has
// since disabled is not in that list, so it shows its duties and no guide.
//
// ## No new authorization
//
// `?as=` seeds the same localStorage identity the anonymous roster pick already
// sets, and only when the browser has no conflicting identity of its own. Every
// write is an existing public server fn taking a raw member id with no session.
// ## Where the markup lives
//
// The shell, the four non-happy states and the body itself are all in
// `components/club/personal-meeting-body.tsx`, not here. This module cannot be
// mounted in vitest — it pulls `#/server/personal-meeting` → `#/db` →
// "DATABASE_URL is not set" — so branching presentation left in this file is
// untestable by construction; #665 moved the body across for that reason and
// #676 moved the states that surround it for the same one. What stays here is
// the WIRING, which `personal-meeting-wiring.guard.test.ts` reads as source.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, notFound } from "@tanstack/react-router";
import { useCallback, useEffect } from "react";
import { useRequireIdentity } from "#/components/club/identity-gate";
import {
	PersonalMeetingBody,
	PersonalMeetingLoading,
	PersonalMeetingNotice,
	PersonalMeetingShell,
} from "#/components/club/personal-meeting-body";
import { MeetingNotFound } from "#/components/meeting-not-found";
import { Button } from "#/components/ui/button";
import { isMeetingNotFoundError } from "#/lib/meeting-errors";
import { resolveAsSeed, useCurrentMember } from "#/lib/member-identity";
import { meetingPageShare } from "#/lib/og-image-url";
import { getPublicMeetingByKey } from "#/server/meetings";
import { getMeetingShareInfo } from "#/server/og-card";
import { getPublicPersonalMeetingView } from "#/server/personal-meeting";
import { getPublicClubRoles } from "#/server/role-definitions";

export const Route = createFileRoute("/club/$clubId/meeting/$meetingId_/me")({
	// Loose: a malformed `?as=` must fall through to the identity picker, never
	// throw. The id is validated SERVER-side against this club's roster before
	// anything is stored — see `loadPublicPersonalMeetingView`.
	validateSearch: (search: Record<string, unknown>) => ({
		as: typeof search.as === "string" && search.as ? search.as : undefined,
	}),
	loader: async ({ params, context }) => {
		// The preview card's facts: a failure drops the date and `?v=`, never the page.
		const ogShare = getMeetingShareInfo({
			data: { clubId: context.clubUuid, key: params.meetingId },
		}).catch(() => null);
		// The PUBLIC reader, never the session fork: nothing it returns is kept,
		// so there is no management view to regain and no reason to fetch PII.
		// No `meeting.clubId` comparison afterwards, unlike the duty pages: the
		// resolver is already scoped to `clubUuid`, so a uuid from another club
		// comes back "Meeting not found." and is caught here.
		const [, roleGuides] = await Promise.all([
			getPublicMeetingByKey({
				data: { clubId: context.clubUuid, key: params.meetingId },
			}).catch((err) => {
				if (isMeetingNotFoundError(err)) throw notFound();
				throw err;
			}),
			// Supplementary: a failed guide read must not take down the page
			// whose job is the member's answer, so it degrades to "no guide" —
			// each role then shows its duties and nothing under them.
			getPublicClubRoles({ data: context.clubUuid }).catch(() => []),
		]);
		return {
			roleGuides,
			og: { clubUuid: context.clubUuid, info: await ogShare },
		};
	},
	// An existence check, so once per meeting is enough. Without this the
	// `?as=` strip below — a REPLACE navigation to the same match — would pay
	// for a second full meeting read to learn nothing new.
	shouldReload: false,
	component: PersonalMeetingRoute,
	notFoundComponent: PersonalMeetingNotFound,
	head: ({ loaderData, match, params }) => ({
		meta: meetingPageShare({
			clubName: match.context.clubName,
			meetingKey: params.meetingId,
			og: loaderData?.og,
			page: null,
			noun: "meeting page",
			path: `/club/${params.clubId}/meeting/${params.meetingId}/me`,
			documentTitle: "Your meeting",
		}),
	}),
});

function PersonalMeetingNotFound() {
	const { clubId } = Route.useParams();
	return <MeetingNotFound clubId={clubId} />;
}

function PersonalMeetingRoute() {
	const { clubId, meetingId } = Route.useParams();
	// The shell's `beforeLoad` already resolved the slug-or-uuid segment, so the
	// club UUID is context, not a second round trip.
	const { clubUuid } = Route.useRouteContext();
	const { as } = Route.useSearch();
	const { roleGuides } = Route.useLoaderData();
	const navigate = Route.useNavigate();
	const queryClient = useQueryClient();

	// `clubId` (the raw route param), not the club uuid: the gate keys the stored
	// identity by the same param (`clubSlug={clubId}` in the shell), so seeding
	// under any other key would write an identity nothing reads.
	const { member: picked, setMember } = useCurrentMember(clubId);
	const { sessionMember, promptIdentity } = useRequireIdentity();

	// Who this page is ABOUT. A session wins outright; otherwise the ?as= link's
	// candidate, which is unvalidated until the query below answers; otherwise
	// whoever is already picked in this browser. Order matters: putting `as`
	// first would let a link make a signed-in officer write another member's row
	// from their own browser.
	const targetMemberId = sessionMember?.id ?? as ?? picked?.id ?? null;

	const view = useQuery({
		// `clubUuid` is in the key because `meetingId` is a CLUB-LOCAL date key:
		// two clubs meeting the same day share the string, and without the club
		// they would share a cache entry.
		queryKey: ["personal-meeting", clubUuid, meetingId, targetMemberId],
		queryFn: () =>
			getPublicPersonalMeetingView({
				data: {
					clubId: clubUuid,
					meetingKey: meetingId,
					memberId: targetMemberId as string,
				},
			}),
		enabled: Boolean(targetMemberId),
	});

	// Seed + strip. The query above is keyed on the ?as= id when there is no
	// session, so `view.data.member` IS the server-validated candidate.
	//
	// Stripping is a REPLACE navigation so the bare link is what lands in history
	// — a back-tap must not re-apply someone else's identity, and a re-share of
	// the current URL must not carry it either.
	useEffect(() => {
		// `isSuccess`, not `!isPending`. A REJECTED id and a FAILED request are
		// different answers: the seam returns `null` to reject, and only a
		// successful response carries that null. Treating an error the same way
		// would strip a VALID `?as=` on one flaky request and silently drop the
		// identity the link exists to deliver.
		if (!as || !view.isSuccess) return;
		const decision = resolveAsSeed({
			asParam: as,
			sessionMember,
			candidate: view.data?.member ?? null,
			// The browser's OWN identity. Seeding over a DIFFERENT one would
			// re-point this device club-wide, not just for this page.
			existingPick: picked,
		});
		if (decision.seed) setMember(decision.seed);
		if (decision.stripParam) {
			void navigate({ to: ".", search: { as: undefined }, replace: true });
		}
	}, [
		as,
		view.isSuccess,
		view.data,
		sessionMember,
		picked,
		setMember,
		navigate,
	]);

	const refresh = useCallback(async () => {
		await queryClient.invalidateQueries({
			queryKey: ["personal-meeting", clubUuid, meetingId],
		});
	}, [queryClient, clubUuid, meetingId]);

	// No identity resolvable at all → the existing picker, never an error.
	//
	// All four non-happy branches go through `PersonalMeetingNotice`, whose
	// `title` is a REQUIRED heading prop: each of them used to be a bare grey
	// `<p>`, so unless the happy path rendered the page carried no heading at
	// all and a failed load never said which meeting it had failed on. The
	// component takes the raw `$meetingId` segment because that is the only
	// meeting context these branches have — the club name and the real date sit
	// behind the query that has not answered.
	if (!targetMemberId) {
		return (
			<PersonalMeetingShell clubId={clubId} meetingId={meetingId}>
				<PersonalMeetingNotice title="Who's answering?" meetingKey={meetingId}>
					We couldn't tell who you are from this link. Pick your name and we'll
					show you your roles and let you answer.
				</PersonalMeetingNotice>
				<Button className="min-h-11 w-full" onClick={promptIdentity}>
					Pick your name
				</Button>
			</PersonalMeetingShell>
		);
	}

	if (view.isPending) {
		return (
			<PersonalMeetingShell clubId={clubId} meetingId={meetingId}>
				<PersonalMeetingLoading meetingKey={meetingId} />
			</PersonalMeetingShell>
		);
	}

	// BEFORE the not-found branch. A failed request is not a stale link, and
	// telling someone their link is out of date when the network blipped sends
	// them to an identity picker that cannot help.
	if (view.isError) {
		return (
			<PersonalMeetingShell clubId={clubId} meetingId={meetingId}>
				<PersonalMeetingNotice
					title="We couldn't load this"
					meetingKey={meetingId}
				>
					Something went wrong on the way to us, so nothing has been saved
					either way. Try again in a moment.
				</PersonalMeetingNotice>
				<Button
					className="min-h-11 w-full"
					variant="outline"
					onClick={() => void view.refetch()}
				>
					Try again
				</Button>
			</PersonalMeetingShell>
		);
	}

	// Null covers every not-found at once — unknown meeting, archived club,
	// rejected member id, a meeting belonging to another club — because the seam
	// collapses them deliberately.
	if (!view.data) {
		return (
			<PersonalMeetingShell clubId={clubId} meetingId={meetingId}>
				<PersonalMeetingNotice
					title="We couldn't find that meeting"
					meetingKey={meetingId}
				>
					This link may be out of date, or it may be for a different club. Pick
					your name and we'll try again.
				</PersonalMeetingNotice>
				<Button className="min-h-11 w-full" onClick={promptIdentity}>
					Pick your name
				</Button>
			</PersonalMeetingShell>
		);
	}

	return (
		<PersonalMeetingShell clubId={clubId} meetingId={meetingId}>
			<PersonalMeetingBody
				view={view.data}
				clubId={clubId}
				meetingId={meetingId}
				onChanged={refresh}
				onNotYou={promptIdentity}
				canRepick={!sessionMember}
				roleGuides={roleGuides}
			/>
		</PersonalMeetingShell>
	);
}
