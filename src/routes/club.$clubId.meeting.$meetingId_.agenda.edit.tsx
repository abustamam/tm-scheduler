// src/routes/club.$clubId.meeting.$meetingId_.agenda.edit.tsx
//
// The per-meeting agenda editor (#agenda-templates Phase 2, Task 9).
//
// `$meetingId_` (trailing underscore) deliberately keeps this OUT from under
// `club.$clubId.meeting.$meetingId.tsx` — that giant meeting page renders no
// `<Outlet />`, so nesting under it the plain way (`club.$clubId.meeting.
// $meetingId.agenda.tsx`, confirmed by generating the route tree with that
// name) would make this page's content unreachable: the router would match
// both routes and render the parent's full leaf UI with nowhere for this
// component to appear. The underscore keeps the URL identical
// (`/club/$clubId/meeting/$meetingId/agenda/edit`) while parenting this route
// directly on the club shell (`club.$clubId.tsx`) instead — the same shape
// `club.$clubId.roles-guide.tsx` uses for an in-chrome standalone page.
//
// `$meetingId` is a URL KEY like every other meeting sub-route: a club-local
// date, a date-HHmm, or a uuid (#877). The "Edit agenda" button happens to wire
// `meetingId: meeting.id`, but a person can type, bookmark or share the date
// form, and that used to reach `getAgendaDraft` — which takes a bare uuid — and
// fail its validator with a 500. So the loader resolves the key FIRST, through
// the same resolver the meeting page uses, and every server call below takes the
// RESOLVED uuid off the loader (`draft.meetingId`), never the URL segment. A key
// that names no meeting is `notFound()`, rendered as the meeting-not-found page.
import {
	createFileRoute,
	notFound,
	redirect,
	useRouter,
} from "@tanstack/react-router";
import { AgendaEditor } from "#/components/agenda/agenda-editor";
import { BackLink } from "#/components/back-link";
import { MeetingNotFound } from "#/components/meeting-not-found";
import { isMeetingNotFoundError } from "#/lib/meeting-errors";
import { meetingPageShare } from "#/lib/og-image-url";
import {
	addAgendaRoleFn,
	addAgendaRowFn,
	getAgendaDraft,
	moveAgendaRowFn,
	planRoleRemovalFn,
	removeAgendaRoleFn,
	removeAgendaRowFn,
	updateAgendaRowFn,
} from "#/server/meeting-agenda-edit";
import { resolveMeetingKeyForUser } from "#/server/meeting-key";
import { getMeetingShareInfo } from "#/server/og-card";

export const Route = createFileRoute(
	"/club/$clubId/meeting/$meetingId_/agenda/edit",
)({
	// Sign-in gate (#769). The `/club/$clubId` shell above this route is
	// deliberately PUBLIC — a guest reaches the sign-up sheet through it — so
	// nothing between `/` and here checks for a session. This route is not
	// public: its loader's first act is `getAgendaDraft`, whose handler opens
	// with `requireMeetingTemplateEditor`, and a plain `throw new Error` out of
	// a loader is an error boundary, not a redirect. So an officer whose
	// session expired, or anyone following a shared link, got HTTP 500 and
	// "Something went wrong!" where every `_authed` page sends them to sign in.
	//
	// The check has to be "is there a SESSION", not "is this an editor", which
	// is why it reads the parent's `hasSession` rather than its `shell`. `shell`
	// is false for a signed-in NON-member exactly as it is for a guest, so a
	// gate written against it would bounce someone who is already signed in to
	// /signin, which returns them here to be bounced again. A signed-in visitor
	// who may not edit still reaches the loader and still gets its error — that
	// is a permission failure, and it is not what this guard is for.
	//
	// No server call of its own: `hasSession` is the parent's `getAuthContext()`
	// answer, already resolved for this navigation. Asking again would re-run
	// the schedule top-up that call performs, twice inside one request.
	beforeLoad: ({ context, location }) => {
		if (!context.hasSession) {
			throw redirect({
				to: "/signin",
				search: { redirect: location.href },
			});
		}
	},
	loader: async ({ params, context }) => {
		// Club-scoped by the shell's resolved uuid, so a uuid from another club
		// is not-found here rather than an editor for someone else's meeting.
		// The preview card's facts: a failure drops the date and `?v=`, never the page.
		const ogShare = getMeetingShareInfo({
			data: { clubId: context.clubUuid, key: params.meetingId },
		}).catch(() => null);
		const { meetingId } = await resolveMeetingKeyForUser({
			data: { clubId: context.clubUuid, key: params.meetingId },
		}).catch((err) => {
			if (isMeetingNotFoundError(err)) throw notFound();
			throw err;
		});
		const draft = await getAgendaDraft({ data: { meetingId } });
		// Null now means the meeting does not exist. It used to mean STANDARD —
		// no template, nothing for this editor to edit — but since #622 a
		// standard meeting is materialized into its own copy on first load, so
		// that case returns a normal draft like any other. The redirect stays as
		// the not-found path.
		if (!draft) {
			throw redirect({
				to: "/club/$clubId/meeting/$meetingId",
				params: { clubId: params.clubId, meetingId: params.meetingId },
			});
		}
		// The resolved uuid rides on the draft, so the component's writes use it
		// and `router.invalidate()` refreshes it with everything else.
		return {
			...draft,
			meetingId,
			og: { clubUuid: context.clubUuid, info: await ogShare },
		};
	},
	component: AgendaEditorRoute,
	notFoundComponent: AgendaNotFound,
	head: ({ loaderData, match, params }) => ({
		meta: meetingPageShare({
			clubName: match.context.clubName,
			meetingKey: params.meetingId,
			og: loaderData?.og,
			page: null,
			noun: "agenda editor",
			path: `/club/${params.clubId}/meeting/${params.meetingId}/agenda/edit`,
			documentTitle: loaderData
				? `Edit agenda — ${loaderData.templateName}`
				: "Edit agenda",
		}),
	}),
});

