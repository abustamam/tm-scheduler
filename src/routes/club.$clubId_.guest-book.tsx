import { createFileRoute } from "@tanstack/react-router";
import {
	GuestBookForm,
	GuestBookShell,
} from "#/components/guest-book/guest-book-form";
import { PublicFooter } from "#/components/public-footer";
import { resolveClubOrRedirect } from "#/lib/club-route";
import { NOINDEX, shareMeta } from "#/lib/share-meta";
import { submitGuestBook } from "#/server/guest-pipeline";

// Escapes the `/club/$clubId` shell (trailing `_`) so it never hits the
// pick-your-name member gate — this is the PUBLIC, no-auth guest front door
// (#208 / #239). The URL segment stays `/club/:clubId/guest-book`.
export const Route = createFileRoute("/club/$clubId_/guest-book")({
	loader: async ({ params, location }) => {
		const club = await resolveClubOrRedirect(params.clubId, location);
		return {
			clubId: club.id,
			clubName: club.name,
			clubNumber: club.clubNumber,
		};
	},
	component: GuestBook,
	head: ({ loaderData, params }) => {
		const club = loaderData?.clubName ?? "Club";
		return {
			meta: shareMeta({
				title: `${club} guest book`,
				description: `Sign the guest book at ${club}.`,
				path: `/club/${params.clubId}/guest-book`,
				extra: [NOINDEX],
			}),
		};
	},
});

function GuestBook() {
	const { clubId, clubName, clubNumber } = Route.useLoaderData();
	return (
		<GuestBookShell
			clubName={clubName}
			clubNumber={clubNumber}
			// Escapes the `/club/$clubId` shell, so it needs its own disclaimer (#381).
			footer={<PublicFooter />}
		>
			<GuestBookForm
				heading={<>Welcome to {clubName} 👋</>}
				// Not "today": since #319 this page is also reachable from a
				// call-to-action on the public club page, so a guest can arrive
				// days before the meeting they plan to attend. Still reads
				// correctly for the day-of QR scan, which remains the primary
				// path.
				subheading="Visiting us soon? Sign our guest book so we can say hello."
				successText={
					<>
						Thanks for signing our guest book — we're glad you're visiting{" "}
						{clubName}. Enjoy the meeting!
					</>
				}
				onSubmit={async (values) => {
					await submitGuestBook({ data: { clubId, ...values } });
					return true;
				}}
			/>
		</GuestBookShell>
	);
}
