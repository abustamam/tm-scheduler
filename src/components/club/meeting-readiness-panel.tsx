import { Link } from "@tanstack/react-router";
import {
	Circle,
	CircleCheck,
	MessageCircle,
	MessageSquareText,
	Presentation,
	Share2,
} from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { droppedAt } from "#/components/club/cover-chip";
import { Button } from "#/components/ui/button";
import { buildCoverCall, coverLink } from "#/lib/cover";
import type { MeetingReadiness, ReadinessGap } from "#/lib/meeting-readiness";
import { buildNudge, toastmasterScriptUrl } from "#/lib/nudge";
import { detectPlatform } from "#/lib/platform";
import { isIos, smsHref } from "#/lib/preferred-contact";
import { roleGuideHref } from "#/lib/role-duties";
import type { FirstTimeRoleHolder } from "#/server/first-time-toastmaster-logic";

/** How many gaps a row names before it says "+N more". The data never truncates. */
const MAX_GAPS_SHOWN = 3;

/** "a Timer" / "an Evaluator": a leading vowel takes "an". */
const withArticle = (label: string): string =>
	`${/^[aeiou]/i.test(label) ? "an" : "a"} ${label}`;

/** "Speaker 2 (Pat)", or "Ah-Counter (open)" when nobody holds the slot. */
const gapText = (gap: ReadinessGap): string =>
	`${gap.slotLabel} (${gap.holderName ?? "open"})`;

/** "Open: Sam dropped it Tue 9:14pm" / "Sam is finding cover". */
function coverNote(
	cover: NonNullable<ReadinessGap["cover"]>,
	timezone: string,
): string {
	return cover.status === "dropped"
		? `Open: ${cover.releasedName} dropped it ${droppedAt(new Date(cover.releasedAt), timezone)}`
		: `${cover.releasedName} is finding cover`;
}

/**
 * The officer's own group call (#1441): the share sheet on a phone (a browser
 * with `navigator.share` AND a coarse pointer; desktop Safari/Chrome also have
 * `share`, but there the button says "Copy"), the clipboard otherwise. A person
 * sends it; nothing here does.
 */
async function shareCoverCall(
	text: string,
	copiedMessage = "Copied. Paste it to the group.",
): Promise<void> {
	try {
		const onPhone =
			typeof navigator.share === "function" &&
			typeof window.matchMedia === "function" &&
			window.matchMedia("(pointer: coarse)").matches;
		if (onPhone) {
			await navigator.share({ text });
			return;
		}
		await navigator.clipboard.writeText(text);
		toast.success(copiedMessage);
	} catch (err) {
		// Closing the share sheet is a choice, not a failure.
		if (err instanceof DOMException && err.name === "AbortError") return;
		toast.error("Couldn't copy. Your browser blocked clipboard access");
	}
}

/**
 * One line of the first-time list (#1481, #1679): "Sam · Timer", with a drafted
 * note to send them. The Toastmaster's draft is the script one; every other
 * role's names the role and links its guide. Copied, or opened in WhatsApp when
 * the member has a phone; a person sends it, nothing here does (ADR-0028).
 */
function FirstTimeRoleRow({
	holder,
	clubId,
	meetingId,
	meetingDate,
}: {
	holder: FirstTimeRoleHolder;
	clubId: string;
	meetingId: string;
	meetingDate: string;
}) {
	// Same hydration rule as `NudgeButtons`: the server pass cannot know the
	// platform, so detection waits for the first client render.
	const [mounted, setMounted] = useState(false);
	useEffect(() => setMounted(true), []);
	const origin = mounted ? window.location.origin : "";
	const platform = mounted ? detectPlatform(navigator) : "mobile";
	// iOS needs its own `sms:` body separator, as in `NudgeButtons`.
	const ios = mounted && isIos(navigator);
	const guidePath = roleGuideHref(
		{ roleName: holder.roleName, roleKey: holder.roleKey },
		{ clubId, meetingId },
	);
	const draft = holder.isToastmaster
		? buildNudge({
				mode: "firstTimeToastmaster",
				name: holder.name,
				preferredName: holder.preferredName,
				phone: holder.phone,
				meetingDate,
				scriptUrl: toastmasterScriptUrl(origin, { clubId, meetingId }),
				platform,
			})
		: buildNudge({
				mode: "firstTimeRole",
				name: holder.name,
				preferredName: holder.preferredName,
				phone: holder.phone,
				meetingDate,
				roleName: holder.roleName,
				isSpeaker: holder.isSpeaker,
				guideUrl: guidePath ? `${origin}${guidePath}` : null,
				platform,
			});
	const smsUrl = smsHref(holder.phone, ios ? "ios" : platform, draft.message);
	return (
		<li
			data-testid="first-time-role-row"
			className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 text-sm"
		>
			<p className="min-w-0 break-words">
				{holder.preferredName} &middot;{" "}
				{holder.isSpeaker ? "first speech here" : holder.roleName}
			</p>
			{draft.whatsappUrl ? (
				<div className="flex flex-wrap items-center gap-2">
					{/* SMS first, then WhatsApp (#1758): this surface does not load the
					    holder's preferred contact, so it always offers both. */}
					{smsUrl ? (
						<Button asChild variant="outline" size="sm">
							<a href={smsUrl}>
								<MessageSquareText className="size-4" aria-hidden />
								Text {holder.preferredName}
							</a>
						</Button>
					) : null}
					<Button asChild variant="outline" size="sm">
						<a
							href={draft.whatsappUrl}
							target="_blank"
							rel="noopener noreferrer"
						>
							<MessageCircle className="size-4" aria-hidden />
							WhatsApp {holder.preferredName}
						</a>
					</Button>
				</div>
			) : (
				<Button
					type="button"
					variant="outline"
					size="sm"
					onClick={() =>
						shareCoverCall(
							draft.message,
							`Copied. Send it to ${holder.preferredName}.`,
						)
					}
				>
					<Share2 className="size-4" aria-hidden />
					Note to {holder.preferredName}
				</Button>
			)}
		</li>
	);
}