function AgendaNotFound() {
	const { clubId } = Route.useParams();
	return <MeetingNotFound clubId={clubId} />;
}

function AgendaEditorRoute() {
	// The loader's own return value, not a re-derived one — the wiring guard
	// pins this so a future edit can't quietly swap in a second fetch that
	// disagrees with what `router.invalidate()` just refreshed.
	const draft = Route.useLoaderData();
	// `meetingKey` is the URL segment and only builds the link back; the writes
	// take `meetingId`, the uuid the loader resolved it to.
	const { clubId, meetingId: meetingKey } = Route.useParams();
	const { meetingId } = draft;
	// The club's UUID, NOT `clubId`. `resolveClubOrRedirect` (the `/club/$clubId`
	// shell's beforeLoad) canonicalises that segment to the club's SLUG, so
	// `clubId` here is a slug and is only good for building links back. Anything
	// that has to MATCH a club id — the editor's Club settings link, #685 — needs
	// the uuid the shell resolved.
	const { clubUuid } = Route.useRouteContext();
	const router = useRouter();

	async function refresh() {
		await router.invalidate();
	}

	return (
		<div className="mx-auto w-full max-w-reading space-y-6 p-4 pb-8 md:p-6">
			<div className="pt-2">
				<BackLink
					to="/club/$clubId/meeting/$meetingId"
					params={{ clubId, meetingId: meetingKey }}
				>
					Back to meeting
				</BackLink>
				<h1 className="mt-3 font-display text-2xl font-semibold tracking-tight">
					Edit agenda
				</h1>
				<p className="text-muted-foreground text-sm">{draft.templateName}</p>
				{draft.templateName === "Standard meeting" ? (
					// Adoption is copy-once (spec D1/R1): 15 of the last 27 commits to the
					// run of show changed beat content, and an adopted club receives none
					// of them. Accepting that silently would be the invisible authoring
					// D1 rejects, so the trade is stated where it is made.
					<p className="mt-2 rounded-md border border-dashed p-3 text-muted-foreground text-sm">
						<strong className="font-semibold">This agenda is now yours.</strong>{" "}
						Improvements we make to the standard agenda will not reach it — edit
						it here instead.
					</p>
				) : null}
			</div>

			<AgendaEditor
				draft={draft}
				clubUuid={clubUuid}
				onAddRow={async (afterRowId, kind) => {
					// The created row is RETURNED, not discarded: undo restores a
					// deleted row by adding one and patching its fields onto it, and
					// without the new id that needs a re-read to find.
					const created = await addAgendaRowFn({
						data: { meetingId, afterRowId, kind },
					});
					await refresh();
					return created;
				}}
				onUpdateRow={async (rowId, patch) => {
					// NO refresh. A pure edit's server answer is the value just sent, so
					// re-fetching the route to learn it is waste — and re-timing ten rows
					// would mean ten full route reloads, which is the cost this redesign
					// exists to remove. The editor holds the typed value locally and
					// `reseed()` restores the server's on a rejection.
					await updateAgendaRowFn({ data: { meetingId, rowId, patch } });
				}}
				onRemoveRow={async (rowId) => {
					await removeAgendaRowFn({ data: { meetingId, rowId } });
					await refresh();
				}}
				onMoveRow={async (rowId, direction) => {
					await moveAgendaRowFn({ data: { meetingId, rowId, direction } });
					await refresh();
				}}
				// Undo restores a deleted row with an add THEN an update, and only
				// the add invalidates. The editor calls this once the fields are
				// back on the server, so the row stops reading "New item".
				onRefresh={refresh}
				onAddRole={async (role) => {
					await addAgendaRoleFn({ data: { meetingId, ...role } });
					await refresh();
				}}
				planRoleRemoval={(roleKey) =>
					planRoleRemovalFn({ data: { meetingId, roleKey } })
				}
				onRemoveRole={async (roleKey) => {
					const released = await removeAgendaRoleFn({
						data: { meetingId, roleKey },
					});
					await refresh();
					return released;
				}}
			/>
		</div>
	);
}
