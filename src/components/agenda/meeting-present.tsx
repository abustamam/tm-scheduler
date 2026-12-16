import { useQuery } from "@tanstack/react-query";
import { PanelTop, X } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import {
	Fragment,
	type ReactNode,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { fireAwardConfetti } from "#/components/agenda/award-confetti";
import { ClubLogo } from "#/components/agenda/club-logo";
import { NextMeetingBodyView } from "#/components/agenda/next-meeting-body";
import { SignalDot } from "#/components/agenda/signal-dot";
import { useAwardWinners } from "#/components/agenda/use-award-winners";
import { PptxDownloadButton } from "#/components/club/pptx-download-button";
import { useWakeLock } from "#/hooks/use-wake-lock";
import type { Slide } from "#/lib/agenda-slides";
import {
	clampStep,
	entryStep,
	type RevealEntry,
	revealEntries,
	stepBack,
	stepForward,
	stepView,
} from "#/lib/award-reveal-steps";
import { TOASTMASTERS_DISCLAIMER } from "#/lib/brand";
import {
	type CallControlsEdge,
	callControlsInset,
	callControlsLabel,
	nextCallControlsEdge,
	readCallControlsEdge,
	writeCallControlsEdge,
} from "#/lib/call-controls-band";
import type { AwardWinner } from "#/lib/project-awards";
import { fitScale } from "#/lib/slide-fit";
import {
	bulletRows,
	footerDate,
	type Line,
	type SignalMarks,
	type SlideLayout,
	SPLASH_LOGO_HEIGHT_PCT,
	SPLASH_LOGO_MAX_WIDTH_PCT,
	SPLASH_RULE_WIDTH_PCT,
	slideLayout,
	slideName,
} from "#/lib/slide-layout";
import {
	GOLD,
	GROUND,
	INK,
	MAROON,
	MUTED,
	NAVY,
	NAVY_GRADIENT_BOTTOM,
	NAVY_GRADIENT_TOP,
} from "#/lib/slide-palette";
import { remapSlideIndex } from "#/lib/slide-remap";
import {
	cqw,
	SLIDE_BODY_BOTTOM_PCT,
	SLIDE_FOOTER_HEIGHT_PCT,
	SLIDE_HEADER_GAP_PCT,
	SLIDE_HEADER_TOP_PCT,
	SLIDE_INSET_PCT,
} from "#/lib/slide-spacing";
import { getVoteParticipation } from "#/server/voting";

/** Overview grid width. Fixed rather than responsive so ↑/↓ move by exactly one
 *  row, and so the row arithmetic lives in one place the tests can pin. Row
 *  moves are keyboard-only on purpose: the presenter remotes this feature exists
 *  for have no ↑/↓ at all — see the key map in the overview branch of `onKey`. */
const OVERVIEW_COLUMNS = 4;

/** The name a slide answers to in the overview: the same header the audience
 *  reads off it, straight from `slideName` — never a parallel naming scheme that
 *  could drift from what is projected. Re-exported under the local name the JSX
 *  reads by; the derivation itself lives with `slideLayout` so the cross-kind
 *  uniqueness this grid depends on is asserted against it, not a copy (#446). */
const slideLabel = slideName;

/** The three vote slide kinds (#510). Named rather than matched on a "vote"
 *  prefix — `agenda-parity.test.ts` draws the same line for the same reason:
 *  a future kind starting with "vote" but carrying no ballot would otherwise
 *  slip through and read `undefined` instead of failing to compile. */
type VoteSlide = Extract<
	Slide,
	{ kind: "voteSpeaker" | "voteTableTopics" | "voteEvaluator" }
>;
const isVoteSlide = (s: Slide): s is VoteSlide =>
	s.kind === "voteSpeaker" ||
	s.kind === "voteTableTopics" ||
	s.kind === "voteEvaluator";

/** The award category `getVoteParticipation` keys its bare counts by, for one
 *  vote slide kind. A string-literal union rather than the server's own
 *  `AwardCategory` (`#/server/minutes-logic`, a `*-logic.ts` db module) —
 *  structurally identical, so it types the same `categories` lookup, without a
 *  client component reaching past `voting.ts`'s own re-exported types into the
 *  db-logic module those exist to keep out of the bundle (see
 *  `server-modules.guard.test.ts` and the comment atop `voting.ts`). */
function voteCategory(
	kind: VoteSlide["kind"],
): "best_speaker" | "best_evaluator" | "best_table_topics" {
	if (kind === "voteSpeaker") return "best_speaker";
	if (kind === "voteEvaluator") return "best_evaluator";
	return "best_table_topics";
}

export { remapSlideIndex };

/** Where the awards slide's reveal stands (#1654): the step, and the winners
 *  frozen when it first moved past step 0 (`null` until then, and on every other
 *  slide). */
type RevealState = { step: number; frozen: AwardWinner[] | null };
const REVEAL_INITIAL: RevealState = { step: 0, frozen: null };

/** A slide's identity for re-mapping; the builders always set `key`. */
function slideKey(s: Slide): string {
	return s.key ?? s.kind;
}

/** Full-screen, keyboard-driven slideshow. Read-only; position is local state. */
export function MeetingPresent({
	deck,
	clubName,
	meetingId,
	onExit,
	offlineBadge,
}: {
	deck: Slide[];
	clubName: string;
	/** The meeting's real DB id (#510) — distinct from the pretty URL key the
	 *  route resolves. Used only to poll `getVoteParticipation` for the
	 *  projector's bare-count badge, the same id the Ballot Counter console
	 *  keys its own (gated, per-candidate) tally query on. */
	meetingId: string;
	onExit?: () => void;
	/** Connectivity indicator, rendered in the top-right chrome cluster beside
	 *  the .pptx button rather than over the slide (#361). */
	offlineBadge?: ReactNode;
}) {
	// Awake for as long as the slideshow is open (#1877): the room's screen sits
	// on one slide for minutes. Constant argument, so no slide or overview change
	// can release it.
	useWakeLock(true);
	const [iState, setI] = useState(0);
	// The overview is closed until asked for (#360): the meeting sees the deck
	// and nothing else. `cursor` is the highlighted card while it is open —
	// separate from `i` so browsing the list does not move the projection until
	// the presenter commits.
	const [overview, setOverview] = useState(false);
	const [cursorState, setCursor] = useState(0);
	// Keep the presenter's place across a live rebuild (#1637): the deck is a
	// fresh array on every render, so react to the key LIST changing, not the
	// array. Adjusting state during render is React's sanctioned pattern for
	// state derived from a prop change; it avoids a frame on the old index.
	const keys = deck.map(slideKey);
	const keySig = keys.join("\u0000");
	const [seen, setSeen] = useState({ sig: keySig, keys });
	// The remapped values are used for THIS pass too: React re-renders after a
	// render-phase setState, but the rest of this pass still runs first, and
	// indexing the new, shorter deck with the old index would throw.
	let i = iState;
	let cursor = cursorState;
	const [reveal, setReveal] = useState<RevealState>(REVEAL_INITIAL);
	const [revealMeeting, setRevealMeeting] = useState(meetingId);
	if (revealMeeting !== meetingId) {
		// Another meeting's winners are not this one's snapshot.
		setRevealMeeting(meetingId);
		setReveal(REVEAL_INITIAL);
	}
	if (seen.sig !== keySig) {
		i = remapSlideIndex(seen.keys, keys, iState);
		cursor = remapSlideIndex(seen.keys, keys, cursorState);
		setSeen({ sig: keySig, keys });
		setI(i);
		setCursor(cursor);
		// A rebuild that keeps the awards slide keeps its step (clamped at render,
		// without confetti); one that moves the presenter onto another slide ends it.
		if (keys[i] !== seen.keys[iState]) setReveal(REVEAL_INITIAL);
	}
	// A BARE COUNT, never per-candidate numbers (#510): a live leaderboard on
	// the projector produces bandwagon voting and destroys the reveal —
	// per-candidate tallies exist only behind the gated `getVoteTally`. Polls
	// regardless of which slide is showing, the same steady background
	// presence `OfflineBadge` keeps, so the count is current the moment the
	// presenter flips to a vote slide rather than one 5-second beat late.
	const participation = useQuery({
		queryKey: ["vote-participation", meetingId],
		queryFn: () => getVoteParticipation({ data: { meetingId } }),
		refetchInterval: 5000,
		// No count to show on a deck with no digital vote (#770), so no poll.
		enabled: deck.some((s) => isVoteSlide(s) && s.ballotUrl !== null),
	});
	/** "7 votes in", or "7 of 12 present have voted" once attendance is marked,
	 *  split so the slide can set the number large and the words under it.
	 *  `presentCount` is null until then — the server cannot know who is in the
	 *  room until someone votes, so the honest denominator is none; rendering
	 *  it anyway would show "7 of 0". */
	function voteCount(kind: VoteSlide["kind"]): VoteCount {
		const p = participation.data;
		const n = p?.categories[voteCategory(kind)]?.ballotsIn ?? 0;
		return {
			count: n,
			caption:
				p?.presentCount != null
					? `of ${p.presentCount} present have voted`
					: `${n === 1 ? "vote" : "votes"} in`,
		};
	}
	// The band for the call's controls (#1468). Read after mount, never in the
	// initial state: the server renders "none", and a stored edge read during
	// render would hydrate to a different tree.
	const [band, setBand] = useState<CallControlsEdge>("none");
	const [bandToast, setBandToast] = useState<string | null>(null);
	const bandToastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	useEffect(() => {
		setBand(readCallControlsEdge());
		return () => {
			if (bandToastTimer.current) clearTimeout(bandToastTimer.current);
		};
	}, []);
	const cycleBand = useCallback(() => {
		const edge = nextCallControlsEdge(band);
		setBand(edge);
		writeCallControlsEdge(edge);
		setBandToast(callControlsLabel(edge));
		if (bandToastTimer.current) clearTimeout(bandToastTimer.current);
		bandToastTimer.current = setTimeout(() => setBandToast(null), 2000);
	}, [band]);
	const insets = callControlsInset(band);

	const last = deck.length - 1;

	// The awards slide's drum-roll reveal (#1654). `live` is the session-gated
	// winners with this browser's queued award edits projected over them; it is
	// read at ENTRY and frozen at step 1, so a winner confirmed mid-reveal never
	// reshuffles the step count.
	const current = deck[i];
	const awardsSlide = current?.kind === "awards" ? current : null;
	const live = useAwardWinners(meetingId, {
		enabled: deck.some((s) => s.kind === "awards"),
		onSlide: awardsSlide !== null,
	});
	const frozen = reveal.frozen;
	const entries: RevealEntry[] = awardsSlide
		? revealEntries(frozen ?? live, awardsSlide.categories)
		: [];
	const entryCount = entries.length;
	const revealOn = entryCount > 0;
	const step = revealOn ? clampStep(reveal.step, entryCount) : 0;
	// A live rebuild that shrank the step count lands on the new last step; keep
	// it there, so a later regrowth does not jump to a name the presenter has not
	// stepped to. Render-phase adjustment, no confetti.
	if (awardsSlide && clampStep(reveal.step, entryCount) !== reveal.step) {
		setReveal({ ...reveal, step: clampStep(reveal.step, entryCount) });
	}

	/** Move to slide `target`. The awards slide starts its reveal here: step 0
	 *  going forward, the last winner (frozen, no confetti) coming back. */
	const enter = useCallback(
		(target: number, direction: "forward" | "back") => {
			const s = deck[target];
			const n =
				s?.kind === "awards" ? revealEntries(live, s.categories).length : 0;
			setReveal(
				direction === "back" && n > 0
					? { step: entryStep("back", n), frozen: live }
					: REVEAL_INITIAL,
			);
			setI(target);
		},
		[deck, live],
	);
	const next = useCallback(() => {
		if (revealOn) {
			const r = stepForward(step, entryCount);
			if (r.kind === "step") {
				setReveal({ step: r.step, frozen: frozen ?? live });
				if (r.fireConfetti) void fireAwardConfetti();
				return;
			}
		}
		if (i < last) enter(i + 1, "forward");
	}, [revealOn, step, entryCount, frozen, live, i, last, enter]);
	const prev = useCallback(() => {
		if (revealOn) {
			const r = stepBack(step, entryCount);
			if (r.kind === "step") {
				setReveal({ step: r.step, frozen });
				return;
			}
		}
		if (i > 0) enter(i - 1, "back");
	}, [revealOn, step, entryCount, frozen, i, enter]);

	const openOverview = useCallback(() => {
		setCursor(i);
		setOverview(true);
	}, [i]);
	const jumpTo = useCallback(
		(n: number) => {
			// Closing the overview without moving is not an entry: it must not
			// restart the reveal or fire its confetti again.
			if (n !== i) enter(n, "forward");
			setOverview(false);
		},
		[enter, i],
	);

	const labels = useMemo(() => deck.map(slideLabel), [deck]);

	useEffect(() => {
		function onKey(e: KeyboardEvent) {
			const k = e.key;
			// Fullscreen is orthogonal to both modes.
			if (k === "f" || k === "F") {
				if (document.fullscreenElement) document.exitFullscreen();
				else document.documentElement.requestFullscreen?.();
				return;
			}
			if (overview) {
				// The key map is built for the hardware, not the laptop. A Logitech
				// R400/R800 — and the clones that copy it — sends PageDown/PageUp for
				// forward/back, `b` for blank screen, and F5/Esc off the start/stop
				// button. No Enter, no Space, no ↑/↓. So:
				//   · PageDown/PageUp keep the meaning they carry on the deck (±1
				//     slide), applied to the cursor. ←/→ are the same move.
				//   · ↑/↓ move a whole row. Keyboard-only, by necessity.
				//   · `b`/`o` — the only button the remote has left — commits, which
				//     is what makes the grid usable from the back of the room.
				// Commit is safe as the single "done" key because `openOverview` seeds
				// the cursor to the current slide: open and close without moving and
				// the jump is to where you already were, i.e. an unchanged close. To
				// back out AFTER browsing, discard the cursor with Escape or the ✕.
				// Escape stays bound for muscle memory but is deliberately absent from
				// the on-screen hint: a browser leaves fullscreen on Escape whatever
				// `preventDefault` says, so telling a presenter it is the safe dismiss
				// would drop the projector to the desktop mid-meeting.
				if (k === "Escape") {
					e.preventDefault();
					setOverview(false);
				} else if (k === "b" || k === "B" || k === "o" || k === "O") {
					e.preventDefault();
					jumpTo(cursor);
				} else if (k === "ArrowRight" || k === "PageDown") {
					e.preventDefault();
					setCursor((c) => Math.min(c + 1, last));
				} else if (k === "ArrowLeft" || k === "PageUp") {
					e.preventDefault();
					setCursor((c) => Math.max(c - 1, 0));
				} else if (k === "ArrowDown") {
					e.preventDefault();
					setCursor((c) => Math.min(c + OVERVIEW_COLUMNS, last));
				} else if (k === "ArrowUp") {
					e.preventDefault();
					setCursor((c) => Math.max(c - OVERVIEW_COLUMNS, 0));
				} else if (k === "Enter" || k === " ") {
					e.preventDefault();
					jumpTo(cursor);
				}
				return;
			}
			if (k === "z" || k === "Z") {
				// Deck only: with the overview open the branch above has returned.
				e.preventDefault();
				cycleBand();
			} else if (k === "ArrowRight" || k === "PageDown" || k === " ") {
				e.preventDefault();
				next();
			} else if (k === "ArrowLeft" || k === "PageUp") {
				e.preventDefault();
				prev();
			} else if (k === "b" || k === "B" || k === "o" || k === "O") {
				// `b`/`o` is the presenter-tool convention (PowerPoint, Keynote,
				// reveal.js all put the slide overview behind one of the two).
				e.preventDefault();
				openOverview();
			} else if (k === "Escape") {
				if (document.fullscreenElement) document.exitFullscreen();
				else onExit?.();
			}
		}
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [
		next,
		prev,
		onExit,
		overview,
		cursor,
		last,
		openOverview,
		jumpTo,
		cycleBand,
	]);

	const slide = deck[i];
	const title = deck.find((s) => s.kind === "title");
	// The club's logo is deck-level, read off the title slide the same way the
	// content footer's club name and date are, and handed to `slideLayout` so the
	// CLOSING splash can carry it too (#725) without a second copy of the URL
	// riding on the thank-you slide.
	const layout = slideLayout(slide, title?.logoUrl ?? null);
	const fdate = title ? footerDate(title.scheduledAt, title.timezone) : "";
	// The QR + badge (#510) — null on every non-vote slide, which `ContentSlide`
	// reads as "render the body alone, exactly as before". Also null on a vote
	// slide whose meeting runs no digital vote (#770, `ballotUrl: null`): the
	// nominees are still projected for a paper ballot, with no QR and no count.
	const vote =
		isVoteSlide(slide) && slide.ballotUrl !== null
			? { ballotUrl: slide.ballotUrl, ...voteCount(slide.kind) }
			: null;

	// The feedback invitation (#1282): only the General Evaluation slide, or the
	// Thank-You slide of a deck with none, carries a `feedbackUrl`. `""` is the
	// one render before the route knows its origin — withheld entirely (no plate,
	// no copy), never a code that scans to nothing.
	const feedbackUrl =
		(slide.kind === "generalEvaluation" || slide.kind === "thankYou") &&
		slide.feedbackUrl
			? slide.feedbackUrl
			: null;

	return (
		<div className="fixed inset-0 bg-black">
			{/* The stage is the screen minus the call-controls band (#1468): the slide
			    letterboxes inside it and the chrome sits on it, so neither lands under
			    the call's own toolbar. Plain black, like the letterbox. */}
			<div
				data-testid="present-stage"
				className="absolute flex items-center justify-center"
				style={{
					top: insets.top,
					right: insets.right,
					bottom: insets.bottom,
					left: insets.left,
					containerType: "size",
				}}
			>
				<div className="absolute top-[2vmin] right-[2vmin] z-20 flex items-center gap-[1.2vmin]">
					{offlineBadge}
					<button
						type="button"
						onClick={cycleBand}
						title={`${callControlsLabel(band)} (Z)`}
						aria-label={callControlsLabel(band)}
						className="cursor-pointer rounded-full bg-black/35 p-[0.6vmin] text-white"
					>
						<PanelTop className="size-[2.2vmin]" aria-hidden />
					</button>
					<PptxDownloadButton deck={deck} clubName={clubName} />
				</div>
				<button
					type="button"
					aria-label="Previous slide"
					className="absolute inset-y-0 left-0 z-10 w-1/4 cursor-w-resize opacity-0"
					onClick={prev}
				/>
				<button
					type="button"
					aria-label="Next slide"
					className="absolute inset-y-0 right-0 z-10 w-1/4 cursor-e-resize opacity-0"
					onClick={next}
				/>

				{/* Letterboxed 16:9 frame so screen matches the .pptx exactly. */}
				<div
					className="relative"
					style={{
						aspectRatio: "16 / 9",
						width: "min(100cqw, calc(100cqh * 16 / 9))",
						containerType: "inline-size",
					}}
				>
					{layout.chrome === "splash" ? (
						<Splash layout={layout} feedbackUrl={feedbackUrl} />
					) : (
						<ContentSlide
							layout={layout}
							clubName={clubName}
							date={fdate}
							vote={vote}
							feedbackUrl={feedbackUrl}
							reveal={revealOn ? { entries, step } : null}
						/>
					)}
				</div>

				{/* Top-center: the one region empty on both splash and content slides.
			    Bottom-center would sit on the footer's centered trademark
			    disclaimer; top-right holds the call-controls and
			    PPTX buttons, top-left the content
			    header. The dark pill keeps it legible over both the light content
			    ground and the dark splash.

			    It doubles as the overview's mouse affordance: the counter already
			    reads "where am I in the deck", so making it clickable adds the
			    "take me somewhere else" answer without putting a single new pixel
			    on the projection (#360).

			    Deliberately NOT z-20. The offline banner (#361) is mounted inside
			    the z-20 top-right cluster and pins itself top-center; a second
			    z-20 sibling later in the DOM wins the tie and paints this pill
			    straight across "Offline · showing the agenda as of …" — the one
			    message a presenter on a dropped wifi needs to read. Leaving it
			    unlayered puts it back under the banner. It stays clickable: the
			    invisible prev/next zones (z-10) are the left/right quarters and a
			    centered pill this narrow never reaches them. */}
				<button
					type="button"
					onClick={openOverview}
					title="Jump to a slide (B)"
					aria-label={`Slide ${i + 1} of ${deck.length} — jump to a slide`}
					aria-haspopup="dialog"
					className="absolute top-[2vmin] left-1/2 -translate-x-1/2 cursor-pointer rounded-full bg-black/35 px-[1.4vmin] py-[0.3vmin] text-[1.6vmin] text-white tabular-nums"
				>
					{i + 1} / {deck.length}
				</button>
				{bandToast ? (
					<output className="absolute top-1/2 left-1/2 z-30 -translate-x-1/2 -translate-y-1/2 rounded-full bg-black/60 px-[1.4vmin] py-[0.4vmin] text-[1.6vmin] text-white">
						{bandToast}
					</output>
				) : null}
				{overview ? (
					<SlideOverview
						labels={labels}
						current={i}
						cursor={cursor}
						onPick={jumpTo}
						onClose={() => setOverview(false)}
					/>
				) : null}
			</div>
		</div>
	);
}

/** The jump-to-slide grid. Mounted only while open, so normal projection is
 *  byte-for-byte what it was before. Everything it needs is already in memory
 *  — no fetch, so it works from the service worker's cached bundle mid-meeting. */
function SlideOverview({
	labels,
	current,
	cursor,
	onPick,
	onClose,
}: {
	labels: string[];
	current: number;
	cursor: number;
	onPick: (n: number) => void;
	onClose: () => void;
}) {
	const cursorRef = useRef<HTMLButtonElement>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: cursor re-points the ref rather than appearing in the body
	useEffect(() => {
		// Follow the highlight: focus keeps `aria-modal` honest (tab order starts
		// inside the overview) and long decks scroll, so the keyboard cursor has
		// to be brought on screen. Optional calls — jsdom leaves `scrollIntoView`
		// undefined.
		cursorRef.current?.focus?.({ preventScroll: true });
		cursorRef.current?.scrollIntoView?.({ block: "nearest" });
	}, [cursor]);

	return (
		<div
			role="dialog"
			aria-modal="true"
			aria-label="Jump to a slide"
			className="absolute inset-0 z-40 flex flex-col bg-black/95 px-[4vmin] py-[3vmin] text-white"
		>
			<div className="flex items-center justify-between gap-[2vmin]">
				<div className="text-[2.4vmin] font-bold">Jump to a slide</div>
				<div className="flex items-center gap-[2vmin]">
					{/* Never advertise Escape here. It closes the overview, but it is
					    also a browser-level fullscreen exit that `preventDefault`
					    cannot cancel, so a presenter who follows this hint drops the
					    projector to the tab strip and the OS taskbar in front of the
					    room. B is both the way out and the way to commit, and it is
					    the one the remote in their hand can actually press. */}
					<span className="text-[1.5vmin] text-white">
						← → browse · B or Enter go · ✕ cancel
					</span>
					<button
						type="button"
						aria-label="Cancel and stay on the current slide"
						onClick={onClose}
						className="rounded-full bg-white/10 p-[1vmin] text-white hover:bg-white/20"
					>
						<X className="size-[2vmin]" aria-hidden />
					</button>
				</div>
			</div>
			<div
				className="mt-[2.5vmin] grid min-h-0 flex-1 auto-rows-min gap-[1.5vmin] overflow-y-auto"
				style={{
					gridTemplateColumns: `repeat(${OVERVIEW_COLUMNS}, minmax(0, 1fr))`,
				}}
			>
				{labels.map((label, idx) => (
					<button
						// biome-ignore lint/suspicious/noArrayIndexKey: position IS the identity here — headers legitimately repeat, one "Speech Evaluation" per evaluator
						key={idx}
						ref={idx === cursor ? cursorRef : null}
						type="button"
						aria-label={`Slide ${idx + 1}: ${label}`}
						aria-current={idx === current ? "true" : undefined}
						onClick={() => onPick(idx)}
						className="flex items-center gap-[1.4vmin] rounded-[1.2vmin] border px-[1.6vmin] py-[1.4vmin] text-left"
						style={{
							borderColor: idx === cursor ? GOLD : "rgba(255,255,255,.18)",
							background:
								idx === cursor
									? "rgba(255,255,255,.14)"
									: "rgba(255,255,255,.06)",
						}}
					>
						<span
							className="shrink-0 rounded-[0.8vmin] px-[1.1vmin] py-[0.3vmin] text-[1.6vmin] font-bold tabular-nums"
							style={{
								background: idx === current ? MAROON : "rgba(255,255,255,.12)",
							}}
						>
							{idx + 1}
						</span>
						<span className="min-w-0 text-[1.9vmin] font-semibold leading-tight">
							{label}
						</span>
					</button>
				))}
			</div>
		</div>
	);
}

/** Scale the body to fit its box when content would otherwise overflow the fixed
 *  16:9 frame (guard for long outliers: definitions, reminders, big rosters).
 *  Uses transform (layout-independent) so measurement is on the natural size and
 *  the shrink actually cascades — unlike a font-size change, which cqw ignores. */
function useFitTransform(deps: unknown[]) {
	const outer = useRef<HTMLDivElement>(null);
	const inner = useRef<HTMLDivElement>(null);
	useLayoutEffect(() => {
		const o = outer.current;
		const n = inner.current;
		if (!o || !n) return;
		n.style.transform = "none";
		const sw = n.scrollWidth;
		const sh = n.scrollHeight;
		if (!sw || !sh) return;
		// The CONTENT box, not `clientHeight` alone: that includes the padding,
		// and scaling to it left an overlong body clipped by the footer (#767).
		const cs = getComputedStyle(o);
		const k = fitScale(
			{
				clientWidth: o.clientWidth,
				clientHeight: o.clientHeight,
				paddingTop: Number.parseFloat(cs.paddingTop),
				paddingRight: Number.parseFloat(cs.paddingRight),
				paddingBottom: Number.parseFloat(cs.paddingBottom),
				paddingLeft: Number.parseFloat(cs.paddingLeft),
			},
			{ width: sw, height: sh },
		);
		n.style.transform = k < 1 ? `scale(${k})` : "none";
		// biome-ignore lint/correctness/useExhaustiveDependencies: deps drive re-measure per slide
	}, deps);
	return { outer, inner };
}

/** The QR's encode size, in px, for the vote QR and the feedback plate. The
 *  vote QR's DISPLAY size is `VOTE_QR_CQW`; the feedback plate shows it as is. */
const PRESENT_QR_PX = 220;

/** The vote slide's QR edge, in container units so it keeps its share of the
 *  frame on a projector as on a laptop — 220px was 27% of an 800px pane and
 *  11% of a 1920px projector. 16 leaves the text column the room a long head
 *  and a long name need. */
const VOTE_QR_CQW = 16;

/** The ballots-in count's size and its caption's width cap, in container
 *  units. Tailwind classes cannot take these, so they are style props. The
 *  count must stay several times the caption (the maintainer: "the count is
 *  tiny"); `vote-slide-geometry.test.tsx` pins the ratio. */
const VOTE_COUNT_CQW = 9;
const VOTE_CAPTION_MAX_CQW = 14;

/** The vote slide's bare participation count (#510), number and words apart. */
type VoteCount = { count: number; caption: string };

/** What a vote slide renders beside its body: the ballot link and the count. */
type VotePlate = { ballotUrl: string } & VoteCount;

/**
 * The "leave a note" invitation (#1282): a white plate like the vote QR's, at
 * the code's own 220px, with the ask above it and the reassurance below. The
 * caller renders it only for a non-empty URL.
 */
function FeedbackInvite({ url }: { url: string }) {
	return (
		<div className="flex flex-col items-center gap-[1cqw] text-center">
			<p className="text-[2.2cqw] font-semibold">
				Leave a note for today's role-takers
			</p>
			<div
				className="rounded-[1.2cqw] bg-white p-[1.2cqw]"
				data-testid="feedback-qr"
			>
				<QRCodeSVG value={url} size={PRESENT_QR_PX} marginSize={0} />
			</div>
			<p className="text-[1.7cqw] opacity-70">Anonymous · takes 30 seconds</p>
		</div>
	);
}

/**
 * A vote slide's body (#510): the instructions and nominees on the left, read
 * left-aligned at a step smaller than a centered slide's so a long head such
 * as "Please Vote for Best Table Topics Speaker:" holds two lines rather than
 * four; on the right the QR, and beside it the ballots-in count set large
 * enough to read from the back of the room.
 */
function VotePanel({
	body,
	vote,
}: {
	body: Extract<SlideLayout, { chrome: "content" }>["body"];
	vote: VotePlate;
}) {
	return (
		<div className="flex items-center gap-[4cqw]">
			<div className="min-w-0 flex-1">
				<BodyView body={body} variant="voteColumn" />
			</div>
			<div className="flex shrink-0 items-center gap-[2.4cqw]">
				{/* White padded — NOT decoration. This chrome's own background
				    (`GROUND`, off-white) already gives the QR's black modules
				    contrast, but the room around a projector is dark for
				    exactly the vote beat this slide is for, and the exported
				    .pptx or a phone's camera under low ambient light shouldn't
				    have to rely on a screen calibrating `#f3f4f4` as "light
				    enough" — pure white is the one background guaranteed to
				    scan, the same reasoning the guest-book QR (VP Membership)
				    already pins its own paper to. */}
				<div
					className="rounded-[1.4cqw] bg-white p-[1.4cqw] shadow-sm"
					// Test hook only (#510 review finding 1) — nothing else on a
					// vote slide identifies the QR's own plate uniquely: the top
					// chrome cluster already renders an unrelated `<svg>` icon
					// (the .pptx download button), so a bare `svg` query cannot
					// tell "the QR rendered" from "some icon rendered".
					data-testid="vote-qr"
				>
					{/* `ballotUrl` is `""` for one render on mount, before the
					    present route's origin effect fires (#510) — an empty
					    value QR-encodes without error but scans to nothing, so
					    it's withheld rather than shown and immediately swapped. */}
					{vote.ballotUrl ? (
						<QRCodeSVG
							value={vote.ballotUrl}
							size={PRESENT_QR_PX}
							marginSize={0}
							style={{ width: cqw(VOTE_QR_CQW), height: cqw(VOTE_QR_CQW) }}
						/>
					) : (
						<div
							style={{ width: cqw(VOTE_QR_CQW), height: cqw(VOTE_QR_CQW) }}
						/>
					)}
				</div>
				<div className="flex flex-col">
					<p className="whitespace-nowrap text-[2.6cqw] font-bold leading-tight">
						Scan to vote
					</p>
					<div
						className="mt-[1.4cqw] mb-[1.4cqw] h-[0.4cqw] w-[4cqw] rounded"
						style={{ background: MAROON }}
					/>
					{/* A BARE COUNT. Never per-candidate numbers on the projector
					    (#510) — see `MeetingPresent`'s own comment on `participation`. */}
					<p data-testid="vote-count" className="leading-none">
						<span
							className="block font-bold tabular-nums"
							style={{ color: NAVY, fontSize: cqw(VOTE_COUNT_CQW) }}
						>
							{vote.count}
						</span>{" "}
						<span
							className="mt-[0.8cqw] block text-[2cqw] leading-snug"
							style={{ color: MUTED, maxWidth: cqw(VOTE_CAPTION_MAX_CQW) }}
						>
							{vote.caption}
						</span>
					</p>
				</div>
			</div>
		</div>
	);
}

function Splash({
	layout,
	feedbackUrl,
}: {
	layout: Extract<SlideLayout, { chrome: "splash" }>;
	/** Non-null only on a Thank-You splash that carries the invitation. */
	feedbackUrl: string | null;
}) {
	const dark = layout.tone === "dark";
	// #725: the club's mark REPLACES the word — the two never stack. Decided from
	// the image that actually LOADED, not from the URL: a logo the browser cannot
	// fetch must fall back to the word rather than leave the splash with neither,
	// and `ClubLogo` carries no error handling of its own (it is shared with the
	// print surfaces, where a broken image is a gap rather than a wrong word).
	//
	// A plain boolean, and nothing resets it, because nothing has to. `Splash`
	// and `ContentSlide` are sibling branches of one ternary above, so React
	// unmounts this component the moment any content slide renders and the state
	// goes with it — a presenter stepping from the opening splash to the closing
	// one crosses at least one content slide in every deck the builder produces.
	// The only decks where the two splashes are adjacent carry the SAME
	// `logoUrl` on both, so a URL-keyed version would fall back there too; the
	// keying would be machinery with no case that distinguishes it.
	const [logoFailed, setLogoFailed] = useState(false);
	const logoUrl = layout.logoUrl;
	const showLogo = logoUrl != null && !logoFailed;
	return (
		<div
			className="relative flex h-full w-full flex-col items-center justify-center px-[8cqw] text-center"
			style={
				dark
					? {
							background: `linear-gradient(180deg, ${NAVY_GRADIENT_TOP} 0%, ${NAVY_GRADIENT_BOTTOM} 100%)`,
							color: "#eaf1f6",
						}
					: { background: GROUND, color: INK }
			}
		>
			{/* The club's OWN uploaded logo, standing where the program name used to
			    and at the size that headroom buys (#725). Sized in cqw like
			    everything else on a slide, so it scales with whatever this is
			    projected onto, and bounded in BOTH dimensions because a club
			    uploads whatever it has.

			    `display: contents` on the wrapper so the plate stays a direct flex
			    child of the column and the layout is what it would be without it;
			    the wrapper exists only to catch the image's `error`, which does not
			    bubble natively but does reach an ancestor handler through React's
			    own dispatch. */}
			{showLogo && (
				<span
					style={{ display: "contents" }}
					onError={() => setLogoFailed(true)}
				>
					<ClubLogo
						logoUrl={logoUrl}
						height={cqw(SPLASH_LOGO_HEIGHT_PCT)}
						maxWidth={cqw(SPLASH_LOGO_MAX_WIDTH_PCT)}
					/>
				</span>
			)}
			{/* Nominative word use, not the official wordmark image (ADR-0024).
			    Renders only when no logo is on the slide, which is what makes a
			    club WITHOUT one — and a club whose logo failed to load — get the
			    splash exactly as it has always been. */}
			{!showLogo && (
				<div
					className="font-display font-semibold tracking-[-0.01em]"
					style={{ fontSize: "6cqw", color: dark ? "#ffffff" : NAVY }}
				>
					Toastmasters
				</div>
			)}
			{/* The width is shared with the `.pptx` (#725): the two renderers each
			    carried their own number and disagreed, 58% here against 45% there,
			    so "the logo is no wider than the rule" was true on screen and
			    false in the downloaded deck. */}
			<div
				className="my-[3.4cqw] h-px"
				style={{
					width: cqw(SPLASH_RULE_WIDTH_PCT),
					background: dark ? "rgba(255,255,255,.55)" : NAVY,
				}}
			/>
			<div
				className="text-[6.4cqw] font-bold leading-tight text-balance"
				style={{ color: dark ? GOLD : INK }}
			>
				{layout.headline}
			</div>
			<div className="mt-[2.6cqw] flex flex-col gap-[0.7cqw]">
				{layout.sub.map((l, idx) => (
					// biome-ignore lint/suspicious/noArrayIndexKey: sub lines have no stable id and can repeat (e.g. two spacers)
					<LineView key={idx} line={l} splash />
				))}
			</div>
			{feedbackUrl ? (
				<div className="absolute right-[3cqw] bottom-[3cqw]">
					<FeedbackInvite url={feedbackUrl} />
				</div>
			) : null}
		</div>
	);
}

export function ContentSlide({
	layout,
	clubName,
	date,
	vote,
	feedbackUrl,
	reveal,
}: {
	layout: Extract<SlideLayout, { chrome: "content" }>;
	clubName: string;
	date: string;
	/** Non-null only on the three vote slides (#510). `null` renders the body
	 *  exactly as every other content slide always has. */
	vote: VotePlate | null;
	/** Non-null only on the General Evaluation slide (#1282). */
	feedbackUrl: string | null;
	/** Non-null only on the awards slide while its drum-roll reveal is active
	 *  (#1654); replaces the numbered list as the body. */
	reveal: { entries: RevealEntry[]; step: number } | null;
}) {
	const { outer, inner } = useFitTransform([layout, reveal?.step]);
	return (
		<div
			className="flex h-full w-full flex-col"
			style={{ background: GROUND, color: INK }}
		>
			{/* Inset and header gap come from `#/lib/slide-spacing` (#359), shared
			    with the .pptx export so the two cannot drift apart again — they
			    already had, in the same direction, which is why a body indented
			    past its own rule never looked like a bug. */}
			<header
				style={{
					paddingLeft: cqw(SLIDE_INSET_PCT),
					paddingRight: cqw(SLIDE_INSET_PCT),
					paddingTop: cqw(SLIDE_HEADER_TOP_PCT),
				}}
			>
				<div className="text-[3.9cqw] font-bold leading-tight">
					{layout.header}
				</div>
				<div
					className="mt-[1.5cqw] h-[0.7cqw] w-[8cqw] rounded"
					style={{ background: MAROON }}
				/>
			</header>
			<div
				ref={outer}
				className="flex min-h-0 flex-1 flex-col justify-center overflow-hidden"
				style={{
					paddingLeft: cqw(SLIDE_INSET_PCT),
					paddingRight: cqw(SLIDE_INSET_PCT),
					// The gap under the rule is this box's TOP padding — the header
					// element above ends at the rule.
					paddingTop: cqw(SLIDE_HEADER_GAP_PCT),
					// With the (V) key below, the bottom padding moves to the key's own
					// row, so this box ends where the key begins: `fitScale` then divides
					// by the room the body really has, and a crowded slide shrinks rather
					// than running into the key or the footer (#1164).
					paddingBottom: layout.body.legend ? 0 : cqw(SLIDE_BODY_BOTTOM_PCT),
				}}
			>
				<div ref={inner} className="w-full">
					{vote ? (
						<VotePanel body={layout.body} vote={vote} />
					) : feedbackUrl ? (
						<div className="flex items-center gap-[4cqw]">
							<div className="flex-1">
								<BodyView body={layout.body} />
							</div>
							<FeedbackInvite url={feedbackUrl} />
						</div>
					) : reveal ? (
						<AwardReveal entries={reveal.entries} step={reveal.step} />
					) : (
						<BodyView body={layout.body} />
					)}
				</div>
			</div>
			{/* The (V) key (#1164): one muted line directly above the footer, below any
			    note or detail. A sibling of the measured body box, so the body is fitted
			    to the space left above it. Null on a slide with no (V), which then
			    renders exactly as it did. */}
			{layout.body.legend ? (
				<div
					data-visiting-legend=""
					className="shrink-0 text-[1.7cqw] leading-snug"
					style={{
						color: MUTED,
						paddingLeft: cqw(SLIDE_INSET_PCT),
						paddingRight: cqw(SLIDE_INSET_PCT),
						paddingTop: cqw(1),
						paddingBottom: cqw(SLIDE_BODY_BOTTOM_PCT),
					}}
				>
					{layout.body.legend}
				</div>
			) : null}
			{/* The footer's height and side inset come from the same module the
			    header and body read (#724). It used to carry its own `h-[8.5cqw]`
			    and `px-[5cqw]`, matching the .pptx's own two literals and matching
			    nothing on its own slide — the "GavelUp" mark stood 3% of frame
			    width inside the body text above it. Tailwind arbitrary values
			    cannot take a runtime constant, so these are style props like the
			    header's, not classes. */}
			<footer
				className="flex flex-col justify-center gap-[0.7cqw]"
				style={{
					background: NAVY,
					height: cqw(SLIDE_FOOTER_HEIGHT_PCT),
					paddingLeft: cqw(SLIDE_INSET_PCT),
					paddingRight: cqw(SLIDE_INSET_PCT),
				}}
			>
				<div className="flex items-center justify-between">
					{/* GavelUp origin mark on deck chrome (ADR-0024). */}
					<div
						className="font-display font-semibold text-white"
						style={{ fontSize: "2.8cqw" }}
					>
						GavelUp
					</div>
					<div className="text-right leading-tight text-white">
						<div className="text-[2.4cqw] font-bold">{clubName}</div>
						<div className="text-[2cqw] opacity-90">{date}</div>
					</div>
				</div>
				<p className="text-center text-[1.05cqw] leading-tight text-white">
					{TOASTMASTERS_DISCLAIMER}
				</p>
			</footer>
		</div>
	);
}

/**
 * The awards slide's presenter-paced reveal (#1654): "Best Table Topics is…",
 * then a pulsing drum roll, then the name in gold. Drawn on a navy panel because
 * GOLD does not read on the deck's light ground. The pulse is a Tailwind
 * `animate-pulse`, which the global reduced-motion block already neutralises.
 */
function AwardReveal({
	entries,
	step,
}: {
	entries: RevealEntry[];
	step: number;
}) {
	const view = stepView(step, entries);
	return (
		<div
			data-testid="award-reveal"
			className="flex min-h-[26cqw] flex-col items-center justify-center rounded-[1.6cqw] px-[4cqw] py-[3cqw] text-center text-white"
			style={{ background: NAVY }}
		>
			{view.kind === "intro" ? (
				<p className="text-[5.4cqw] font-bold leading-tight">
					And the winners are…
				</p>
			) : (
				<>
					<p className="text-[4.4cqw] font-bold leading-tight">
						{`${view.entry.label} is…`}
						{view.phase === "drum" ? (
							<span className="ml-[1cqw] animate-pulse">
								<span aria-hidden>🥁</span> drum roll…
							</span>
						) : null}
					</p>
					{view.phase === "name" ? (
						<p
							className="mt-[2.4cqw] break-words text-[8.6cqw] font-bold leading-tight"
							style={{ color: GOLD }}
						>
							{view.entry.name}
						</p>
					) : null}
				</>
			)}
		</div>
	);
}

function BodyView({
	body,
	variant = "centered",
}: {
	body: Extract<SlideLayout, { chrome: "content" }>["body"];
	/** `"voteColumn"` sets a centered body flush left at a step smaller: the
	 *  vote slide's left column, beside the QR. Other forms ignore it. */
	variant?: LineVariant;
}) {
	const column = variant === "voteColumn";
	// The next meeting's line-up (#932). Its own module so a real browser can lay
	// out the exact markup — see `NextMeetingBodyView`.
	if (body.form === "roster") return <NextMeetingBodyView body={body} />;
	if (body.form === "word") {
		return (
			<div className="text-center">
				<div className="text-[8.6cqw] leading-none">{body.word}</div>
				{body.definition ? (
					<div
						className="mt-[4cqw] text-[2.9cqw] leading-snug"
						style={{ color: MUTED }}
					>
						{body.definition}
					</div>
				) : null}
				{body.example ? (
					<div
						className="mt-[3.4cqw] text-[2.9cqw] italic leading-snug"
						style={{ color: MUTED }}
					>
						{`“${body.example}”`}
					</div>
				) : null}
				{body.presenter ? (
					<div
						className="mt-[3.4cqw] text-[2.2cqw] leading-snug"
						style={{ color: MUTED }}
					>
						{body.presenter}
					</div>
				) : null}
			</div>
		);
	}
	if (body.form === "bullets") {
		return (
			<div className="flex flex-col gap-[3cqw]">
				{bulletRows(body).map((row, idx) => (
					<div
						// biome-ignore lint/suspicious/noArrayIndexKey: bullet items have no stable id and can repeat
						key={idx}
						className="flex gap-[1.6cqw] text-[4.3cqw] font-bold leading-tight"
					>
						<span>•</span>
						{row.kind === "signals" ? (
							<SignalsLine marks={row.marks} />
						) : (
							<span>{row.text}</span>
						)}
					</div>
				))}
				{body.link ? (
					<div className="flex gap-[1.6cqw] text-[4.3cqw] font-bold leading-tight">
						<span>•</span>
						<span>
							Link:{" "}
							<a
								href={body.link}
								target="_blank"
								rel="noreferrer noopener"
								// relative z-30 lifts the link above the invisible prev/next
								// nav click-zones (z-10) so it stays clickable during projection.
								className="relative z-30 underline"
								style={{ color: NAVY }}
							>
								Presentation
							</a>
						</span>
					</div>
				) : null}
				{body.note ? (
					// Pulled up under the last bullet and indented past its marker, so
					// the note reads as belonging to that line rather than floating as
					// a fifth item (#355).
					<div
						className="-mt-[1.6cqw] pl-[3.4cqw] text-[2.5cqw] leading-snug"
						style={{ color: MUTED }}
					>
						{body.note}
					</div>
				) : null}
				{body.detail.length > 0 ? (
					// The Table Topics notes (#880): one div per line so a line break
					// typed in the editor survives, and an empty div of one line's
					// height for a gap. Smaller than the bullets because it can run to
					// a dozen lines; `useFitTransform` shrinks the rest.
					<div className="flex flex-col text-[3cqw] font-semibold leading-snug">
						{body.detail.map((t, idx) =>
							t ? (
								// biome-ignore lint/suspicious/noArrayIndexKey: lines have no stable id and can repeat
								<div key={idx}>{t}</div>
							) : (
								// biome-ignore lint/suspicious/noArrayIndexKey: lines have no stable id and can repeat
								<div key={idx} className="h-[1.6cqw]" />
							),
						)}
					</div>
				) : null}
			</div>
		);
	}
	if (body.form === "numbered") {
		return (
			<div className="flex flex-col gap-[3cqw]">
				{body.items.map((t, idx) => (
					<div
						// biome-ignore lint/suspicious/noArrayIndexKey: numbered items have no stable id and can repeat
						key={idx}
						className="flex gap-[2cqw] text-[5cqw] font-bold leading-tight"
					>
						<span className="tabular-nums">{idx + 1}.</span>
						<span>{t}</span>
					</div>
				))}
			</div>
		);
	}
	return (
		<div
			className={
				column
					? "flex flex-col items-start gap-[1.6cqw] text-left"
					: "flex flex-col items-center gap-[2.6cqw] text-center"
			}
		>
			{body.lines.map((l, idx) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: lines have no stable id and can repeat (e.g. two spacers)
				<LineView key={idx} line={l} variant={variant} />
			))}
		</div>
	);
}

/** How a centered body's lines lay out: the default, or the vote slide's
 *  narrower, left-aligned column beside its QR. */
type LineVariant = "centered" | "voteColumn";

function LineView({
	line,
	splash,
	variant = "centered",
}: {
	line: Line;
	splash?: boolean;
	/** `"voteColumn"`: one step smaller for a head and a name, and a name's
	 *  wrapped lines hang under its bullet. */
	variant?: LineVariant;
}) {
	const compact = variant === "voteColumn";
	if (line.role === "spacer") return <div className="h-[2.4cqw]" />;
	if (line.role === "name")
		return compact ? (
			<div className="flex gap-[1.2cqw] text-[3.4cqw] font-bold leading-tight">
				<span aria-hidden>•</span>
				<span className="min-w-0">{line.text}</span>
			</div>
		) : (
			<div className="text-[4.2cqw] font-bold leading-tight">{`•  ${line.text}`}</div>
		);
	if (line.role === "muted")
		return (
			<div
				className="text-[2.5cqw] leading-snug"
				style={splash ? undefined : { color: MUTED }}
			>
				{line.text}
			</div>
		);
	if (line.role === "strong")
		return (
			<div className="text-[2.8cqw] font-semibold leading-tight">
				{line.text}
			</div>
		);
	return (
		<div
			className={`${compact ? "text-[3.8cqw]" : "text-[5cqw]"} font-bold leading-tight text-balance`}
		>
			{line.text}
		</div>
	);
}

/** The timed beat's marks, one coloured dot before each, in the ink of the
 *  rest of the slide so the words keep their contrast on every ground (#1772).
 *  The dot is decoration: the word after it carries the meaning. */
function SignalsLine({ marks }: { marks: SignalMarks }) {
	const items = [
		{ tone: "green", text: `${marks.green} green` },
		{ tone: "yellow", text: `${marks.yellow} yellow` },
		{ tone: "red", text: `${marks.red} red` },
	] as const;
	return (
		<span data-testid="signals-line">
			{items.map((m, i) => (
				// A real space between marks, so a copied or read-aloud line does
				// not run "green" into the next "5:00"; the margin is the extra gap.
				<Fragment key={m.tone}>
					{i > 0 ? " " : null}
					<span className={i > 0 ? "ml-[1.6cqw]" : undefined}>
						<SignalDot tone={m.tone} /> {m.text}
					</span>
				</Fragment>
			))}
		</span>
	);
}
