// src/routes/club.$clubId.meeting.$meetingId_.me_.word.tsx
//
// The Grammarian's focused Word-of-the-Day editor (#666): word, definition and
// example, then back to the personal page (#665) so the checklist ticks.
//
// ## This is NOT the Word of the Day poster
//
// `club.$clubId_.meeting.$meetingId.word.tsx` already exists and is the PRINTED
// poster. Nesting the editor under `/me/` is what keeps "the thing I have to do"
// separate from "the artifact we print", and reads correctly in a URL a member
// sees in a chat message. Do not merge the two.
//
// ## Why the file name carries TWO trailing underscores
//
// Same mechanism the sibling `…me_.theme.tsx` explains: the URL is
// `/club/:clubId/meeting/:meetingId/me/word`, but the personal page
// (`…$meetingId_.me.tsx`) renders no `<Outlet />`, so a file named `…me.word.tsx`
// would nest inside it and render nothing. `me_` opts out of that nesting while
// leaving the URL untouched.
//
// ## Which loader, and why the whole meeting payload
//
// `updateWordOfTheDay` touches only the three WOD columns, so unlike the theme
// editor this page needs no echo of the rest of the meeting's meta. It still
// needs the stored `wod_definition` and `wod_example` to prefill: that writer
// nulls what it is not given, so saving a word without carrying the definition
// back would clear the definition. Neither field travels on the personal page's
// own payload, which is why this route loads the meeting rather than reusing it.
//
// The `context.shell` fork is the meeting page's, verbatim, and is asserted by
// `public-meeting-contact.guard.test.ts` — the anonymous Grammarian who tapped a
// chat link gets `getPublicMeetingByKey` and no PII.
//
// ## No new authorization
//
// The write is the same public `updateWordOfTheDay` the Grammarian's dialog
// calls, gated by `requireWordOfTheDayEditor` → `resolveWordOfTheDayAuthz`,
// which admits the meeting's self-asserted Grammarian or TMOD with no session
// and resolves both slots by rename-proof `role_definitions.key` (#464).
import { useQueryClient } from "@tanstack/react-query";
import { createFileRoute, notFound } from "@tanstack/react-router";
import { useCallback } from "react";
import { CancelledMeetingNotice } from "#/components/club/cancelled-meeting-notice";
import { useRequireIdentity } from "#/components/club/identity-gate";
import {
	PersonalMeetingLoading,
	PersonalMeetingShell,
} from "#/components/club/personal-meeting-body";
import { PersonalWordEditor } from "#/components/club/personal-meeting-editors";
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
	"/club/$clubId/meeting/$meetingId_/me_/word",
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
	component: PersonalWordRoute,
	notFoundComponent: () => <DutyNotFound />,
	head: ({ loaderData, match, params }) => ({
		meta: meetingPageShare({
			clubName: match.context.clubName,
			meetingKey: params.meetingId,
			og: loaderData?.og,
			page: null,
			noun: "Word of the Day page",
			path: `/club/${params.clubId}/meeting/${params.meetingId}/me/word`,
			documentTitle: "Set the Word of the Day",
		}),
	}),
});

function PersonalWordRoute() {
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

	// #1057: a cancelled meeting's Word of the Day is not set from here.
	// Read-only, and it says so, ahead of the identity gate.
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
		<PersonalWordEditor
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

/** No identity resolvable → the existing picker, never an error. */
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
