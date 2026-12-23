import { createFileRoute, Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { FounderNote } from "#/components/marketing/founder-note";
import { MarketingShell } from "#/components/marketing/marketing-shell";
import { AssistantDemo } from "#/components/marketing/tour/assistant-demo";
import { ClaimDemo } from "#/components/marketing/tour/claim-demo";
import { PresentDemo } from "#/components/marketing/tour/present-demo";
import { TimerDemo } from "#/components/marketing/tour/timer-demo";
import { BETA_PILL_CLASS } from "#/components/marketing/tour/tour-styles";
import { VoteDemo } from "#/components/marketing/tour/vote-demo";
import { Button } from "#/components/ui/button";
import { PILOT_PRICING_LINE } from "#/lib/brand";
import { shareMeta } from "#/lib/share-meta";

const TITLE = "How GavelUp works: a tour for Toastmasters officers";
const DESCRIPTION =
	"Members claim roles in one tap, the agenda prints and projects itself, and the Timer and the vote run from phones. A five-minute look at a GavelUp meeting.";

// Public, and deliberately no signed-in redirect (unlike `/`): an officer who
// is already in may still want to send this page to someone who is not.
export const Route = createFileRoute("/tour")({
	head: () => ({
		meta: shareMeta({
			title: TITLE,
			description: DESCRIPTION,
			path: "/tour",
		}),
	}),
	component: Tour,
});

/**
 * A screenshot, framed. Scenes 2 and 5 use one: there the real output is
 * the proof, so a drawing would be the weaker claim. Every image comes from
 * `bun run marketing:screenshots` against the seed club.
 */
function Shot({
	src,
	alt,
	height = 1000,
	sheet,
	phone,
}: {
	src: string;
	alt: string;
	/** The wide capture's pixel height; every wide capture is 1600 across. */
	height?: number;
	/**
	 * The print page draws one letter-width sheet (816px) at the left of a
	 * 1600px window and leaves the rest empty, so show only the sheet: crop to
	 * its width, anchored top-left, rather than a half-blank frame.
	 */
	sheet?: boolean;
	/**
	 * A capture of the same section at a phone viewport, served below `sm`,
	 * where the 1600px shot is too small to read. Its own pixel size goes on the
	 * `<source>`, so the frame is reserved before it loads.
	 */
	phone?: { src: string; height: number };
}) {
	const img = (
		<img
			src={src}
			alt={alt}
			width={1600}
			height={height}
			loading="lazy"
			className={`w-full rounded-2xl border border-border shadow-[0_20px_50px_rgba(23,58,64,.18)] ${
				sheet
					? "mx-auto aspect-[816/1000] max-w-md object-cover object-left-top"
					: "h-auto"
			} ${phone ? "max-sm:mx-auto max-sm:max-w-sm" : ""}`}
		/>
	);
	if (!phone) return img;
	return (
		<picture>
			<source
				media="(max-width: 639px)"
				srcSet={phone.src}
				width={750}
				height={phone.height}
			/>
			{img}
		</picture>
	);
}

/**
 * One scene: headline and copy on one side, the visual on the other,
 * alternating on `lg` (`flip`). Stacked, copy first, below that.
 */
function Scene({
	n,
	title,
	badge,
	flip,
	children,
	visual,
}: {
	n: number;
	title: string;
	badge?: string;
	flip?: boolean;
	children: ReactNode;
	visual: ReactNode;
}) {
	return (
		<section
			data-scene={n}
			className="mx-auto grid w-full max-w-6xl items-center gap-8 px-5 py-12 sm:px-8 lg:grid-cols-2 lg:gap-14"
		>
			<div className={flip ? "max-w-xl lg:order-2" : "max-w-xl"}>
				<p className="font-bold text-xs text-success uppercase tracking-[0.12em]">
					Step {n}
				</p>
				<h2
					className="mt-2 flex flex-wrap items-center gap-3 text-balance font-display font-semibold text-3xl tracking-[-0.018em]"
					style={{ fontVariationSettings: "'opsz' 80" }}
				>
					{title}
					{badge ? <span className={BETA_PILL_CLASS}>{badge}</span> : null}
				</h2>
				<div className="mt-4 space-y-3 text-base leading-relaxed text-muted-foreground">
					{children}
				</div>
			</div>
			<div className={flip ? "lg:order-1" : undefined}>{visual}</div>
		</section>
	);
}

function Tour() {
	return (
		<MarketingShell>
			<main className="flex-1">
				<div className="mx-auto w-full max-w-6xl px-5 pt-10 sm:px-8 lg:pt-16">
					<p className="font-bold text-xs text-success uppercase tracking-[0.12em]">
						The tour
					</p>
					<h1
						className="mt-3.5 max-w-3xl text-balance font-display font-semibold text-4xl leading-[1.05] tracking-[-0.022em] sm:text-5xl"
						style={{ fontVariationSettings: "'opsz' 120" }}
					>
						{/* Balanced wrapping otherwise breaks at the hyphen ("sign-" / "up"). */}
						One meeting, from <span className="whitespace-nowrap">sign-up</span>{" "}
						sheet to Best Speaker.
					</h1>
					<p className="mt-5 max-w-2xl text-lg leading-relaxed text-muted-foreground">
						Six stops. The drawings are tappable, so go ahead and press things.
						The <span className="whitespace-nowrap">Ah-Counter</span> isn't
						listening.
					</p>
				</div>

				<Scene n={1} title="Claim a role in one tap." visual={<ClaimDemo />}>
					<p>
						Members open the meeting link, pick their name, and tap Claim on the
						role they want. No account to make and no password to remember.
					</p>
					<p>
						Signed in and dropping a role in the last 48 hours? GavelUp asks who
						can cover, lists members likely to be there and drafts the message.
						You send it.
					</p>
					<p>
						Every role also comes with a short guide to what to do before and
						during the meeting, so a first-timer knows where to start.
					</p>
					<p>Open roles are the ones with a button. Try one.</p>
				</Scene>

				<Scene
					n={2}
					flip
					title="The agenda writes itself."
					visual={
						<Shot
							src="/landing/tour-agenda.png"
							sheet
							alt="A printed GavelUp agenda for Harbor City Speakers, a sample club: each role with a dotted line to its name, unfilled roles marked Open, two visiting Toastmasters marked (V), and the timed run of show below."
						/>
					}
				>
					<p>
						Every role a member claims lands on the printed agenda: speakers,
						evaluators, the Timer, all of it. When someone swaps out on Monday
						night, the agenda already knows.
					</p>
					<p>
						The sheet carries a QR code, and from it anyone in the room, guests
						too, can open the run of show on their own phone.
					</p>
					<p>That picture is the real print page, not a mock-up.</p>
				</Scene>

				<Scene n={3} title="Put it on the screen." visual={<PresentDemo />}>
					<p>
						The same agenda turns into slides for the projector, one tap from
						the meeting page. Need it in PowerPoint? Download it.
					</p>
					<p>
						That's a small working copy of it: click it, or use the arrow keys,
						and step through five of the real slides.
					</p>
					<p>
						Open it before the meeting and it keeps working when the room's
						Wi-Fi doesn't. Just before the closing Thank You, a slide shows next
						week's open roles with a QR code, so people can claim one before
						they leave.
					</p>
				</Scene>

				<Scene
					n={4}
					flip
					title="Run the room."
					visual={
						<div className="grid gap-4 sm:grid-cols-2">
							<TimerDemo />
							<VoteDemo />
						</div>
					}
				>
					<p>
						The Timer gets a stopwatch on their phone with this meeting's own
						green, yellow and red. When it's time for Best Speaker, everyone
						votes from their seat. The tally is for the Vote Counter, the
						Toastmaster and club officers, not the voters.
					</p>
					<p>
						Once the winners are confirmed, a signed-in presenter can reveal
						them one at a time on the awards slide, drum roll first.
					</p>
					<p>Start the clock, then cast a vote.</p>
				</Scene>

				<Scene
					n={5}
					title="Between meetings, the officers' view."
					visual={
						<div className="grid gap-4">
							<Shot
								src="/landing/tour-vpe.png"
								height={900}
								phone={{ src: "/landing/tour-vpe-phone.png", height: 672 }}
								alt="GavelUp's VP Education dashboard for Harbor City Speakers, a sample club: the Close to a level list, with one member ready for Base Camp approval and already booked to speak, and another with one project left, not scheduled, beside WhatsApp and email draft buttons."
							/>
							<Shot
								src="/landing/tour-vpm.png"
								height={900}
								phone={{ src: "/landing/tour-vpm-phone.png", height: 1200 }}
								alt="GavelUp's VP Membership guest pipeline for Harbor City Speakers, a sample club: a prospect and a guest being followed up, each with who brought them and the meeting they were invited to, and buttons that draft an invite or a resend."
							/>
						</div>
					}
				>
					<p>
						Your VP Education sees who is one or two projects from finishing a
						level, and whether they already have a speaking slot to do it in.
					</p>
					<p>
						Your VP Membership sees every guest who has visited, and drafts an
						invite to the next meeting in one tap. GavelUp writes the draft. You
						send it.
					</p>
					<p>
						The VP Education also sees which new members are settling in and who
						still needs an experienced member to pair with. To fill next week's
						meeting, GavelUp drafts a WhatsApp message, an email and a flyer
						from the agenda. You send them.
					</p>
				</Scene>

				<Scene
					n={6}
					flip
					title="Works with your AI assistant."
					badge="Beta"
					visual={<AssistantDemo />}
				>
					<p>
						Connect your assistant and ask it in plain words: fill a role, show
						Thursday's agenda, add the guests from tonight's guest book.
					</p>
				</Scene>

				<section className="mx-auto w-full max-w-6xl px-5 pt-6 pb-16 sm:px-8">
					<div className="max-w-xl rounded-2xl border border-border bg-surface-raised p-6">
						<p className="font-semibold text-foreground">
							{PILOT_PRICING_LINE}
						</p>
						<FounderNote className="mt-3" />
						<div className="mt-5">
							<Button asChild size="lg" className="px-6">
								<Link to="/request-access">Request access</Link>
							</Button>
						</div>
					</div>
				</section>
			</main>
		</MarketingShell>
	);
}
