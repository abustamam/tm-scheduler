// src/routes/club.$clubId.meeting.$meetingId_.me_.theme.tsx
//
// The Toastmaster's focused theme editor (#666): one field, one button, and a
// way back to the personal page (#665) so the checklist visibly ticks.
//
// ## Why the file name carries TWO trailing underscores
//
// The URL this serves is `/club/:clubId/meeting/:meetingId/me/theme`, exactly as
// the issue specifies. The file is not named `…$meetingId_.me.theme.tsx` because
// that would make it a CHILD of `club.$clubId.meeting.$meetingId_.me.tsx`, and
// that route renders no `<Outlet />` — the child would resolve, load, and render
// nothing at all. `$meetingId_` opts out of the meeting page for the same reason
// (its own header says so), and `me_` opts out of the personal page. Both
// underscores are load-bearing and neither changes the URL; the parent is the
// `/club/$clubId` shell, which is what supplies `IdentityGateProvider`.
//
// ## Which loader, and why the whole meeting payload
//
// This page renders one input, so loading the full agenda payload looks
// gratuitous — and since #772 it largely IS. It used to be load-bearing:
// `updateMeeting` was a full REPLACE, so a save that posted only a theme erased
// the location, the Word of the Day with its definition and example, the
// announcements and the notes, and this editor had to read all six in order to
// echo them back. `applyMeetingMetaPatch` leaves what it is not given alone, so
// the only row this page still needs is the theme itself plus what the checklist
// and the blocked-window card render.
//
// Narrowing the read is a separate change — `TODOS/theme-word-subroutes-666.md`
// has it as P3 and says why it was waiting on this one — and the fork below is
// shared with the word editor, which does still need the WOD columns.
//
// The `context.shell` fork is the meeting page's, verbatim, and is asserted by
// `public-meeting-contact.guard.test.ts`: an anonymous visitor holding a chat
// link gets `getPublicMeetingByKey` (hard `canManage=false`, never any PII),
// while a signed-in member of the club gets the session-aware reader so an
// officer is not told they lack a capability the server would grant them.
//
// ## No new authorization
//
// The write is the same public `updateMeeting` the dialog calls, gated by
// `requireMeetingAgendaEditor` → `resolveMeetingAgendaAuthz`, which already
// admits a self-asserted member id with no session and resolves the TMOD slot by
// rename-proof `role_definitions.key`. Nothing here grants anything; the form's
// visibility is an affordance, re-decided server-side on every request.
import { useQueryClient } from "@tanstack/react-query";
import { createFileRoute, notFound } from "@tanstack/react-router";
import { useCallback } from "react";
import { CancelledMeetingNotice } from "#/components/club/cancelled-meeting-notice";
import { useRequireIdentity } from "#/components/club/identity-gate";
import {
	PersonalMeetingLoading,
	PersonalMeetingShell,
} from "#/components/club/personal-meeting-body";
import { PersonalThemeEditor } from "#/components/club/personal-meeting-editors";
import { useDutyPageAsSeed } from "#/components/club/use-duty-page-as-seed";
import { MeetingNotFound } from "#/components/meeting-not-found";
import { Button } from "#/components/ui/button";
import { isMeetingCancelled } from "#/lib/meeting-cancellation-notice";
import { isMeetingNotFoundError } from "#/lib/meeting-errors";
import { useEffectiveMember } from "#/lib/member-identity";
import { meetingPageShare } from "#/lib/og-image-url";
import { getMeetingByKey, getPublicMeetingByKey } from "#/server/meetings";
import { getMeetingShareInfo } from "#/server/og-card";

