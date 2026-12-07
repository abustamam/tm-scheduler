import { createFileRoute, Link, notFound } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { CancelledMeetingNotice } from "#/components/club/cancelled-meeting-notice";
import {
	GuestBookForm,
	GuestBookShell,
} from "#/components/guest-book/guest-book-form";
import { MeetingNotFound } from "#/components/meeting-not-found";
import { PublicFooter } from "#/components/public-footer";
import { Button } from "#/components/ui/button";
import { resolveClubOrRedirect } from "#/lib/club-route";
import {
	formatOpensIn,
	type MeetingGuestBookPhase,
	meetingGuestBookOpensAt,
	meetingGuestBookPhase,
} from "#/lib/guest-book-window";
import { isMeetingNotFoundError } from "#/lib/meeting-errors";
import { promoDate, promoTime } from "#/lib/promo-template";
import { NOINDEX, shareMeta } from "#/lib/share-meta";
import {
	getMeetingGuestBook,
	submitMeetingGuestBook,
} from "#/server/guest-pipeline";

// The per-meeting guest book (#1690): the link an officer pastes into the call
// chat so an ONLINE guest adds themselves to THIS meeting's guest list. PUBLIC
// and session-less, escaping the `/club/$clubId` shell like the club guest book.
// The join URL never appears here or in its payload (#1443).
export const Route = createFileRoute(
	"/club/$clubId_/meeting/$meetingId/guest-book",
)({
	loader: async ({ params, location }) => {
		const club = await resolveClubOrRedirect(params.clubId, location);
		const book = await getMeetingGuestBook({
			data: { clubId: club.id, key: params.meetingId },
		}).catch((err) => {
			if (isMeetingNotFoundError(err)) throw notFound();
			throw err;
		});
		return { clubId: club.id, ...book };
	},
	component: MeetingGuestBook,
	notFoundComponent: GuestBookNotFound,
	head: ({ loaderData }) => {
		const club = loaderData?.clubName ?? "Club";
		return {
			meta: shareMeta({
				title: `Sign in — ${club}`,
				description: `Sign in as a guest at ${club}.`,
				extra: [NOINDEX],
			}),
		};
	},
});

function GuestBookNotFound() {
	const { clubId } = Route.useParams();
	return (
		<div className="flex min-h-svh w-full flex-col bg-background">
			<MeetingNotFound clubId={clubId} />
		</div>
	);
}

const linkClass =
	"font-semibold text-primary underline underline-offset-2 hover:no-underline";

function MeetingGuestBook() {
	const book = Route.useLoaderData();
	const { clubId: clubKey, meetingId: meetingKey } = Route.useParams();
	const scheduledAt = new Date(book.scheduledAt);
	const day = promoDate(scheduledAt, book.timezone);
	const time = promoTime(scheduledAt, book.timezone);

	// `null` until mounted, so the server render and the first client render both
	// show the loader's phase and cannot disagree. Then once a second, with the
	// same pure function the server re-checks on submit, so the form appears at
	// opening time without a reload.
	const [now, setNow] = useState<Date | null>(null);
	useEffect(() => {
		setNow(new Date());
		const id = setInterval(() => setNow(new Date()), 1000);
		return () => clearInterval(id);
	}, []);
	// A refusal from the server wins over the clock: it is the authority.
	const [refused, setRefused] = useState<{
		phase: Exclude<MeetingGuestBookPhase, "open">;
		message: string;
	} | null>(null);

	const clockPhase: MeetingGuestBookPhase = now
		? meetingGuestBookPhase(
				{
					scheduledAt,
					lengthMinutes: book.lengthMinutes,
					status: book.status,
				},
				now,
			)
		: book.phase;
	const phase = refused ? refused.phase : clockPhase;

	const agendaLink = (
		<Link
			to="/club/$clubId/meeting/$meetingId/agenda"
			params={{ clubId: clubKey, meetingId: meetingKey }}
			className={linkClass}
		>
			See the agenda
		</Link>
	);
	const clubLink = (
		<Link
			to="/club/$clubId"
			params={{ clubId: clubKey }}
			search={{ view: "roles", count: 8 }}
			className={linkClass}
		>
			Our next meeting
		</Link>
	);

	let content: React.ReactNode;
	if (phase === "open") {
		content = (
			<GuestBookForm
				heading={<>Welcome to {book.clubName} 👋</>}
				subheading={`Sign in for ${day}`}
				successText={`You're on the guest list for ${day}. Enjoy the meeting!`}
				successExtra={agendaLink}
				onSubmit={async (values) => {
					const res = await submitMeetingGuestBook({
						data: {
							clubId: book.clubId,
							meetingId: book.meetingId,
							...values,
						},
					});
					if (res.ok) return true;
					setRefused({ phase: res.phase, message: res.message });
					return false;
				}}
			/>
		);
	} else if (phase === "early") {
		const opensAt = meetingGuestBookOpensAt(scheduledAt);
		content = (
			<div className="space-y-5">
				<div className="space-y-1">
					<h1 className="font-display text-2xl font-semibold text-foreground">
						{book.clubName} meets {day} at {time}
					</h1>
					{refused ? (
						<p className="text-sm text-muted-foreground">{refused.message}</p>
					) : null}
					<p
						data-testid="guest-book-countdown"
						className="text-sm text-muted-foreground"
					>
						{now
							? `Sign-in opens in ${formatOpensIn(opensAt.getTime() - now.getTime())}`
							: `Sign-in opens at ${promoTime(opensAt, book.timezone)}`}
					</p>
				</div>
				<div className="flex flex-col gap-3">
					<Button asChild>
						<Link
							to="/club/$clubId/meeting/$meetingId/rsvp"
							params={{ clubId: clubKey, meetingId: meetingKey }}
						>
							RSVP for this meeting
						</Link>
					</Button>
					<Button asChild variant="outline">
						<Link
							to="/club/$clubId/meeting/$meetingId/agenda"
							params={{ clubId: clubKey, meetingId: meetingKey }}
						>
							See the agenda
						</Link>
					</Button>
				</div>
			</div>
		);
	} else if (phase === "ended") {
		content = (
			<div className="space-y-4 text-center">
				<h1 className="font-display text-2xl font-semibold text-foreground">
					This meeting has ended. Thanks for visiting!
				</h1>
				<p className="flex flex-col gap-2 text-sm">
					{agendaLink}
					{clubLink}
				</p>
			</div>
		);
	} else {
		content = (
			<div className="space-y-4">
				<CancelledMeetingNotice
					clubId={clubKey}
					meetingId={book.meetingId}
					detail="There's nothing to sign for a cancelled meeting."
				/>
				<p className="text-center text-sm">{clubLink}</p>
			</div>
		);
	}

	return (
		<GuestBookShell
			clubName={book.clubName}
			clubNumber={book.clubNumber}
			// Escapes the `/club/$clubId` shell, so it needs its own disclaimer (#381).
			footer={<PublicFooter />}
		>
			{content}
		</GuestBookShell>
	);
}
