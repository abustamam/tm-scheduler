// src/routes/club.$clubId.meeting.$meetingId_.me_.topics.tsx
//
// The Table Topics Master's focused notes editor (#880): the topic categories
// or prompts the Table Topics slide shows, then back to the personal page so
// the checklist ticks.
//
// ## Why the file name carries TWO trailing underscores
//
// Same mechanism the sibling `…me_.theme.tsx` explains: the personal page
// (`…$meetingId_.me.tsx`) renders no `<Outlet />`, so `me_` opts out of nesting
// under it while keeping the URL `/club/:clubId/meeting/:meetingId/me/topics`.
//
// ## Which loader
//
// The `context.shell` fork is the meeting page's, verbatim, as in the sibling
// `…me_.word.tsx` — the anonymous Table Topics Master who tapped a chat link
// gets `getPublicMeetingByKey` and no PII.
//
// ## No new authorization in this file
//
// The write is `updateTableTopicsNotes`, gated server-side by
// `requireTableTopicsNotesEditor` → `resolveTableTopicsNotesAuthz`, which admits
// an admin session or the meeting's self-asserted TMOD or Table Topics Master,
// both resolved by `role_definitions.key` (#464). Anything decided here is an
// affordance only.
import { useQueryClient } from "@tanstack/react-query";
import { createFileRoute, notFound } from "@tanstack/react-router";
import { useCallback } from "react";
import { CancelledMeetingNotice } from "#/components/club/cancelled-meeting-notice";
import { useRequireIdentity } from "#/components/club/identity-gate";
import {
	PersonalMeetingLoading,
	PersonalMeetingShell,
} from "#/components/club/personal-meeting-body";
import { PersonalTableTopicsEditor } from "#/components/club/personal-meeting-editors";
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
	"/club/$clubId/meeting/$meetingId_/me_/topics",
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
	component: PersonalTopicsRoute,
	notFoundComponent: () => <DutyNotFound />,
	head: ({ loaderData, match, params }) => ({
		meta: meetingPageShare({
			clubName: match.context.clubName,
			meetingKey: params.meetingId,
			og: loaderData?.og,
			page: null,
			noun: "Table Topics page",
			path: `/club/${params.clubId}/meeting/${params.meetingId}/me/topics`,
			documentTitle: "Set your Table Topics",
		}),
	}),
});

function PersonalTopicsRoute() {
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

	// #1057: a cancelled meeting's Table Topics are not set from here.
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
		<PersonalTableTopicsEditor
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