export const Route = createFileRoute(
	"/club/$clubId/meeting/$meetingId_/me_/theme",
)({
	loader: async ({ params, context }) => {
		// The preview card's facts: a failure drops the date and `?v=`, never the page.
		const ogShare = getMeetingShareInfo({
			data: { clubId: context.clubUuid, key: params.meetingId },
		}).catch(() => null);
		// PII boundary (#37), same fork as the meeting page — KEEP IT VERBATIM.
		const load = context.shell ? getMeetingByKey : getPublicMeetingByKey;
		const data = await load({
			data: { clubId: context.clubUuid, key: params.meetingId },
		}).catch((err) => {
			if (isMeetingNotFoundError(err)) throw notFound();
			throw err;
		});
		// A meeting id belonging to a DIFFERENT club than the URL segment names.
		if (data.meeting.clubId !== context.clubUuid) throw notFound();
		return { ...data, og: { clubUuid: context.clubUuid, info: await ogShare } };
	},
	// Loose, as the personal page's: a malformed `?as=` falls through to the
	// identity picker and never throws. Validated server-side in the seed hook.
	validateSearch: (search: Record<string, unknown>) => ({
		as: typeof search.as === "string" && search.as ? search.as : undefined,
	}),
	component: PersonalThemeRoute,
	notFoundComponent: () => <DutyNotFound />,
	head: ({ loaderData, match, params }) => ({
		meta: meetingPageShare({
			clubName: match.context.clubName,
			meetingKey: params.meetingId,
			og: loaderData?.og,
			page: null,
			noun: "theme page",
			path: `/club/${params.clubId}/meeting/${params.meetingId}/me/theme`,
			documentTitle: "Set the meeting theme",
		}),
	}),
});

function PersonalThemeRoute() {
	const { clubId, meetingId } = Route.useParams();
	const { clubUuid, authCtx, effectiveMemberId } = Route.useRouteContext();
	const { meeting, slots, canManage, timezone } = Route.useLoaderData();
	const { as } = Route.useSearch();
	const queryClient = useQueryClient();

	// Shell-wrapped signed-in member → the session identity; anonymous visitor →
	// the localStorage-picked member (#317). Keyed on the RAW `clubId` param,
	// because that is the key the identity gate stores under.
	const session =
		effectiveMemberId && authCtx?.user
			? { id: effectiveMemberId, name: authCtx.user.name || authCtx.user.email }
			: null;
	const { member } = useEffectiveMember(clubId, session);
	const { promptIdentity } = useRequireIdentity();
	// A nudge link carries `?as=` (#1688): seed it before deciding nobody is
	// identified, so a valid link never flashes "We couldn't tell who you are".
	const { pending } = useDutyPageAsSeed({ clubId, clubUuid, meetingId, as });
	const myId = member?.id ?? null;

	// Refresh the personal page's checklist so its row shows the saved value
	// (#666, #1688). The editor then shows its own "Saved" panel; no navigation.
	const onSaved = useCallback(async () => {
		await queryClient.invalidateQueries({
			queryKey: ["personal-meeting", clubUuid, meetingId],
		});
	}, [queryClient, clubUuid, meetingId]);

	// #1057: a cancelled meeting's theme is not set from here. Read-only, and
	// it says so, ahead of the identity gate.
	if (isMeetingCancelled(meeting.status)) {
		return <CancelledMeetingNotice clubId={clubId} meetingId={meeting.id} />;
	}

	if (pending) {
		return (
			<PersonalMeetingShell clubId={clubId} meetingId={meetingId}>
				<PersonalMeetingLoading meetingKey={meetingId} />
			</PersonalMeetingShell>
		);
	}

	if (!myId) {
		return <NeedsIdentity onPick={promptIdentity} />;
	}

	return (
		<PersonalThemeEditor
			clubId={clubId}
			meetingId={meetingId}
			meeting={meeting}
			slots={slots}
			timezone={timezone}
			canManage={canManage}
			memberId={myId}
			isSignedIn={session !== null}
			onSaved={onSaved}
		/>
	);
}

/** No identity resolvable → the existing picker, never an error. Mirrors the
 *  personal page's own branch so a forwarded link behaves the same either side
 *  of the tap. */
function NeedsIdentity({ onPick }: { onPick: () => void }) {
	return (
		<div className="mx-auto w-full max-w-reading space-y-4 p-4 pb-10">
			<p className="text-muted-foreground text-sm">
				We couldn't tell who you are from this link.
			</p>
			<Button className="w-full" onClick={onPick}>
				Pick your name
			</Button>
		</div>
	);
}

function DutyNotFound() {
	const { clubId } = Route.useParams();
	return <MeetingNotFound clubId={clubId} />;
}