/**
 * "Is this meeting ready?" in one card (#963), for club admins and that
 * meeting's Toastmaster of the Day.
 *
 * READ-ONLY, on purpose. It names who is behind and sends nothing and writes
 * nothing: asking a person is the reader's own move, from the agenda directly
 * below, which keeps its nudge drafts unchanged. The one button is a role a
 * member handed back (#1441): it DRAFTS the group call for the officer to send.
 * That is `.out-of-scope/automatic-open-role-nudges.md` and ADR-0028 (humans
 * send every message) applied to a panel that could otherwise grow a "remind
 * them" button.
 *
 * The deck gets a link and no line of its own: the projected deck is built from
 * the same meeting data (a blank theme or Word of the Day drops its slide), so
 * "deck ready" IS the theme, Word of the Day and speech-detail rows above.
 *
 * The component is handed its answer and decides nothing about WHO sees it; the
 * route gates it with `canSeeMeetingReadiness` / `showsMeetingReadiness`.
 */
/**
 * Who the viewer may see in the first-time list (#1679, #1686): an officer
 * outside preview, or this meeting's Toastmaster; never an entry about
 * themselves. The Toastmaster's rows carry no phone, so their
 * "Note to" action is copy-only. The server already strips the phone for a
 * non-officer Toastmaster; the strip here covers an officer who is the
 * Toastmaster previewing as a member, whose payload still has it. The ONE
 * place that rule lives; the panel and the roles-list marker both read it, and
 * `first-time-route-wiring.guard.test.ts` pins that the route goes through it.
 */
export function visibleFirstTimeHolders(
	holders: FirstTimeRoleHolder[] | null,
	isOfficer: boolean,
	viewerMemberId: string | null,
	isTmod = false,
): FirstTimeRoleHolder[] {
	if (!holders || !(isOfficer || isTmod)) return [];
	const others = holders.filter((h) => h.memberId !== viewerMemberId);
	return isOfficer ? others : others.map((h) => ({ ...h, phone: null }));
}

/** The slots the roles list marks "1st time": `undefined` unless an officer. */
export function firstTimeSlotIdsFor(
	holders: FirstTimeRoleHolder[] | null,
	isOfficer: boolean,
	viewerMemberId: string | null,
): Set<string> | undefined {
	return isOfficer
		? new Set(
				visibleFirstTimeHolders(holders, isOfficer, viewerMemberId).flatMap(
					(h) => h.slotIds,
				),
			)
		: undefined;
}

/** The same marker for this meeting's Toastmaster (#1686): `undefined` unless one. */
export function firstTimeSlotIdsForTmod(
	holders: FirstTimeRoleHolder[] | null,
	isTmod: boolean,
	viewerMemberId: string | null,
): Set<string> | undefined {
	return isTmod
		? new Set(
				visibleFirstTimeHolders(holders, false, viewerMemberId, true).flatMap(
					(h) => h.slotIds,
				),
			)
		: undefined;
}

