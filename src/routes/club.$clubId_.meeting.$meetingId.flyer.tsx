// src/routes/club.$clubId_.meeting.$meetingId.flyer.tsx
//
// The meeting's marketing flyer (#931): a Letter poster for printing or saving
// as PDF, and a square 1080x1080 image for posting in a group chat or on
// social media (`?layout=square`).
//
// PUBLIC, like `/word` — a flyer shows only what the public meeting page
// already shows, and its QR opens that page. Archived and unknown clubs 404:
// `resolveClubOrRedirect` refuses an archived club, and `loadPublicFlyer`
// resolves the key through `resolvePublicMeetingKey` (archive-gated) beneath
// the server fn. The `$clubId_` escape
// renders it standalone, outside the club shell.
//
// The loader's payload is narrowed to `FLYER_MEETING_FIELDS` before it is
// dehydrated into the page (#754's lesson: what is SHIPPED, not only what is
// painted). The #731/#754 guard runs this loader and sweeps this file. The
// server fn's own response is narrowed at its seam (`loadPublicFlyer`), since
// on a client-side navigation that response reaches the browser too.

import { createFileRoute, Link, notFound } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { FlyerSquareExport } from "#/components/agenda/flyer-square-export";
import { MeetingFlyerLetter } from "#/components/agenda/meeting-flyer";
import {
	PRINT_PAGE_CSS,
	PrintButton,
	PrintToolbar,
} from "#/components/agenda/print-theme";
import { flyerTabStyle } from "#/components/agenda/print-toolbar-styles";
import {
	CancelledArtifactMarker,
	CancelledWatermark,
} from "#/components/club/cancelled-meeting-notice";
import { MeetingNotFound } from "#/components/meeting-not-found";
import { PublicFooter } from "#/components/public-footer";
import { resolveClubOrRedirect } from "#/lib/club-route";
import { isMeetingCancelled } from "#/lib/meeting-cancellation-notice";
import { isMeetingNotFoundError } from "#/lib/meeting-errors";
import {
	buildFlyerContent,
	projectFlyerMeeting,
	promoValues,
} from "#/lib/promo-template";
import { getPublicFlyer } from "#/server/promo";

type FlyerLayout = "letter" | "square";

import { meetingPageShare } from "#/lib/og-image-url";
import { getMeetingShareInfo } from "#/server/og-card";

export const Route = createFileRoute("/club/$clubId_/meeting/$meetingId/flyer")(
	{
		validateSearch: (
			search: Record<string, unknown>,
		): { layout: FlyerLayout } => ({
			layout: search.layout === "square" ? "square" : "letter",
		}),
		loader: async ({ params, location }) => {
			const club = await resolveClubOrRedirect(params.clubId, location);
			// The preview card's facts: a failure drops the date and `?v=`, never the page.
			const ogShare = getMeetingShareInfo({
				data: { clubId: club.id, key: params.meetingId },
			}).catch(() => null);
			// Null for an unknown key or an archived club; a thrown "Meeting not
			// found." is translated the same way every meeting sub-route does.
			const data = await getPublicFlyer({
				data: { clubId: club.id, key: params.meetingId },
			}).catch((err) => {
				if (isMeetingNotFoundError(err)) throw notFound();
				throw err;
			});
			if (!data) throw notFound();
			const meeting = projectFlyerMeeting(data.meeting);
			return {
				club: {
					name: data.club.name,
					slug: data.club.slug,
					timezone: data.club.timezone,
				},
				template: data.template,
				meeting,
				logoUrl: data.logoUrl,
				// #1057: off the flyer's OWN row, carried through the allowlist, so
				// there is no second lookup to fail open or to name another meeting.
				cancelled: isMeetingCancelled(meeting.status),
				og: { clubUuid: club.id, info: await ogShare },
			};
		},
		component: FlyerPage,
		notFoundComponent: FlyerNotFound,
		head: ({ loaderData, params }) => ({
			meta: meetingPageShare({
				clubName: loaderData?.club.name ?? "Club",
				meetingKey: params.meetingId,
				og: loaderData?.og,
				page: null,
				noun: "flyer",
				path: `/club/${params.clubId}/meeting/${params.meetingId}/flyer`,
				documentTitle: loaderData
					? `${loaderData.club.slug}-flyer-${loaderData.meeting.urlKey}`
					: "Flyer — GavelUp",
				robots: [{ name: "robots", content: "noindex, nofollow" }],
			}),
		}),
	},
);

function FlyerPage() {
	const { clubId, meetingId } = Route.useParams();
	const { layout } = Route.useSearch();
	const { club, template, meeting, logoUrl, cancelled } = Route.useLoaderData();
	// The QR and the links need an absolute URL, and the server does not know
	// the origin the visitor used — learned after mount, like `/print`.
	const [origin, setOrigin] = useState("");
	useEffect(() => setOrigin(window.location.origin), []);
	const content = buildFlyerContent(
		template,
		promoValues(club, meeting, origin),
	);

	return (
		<div>
			{/* #1057: marked on screen and on the printed poster. The square
			    image's PNG is drawn from its own element, which the watermark is
			    not inside, so the square carries its own stamp (`cancelled`). */}
			{cancelled ? <CancelledWatermark /> : null}
			<PrintToolbar
				leading={cancelled ? <CancelledArtifactMarker /> : undefined}
			>
				<Link
					to="/club/$clubId/meeting/$meetingId/flyer"
					params={{ clubId, meetingId }}
					search={{ layout: "letter" }}
					style={flyerTabStyle(layout === "letter")}
				>
					Poster
				</Link>
				<Link
					to="/club/$clubId/meeting/$meetingId/flyer"
					params={{ clubId, meetingId }}
					search={{ layout: "square" }}
					style={flyerTabStyle(layout === "square")}
				>
					Square image
				</Link>
				{layout === "letter" ? <PrintButton /> : null}
			</PrintToolbar>
			<style>{PRINT_PAGE_CSS}</style>
			{layout === "letter" ? (
				<div
					className="pgwrap"
					style={{ display: "flex", justifyContent: "center" }}
				>
					<MeetingFlyerLetter
						content={content}
						clubName={club.name}
						logoUrl={logoUrl}
					/>
				</div>
			) : (
				<div
					className="pgwrap"
					style={{ display: "flex", justifyContent: "center" }}
				>
					<div style={{ background: "#fff", padding: 16, borderRadius: 8 }}>
						<FlyerSquareExport
							content={content}
							clubName={club.name}
							logoUrl={logoUrl}
							filename={`${club.slug}-flyer-${meeting.urlKey}.png`}
							previewWidth={540}
							cancelled={cancelled}
						/>
					</div>
				</div>
			)}
			{/* Screen only: the poster carries the disclaimer in its own dark
			    footer, and printing this too would add a second sheet. */}
			<div className="no-print">
				<PublicFooter />
			</div>
		</div>
	);
}

/** A key naming no meeting: the same page every meeting sub-route shows. */
function FlyerNotFound() {
	const { clubId } = Route.useParams();
	return <MeetingNotFound clubId={clubId} />;
}