export function MeetingReadinessPanel({
	readiness,
	clubId,
	meetingId,
	timezone,
	firstTime,
}: {
	readiness: MeetingReadiness;
	/** The club slug the route links with. */
	clubId: string;
	/** The meeting key the route links with (`urlKey`), not necessarily the uuid. */
	meetingId: string;
	/** The club's zone, for the "dropped it Tue 9:14pm" note. */
	timezone: string;
	/** The first-time list's inputs (#1481, #1679). The payload carries
	 *  `holders` for officers and this meeting's Toastmaster, and this
	 *  component re-checks who is looking. */
	firstTime?: {
		holders: FirstTimeRoleHolder[] | null;
		/** An admin outside preview: sees contact fields on the list. */
		isOfficer: boolean;
		/** This meeting's Toastmaster (#1686): sees the list too, copy-only and
		 *  without their own entry. Optional, defaults to false (fail closed). */
		isTmod?: boolean;
		/** The viewer's own member id; an officer who IS the first-timer does not
		 *  see the note about themselves. */
		viewerMemberId: string | null;
		/** The meeting's date as a draft reads it (`footerDate`). */
		meetingDate: string;
	};
}) {
	const firstTimeRows = firstTime
		? visibleFirstTimeHolders(
				firstTime.holders,
				firstTime.isOfficer,
				firstTime.viewerMemberId,
				firstTime.isTmod ?? false,
			)
		: [];
	const firstTimeNote =
		firstTime && firstTimeRows.length > 0 ? (
			<div data-testid="first-time-roles-note" className="space-y-1.5">
				<p className="text-sm font-semibold">First time in a role</p>
				<ul className="space-y-1.5">
					{firstTimeRows.map((h) => (
						<FirstTimeRoleRow
							key={`${h.memberId}|${h.roleIdentity}`}
							holder={h}
							clubId={clubId}
							meetingId={meetingId}
							meetingDate={firstTime.meetingDate}
						/>
					))}
				</ul>
			</div>
		) : null;
	// Built the way `MeetingToolbar`'s Present link is: the same route, the same
	// params (the route's club slug and URL meeting key) and a new tab, so the
	// meeting page stays where the reader left it. Nothing ties the two call
	// sites together, so a change to one is a change to look for in the other.
	const deckLink = (
		<Link
			to="/club/$clubId/meeting/$meetingId/present"
			params={{ clubId, meetingId }}
			target="_blank"
			rel="noopener noreferrer"
			className="inline-flex items-center gap-1.5 text-sm"
		>
			<Presentation className="size-4" aria-hidden />
			Preview the deck
		</Link>
	);

	if (readiness.ready) {
		return (
			<section
				aria-label="Meeting readiness"
				data-testid="meeting-readiness-panel"
				className="space-y-2 rounded-lg border bg-card px-4 py-3"
			>
				<div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
					<p className="flex min-w-0 items-center gap-2 text-sm font-semibold">
						<CircleCheck className="size-4 shrink-0 text-success" aria-hidden />
						Everything's set for this meeting
					</p>
					{deckLink}
				</div>
				{firstTimeNote}
			</section>
		);
	}

	return (
		<section
			aria-labelledby="meeting-readiness-title"
			data-testid="meeting-readiness-panel"
			className="space-y-3 rounded-lg border bg-card px-4 py-3"
		>
			<h2 id="meeting-readiness-title" className="text-sm font-semibold">
				Before the meeting
			</h2>
			<ul className="space-y-2">
				{readiness.items.map((item) => {
					const shown = item.gaps.slice(0, MAX_GAPS_SHOWN);
					const more = item.gaps.length - shown.length;
					return (
						<li
							key={item.id}
							data-testid={`readiness-item-${item.id}`}
							data-done={item.done}
							className="flex items-start gap-2 text-sm"
						>
							{item.done ? (
								<CircleCheck
									className="mt-0.5 size-4 shrink-0 text-success"
									aria-hidden
								/>
							) : (
								<Circle
									className="mt-0.5 size-4 shrink-0 text-muted-foreground"
									aria-hidden
								/>
							)}
							<div className="min-w-0 flex-1 break-words">
								<span className="font-semibold">{item.label}</span>{" "}
								<span className="text-muted-foreground tabular-nums">
									{item.doneCount}/{item.total}
								</span>
								<span className="sr-only">
									{item.done ? ", done" : ", not done"}
								</span>
								{shown
									.filter(
										(
											gap,
										): gap is ReadinessGap & {
											cover: NonNullable<ReadinessGap["cover"]>;
										} => Boolean(gap.cover),
									)
									.map((gap) => {
										const cover = gap.cover;
										return (
											<div
												key={gap.slotId}
												data-testid={`readiness-cover-${gap.slotId}`}
												className="mt-1.5 space-y-1.5"
											>
												<p className="text-xs">
													<span className="font-semibold">{gap.slotLabel}</span>{" "}
													<span className="text-warning-foreground">
														{coverNote(cover, timezone)}
													</span>
												</p>
												<Button
													type="button"
													variant="outline"
													size="sm"
													onClick={() =>
														shareCoverCall(
															buildCoverCall({
																role: gap.slotLabel,
																when: cover.weekday,
																link: coverLink(
																	window.location.origin,
																	clubId,
																	meetingId,
																	gap.slotId,
																),
															}),
														)
													}
												>
													<Share2 className="size-4" aria-hidden />
													Copy "we need {withArticle(gap.slotLabel)}"
												</Button>
											</div>
										);
									})}
								{shown.some((gap) => !gap.cover) || more > 0 ? (
									<p className="text-muted-foreground text-xs">
										{shown
											.filter((gap) => !gap.cover)
											.map(gapText)
											.join(", ")}
										{more > 0
											? `${shown.some((gap) => !gap.cover) ? ", " : ""}+${more} more`
											: ""}
									</p>
								) : null}
							</div>
						</li>
					);
				})}
			</ul>
			{firstTimeNote}
			{deckLink}
		</section>
	);
}
