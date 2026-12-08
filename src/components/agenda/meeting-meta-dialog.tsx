import { Loader2 } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import {
	archivedCurrentOption,
	type VenueOption,
	VenuePicker,
} from "#/components/club/venue-picker";
import { Button } from "#/components/ui/button";
import {
	Dialog,
	DialogClose,
	DialogContent,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "#/components/ui/dialog";
import { Input } from "#/components/ui/input";
import { Label } from "#/components/ui/label";
import { Textarea } from "#/components/ui/textarea";
import { utcToZonedWallTime } from "#/lib/datetime";
import { normalizePresentationUrl } from "#/lib/presentation-url";
import { PROMO_LIMITS } from "#/lib/promo-template";
import { type getMeeting, updateMeeting } from "#/server/meetings";
import { listClubVenues } from "#/server/venues";
import { meetingUpdateFromForm } from "./meeting-meta-form";

function errMessage(err: unknown) {
	return err instanceof Error ? err.message : "Something went wrong.";
}

/** What a non-empty video-call link that normalizes to null is told (#731).
 *  Names the two shapes that get typed into a link field and are not links —
 *  a placeholder word, and a non-http scheme. */
export const JOIN_URL_ERROR =
	"That doesn't look like a link. Paste the full meeting URL, e.g. https://zoom.us/j/1234567890.";

/**
 * The shared "Edit meeting" dialog — theme, location, Word of the Day + its
 * definition/example, notes, and (admins only) date/time + length. Merged from
 * the authed admin dialog and the public TMOD meta dialog into one component
 * (#302), gated upstream by `viewer.canEditMeetingMeta` and shown with the
 * reschedule fields only when `canReschedule` (admin). A self-serve TMOD
 * (`canReschedule=false`) never sees the date/time or length fields and
 * re-submits the meeting's current wall time unchanged, so the server's
 * meta-only path accepts it as a no-op — reschedule stays admin-only (ADR-0010).
 */
export function MeetingMetaDialog({
	open,
	onOpenChange,
	meeting,
	timezone,
	selfMemberId,
	canReschedule,
	effectiveMeetingNumber = null,
	hasJoinLink = false,
	onSaved,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	meeting: Awaited<ReturnType<typeof getMeeting>>["meeting"];
	timezone: string;
	selfMemberId: string | null;
	canReschedule: boolean;
	/** The meeting's EFFECTIVE number (stored or derived, #358) — shown as the
	 *  placeholder so an admin can see what automatic numbering would produce. */
	effectiveMeetingNumber?: number | null;
	/** Whether the club has stored a link. Only read when the payload withholds
	 *  `joinUrl` (a non-member editor, #1444): it words the field's hint. */
	hasJoinLink?: boolean;
	onSaved: () => void | Promise<void>;
}) {
	const [submitting, setSubmitting] = useState(false);
	const [joinUrlError, setJoinUrlError] = useState<string | null>(null);
	/** #1444, D6. The payload carries no `joinUrl` key for a viewer who may edit
	 *  but is not a member (a roster-picked Toastmaster). The field then starts
	 *  empty WITHOUT meaning "no link", so an untouched field must say nothing
	 *  rather than send a blank, which would clear the stored link. */
	const joinUrlWithheld = !("joinUrl" in meeting);

	/**
	 * #731. The join-link INPUT is uncontrolled, like every other field here, and
	 * that is load-bearing rather than stylistic.
	 *
	 * This component is mounted whenever the viewer may edit meta — see the
	 * meeting route (`club.$clubId.meeting.$meetingId.tsx`) — not when the dialog
	 * opens, so state declared out here
	 * lives for the lifetime of the meeting page. Radix unmounts `DialogContent`'s
	 * children on close, so an uncontrolled input re-reads the row on every open;
	 * a `useState(meeting.joinUrl ?? "")` does not. Since this field is sent on
	 * EVERY save, holding it in state meant a cancelled edit came back and won:
	 * clear the field, press Cancel, reopen, save a theme, and the club's join
	 * link is gone. It also never picked up a link saved by anyone else.
	 *
	 * The error MESSAGE still lives out here, because the submit handler has to be
	 * able to raise it, so it is the one thing that needs resetting by hand.
	 */
	useEffect(() => {
		if (!open) setJoinUrlError(null);
	}, [open]);

	/**
	 * The venues the Venue select offers (#1703): the meeting's club's ACTIVE
	 * venues, read through the meeting so the self-asserted TMOD (no session) gets
	 * them too. Loaded each time the dialog opens. While it loads, or when it
	 * fails, the picker is not rendered and the save sends neither `venueId` nor
	 * `room`, so the stored place is left alone rather than cleared.
	 */
	const [venues, setVenues] = useState<VenueOption[] | null>(null);
	const [venuesFailed, setVenuesFailed] = useState(false);
	useEffect(() => {
		if (!open) {
			setVenues(null);
			setVenuesFailed(false);
			return;
		}
		let cancelled = false;
		listClubVenues({
			data: { clubId: meeting.clubId, meetingId: meeting.id, selfMemberId },
		})
			.then((rows) => {
				if (!cancelled) {
					setVenues(rows.map((v) => ({ id: v.id, label: v.label })));
				}
			})
			.catch(() => {
				if (!cancelled) setVenuesFailed(true);
			});
		return () => {
			cancelled = true;
		};
	}, [open, meeting.clubId, meeting.id, selfMemberId]);

	/** The same validator the server stores through (`normalizePresentationUrl`),
	 *  run here only so a typo is caught before the round trip. Blank is always
	 *  fine — it CLEARS the link, which is a legitimate edit. */
	function checkJoinUrl(value: string): boolean {
		const ok = !value.trim() || normalizePresentationUrl(value) !== null;
		setJoinUrlError(ok ? null : JOIN_URL_ERROR);
		return ok;
	}

	async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
		e.preventDefault();
		const form = new FormData(e.currentTarget);
		const joinUrl = String(form.get("joinUrl") ?? "").trim();
		// Refuse the save rather than silently storing null: the server normalizes
		// "tbd" to null too, so without this the officer's typo would look saved
		// and the link would simply be gone.
		if (!checkJoinUrl(joinUrl)) {
			toast.error(JOIN_URL_ERROR);
			return;
		}
		// Admins pick the date/time from the form. A self-serve TMOD has no such
		// field and says NOTHING about the time (#772): `updateMeeting` is a patch,
		// so an omitted `scheduledAt` leaves the meeting where it is. This used to
		// resubmit the stored wall time, which the writer then compared against a
		// FRESH read — so if an admin moved the meeting while this tab was open,
		// the TMOD's next save was refused as an attempted reschedule and their
		// edit was lost. Sending nothing cannot be read as a move.
		const scheduledAt = canReschedule
			? String(form.get("scheduledAt") ?? "")
			: undefined;
		if (canReschedule && !scheduledAt) {
			toast.error("Date & time is required.");
			return;
		}
		setSubmitting(true);
		try {
			await updateMeeting({
				data: {
					...meetingUpdateFromForm(form, {
						meetingId: meeting.id,
						selfMemberId,
						scheduledAt,
					}),
					// ALWAYS sent, blank included (#731). `updateMeeting` is a PATCH since
					// #772, so omitting the key would LEAVE the stored link alone — which
					// means `""` is the only way this dialog says "clear it", and this
					// dialog is the only surface that can. The always-send is therefore
					// load-bearing in the opposite direction from the one this comment
					// used to give: it is what makes a clear POSSIBLE, not what stops an
					// accidental wipe.
					//
					// Read off the same `form` as everything else.
					// `meetingUpdateFromForm` builds the fields this dialog has always
					// had and does not know about this one; the key is spread last, so
					// it stays correct if that ever changes.
					// Withheld and untouched (#1444): omit the key, so the patch leaves
					// the stored link alone. Typed: sent, through the same gate.
					...(joinUrlWithheld && !joinUrl ? {} : { joinUrl }),
					// The promo note (#931) is admin-only, and the field below renders
					// only for an admin — so it is sent only then. A self-serve TMOD's
					// save must not carry the key at all: the writer refuses it on
					// PRESENCE. Always sent when rendered, blank included, because a
					// blank is how the note is cleared.
					...(canReschedule
						? { promoNote: String(form.get("promoNote") ?? "") }
						: {}),
				},
			});
			toast.success("Meeting updated.");
			await onSaved();
		} catch (err) {
			toast.error(errMessage(err));
		} finally {
			setSubmitting(false);
		}
	}

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Edit meeting</DialogTitle>
				</DialogHeader>
				<form onSubmit={onSubmit} className="space-y-4">
					{canReschedule ? (
						<>
							<div className="space-y-2">
								<Label htmlFor="scheduledAt">Date &amp; time</Label>
								<Input
									id="scheduledAt"
									name="scheduledAt"
									type="datetime-local"
									required
									defaultValue={utcToZonedWallTime(
										new Date(meeting.scheduledAt),
										timezone,
									)}
								/>
							</div>
							<div className="space-y-2">
								<Label htmlFor="lengthMinutes">Length (minutes)</Label>
								<Input
									id="lengthMinutes"
									name="lengthMinutes"
									type="number"
									min={1}
									step={1}
									defaultValue={meeting.lengthMinutes}
								/>
							</div>
							{/* #358 — admin-only, and deliberately pre-filled from the
							    STORED number only: leaving it blank keeps the meeting on
							    automatic numbering instead of freezing today's guess. */}
							<div className="space-y-2">
								<Label htmlFor="meetingNumber">Meeting number</Label>
								<Input
									id="meetingNumber"
									name="meetingNumber"
									type="number"
									min={1}
									step={1}
									defaultValue={meeting.meetingNumber ?? ""}
									placeholder={
										effectiveMeetingNumber != null
											? String(effectiveMeetingNumber)
											: undefined
									}
								/>
								<p className="text-muted-foreground text-xs">
									{effectiveMeetingNumber != null &&
									meeting.meetingNumber == null
										? `Leave blank to number automatically — this is currently meeting #${effectiveMeetingNumber}.`
										: "Leave blank to number automatically from the club's last numbered meeting."}
								</p>
							</div>
						</>
					) : null}
					<div className="space-y-2">
						<Label htmlFor="theme">Theme</Label>
						<Input id="theme" name="theme" defaultValue={meeting.theme ?? ""} />
					</div>
					{venues ? (
						<VenuePicker
							idPrefix="meta"
							venues={venues}
							defaultVenueId={meeting.venueId ?? null}
							defaultRoom={meeting.room ?? null}
							archivedCurrent={archivedCurrentOption(venues, {
								venueId: meeting.venueId ?? null,
								label:
									meeting.venueName ??
									meeting.address ??
									meeting.location ??
									null,
							})}
							venueLabel="Venue"
						/>
					) : (
						<p className="text-sm text-muted-foreground">
							{venuesFailed
								? "Couldn't load the club's venues. The location is left as it is."
								: "Loading venues…"}
						</p>
					)}
					{/* #731 — a sibling of Location, never a replacement for it: a
					    hybrid club fills in both, and an online-only club leaves
					    Location blank. Deliberately NOT shown on /print, /present,
					    /word or the .pptx export; see the column's comment in
					    `schema.ts`. */}
					<div className="space-y-2">
						<Label htmlFor="joinUrl">Video call link</Label>
						<Input
							id="joinUrl"
							name="joinUrl"
							// NOT type="url". The browser's own validation rejects a bare
							// host, and `normalizePresentationUrl` deliberately ACCEPTS one
							// (coercing it to https://) — so the native tooltip would block
							// the submit on a value the app handles perfectly well, with a
							// message this dialog cannot phrase.
							type="text"
							inputMode="url"
							placeholder={
								joinUrlWithheld && hasJoinLink
									? "A link is set; leave blank to keep it"
									: "https://zoom.us/j/…"
							}
							defaultValue={meeting.joinUrl ?? ""}
							onChange={() => {
								// Clear a standing error as soon as the officer edits, so the
								// message never contradicts what is on screen.
								if (joinUrlError) setJoinUrlError(null);
							}}
							onBlur={(e) => checkJoinUrl(e.target.value)}
							aria-invalid={joinUrlError ? true : undefined}
							aria-describedby={joinUrlError ? "joinUrl-error" : undefined}
						/>
						{joinUrlError ? (
							<p id="joinUrl-error" className="text-destructive text-xs">
								{joinUrlError}
							</p>
						) : (
							<p className="text-muted-foreground text-xs">
								Shown to members on the meeting page. Left off the printout,
								slides and poster.
							</p>
						)}
					</div>
					<div className="space-y-2">
						<Label htmlFor="wordOfTheDay">Word of the day</Label>
						<Input
							id="wordOfTheDay"
							name="wordOfTheDay"
							defaultValue={meeting.wordOfTheDay ?? ""}
						/>
					</div>
					<div className="space-y-2">
						<Label htmlFor="wodDefinition">Word of the day — definition</Label>
						<Input
							id="wodDefinition"
							name="wodDefinition"
							defaultValue={meeting.wodDefinition ?? ""}
						/>
					</div>
					<div className="space-y-2">
						<Label htmlFor="wodExample">
							Word of the day — example sentence
						</Label>
						<Input
							id="wodExample"
							name="wodExample"
							defaultValue={meeting.wodExample ?? ""}
						/>
					</div>
					<div className="space-y-2">
						<Label htmlFor="tableTopicsNotes">Table Topics notes</Label>
						<Textarea
							id="tableTopicsNotes"
							name="tableTopicsNotes"
							rows={4}
							defaultValue={meeting.tableTopicsNotes ?? ""}
						/>
						<p className="text-xs text-muted-foreground">
							Topic categories or prompts, shown on the Table Topics slide. Line
							breaks and emoji are kept.
						</p>
					</div>
					<div className="space-y-2">
						<Label htmlFor="reminders">Announcements</Label>
						<Textarea
							id="reminders"
							name="reminders"
							rows={3}
							defaultValue={meeting.reminders ?? ""}
						/>
						<p className="text-xs text-muted-foreground">
							Shown publicly on the agenda, printout, and slides — visible to
							guests. One per line.
						</p>
					</div>
					{canReschedule ? (
						<div className="space-y-2">
							<Label htmlFor="promoNote">Promo note</Label>
							<Input
								id="promoNote"
								name="promoNote"
								maxLength={PROMO_LIMITS.note}
								placeholder="It's our open house, bring a friend!"
								defaultValue={meeting.promoNote ?? ""}
							/>
							<p className="text-xs text-muted-foreground">
								One line for this meeting's promo message and flyer. Leave blank
								to leave it out.
							</p>
						</div>
					) : null}
					<div className="space-y-2">
						<Label htmlFor="notes">Notes</Label>
						<Input id="notes" name="notes" defaultValue={meeting.notes ?? ""} />
						<p className="text-xs text-muted-foreground">
							Organizer notes — not shown on the agenda, printout, or slides.
						</p>
					</div>
					<DialogFooter>
						<DialogClose asChild>
							<Button type="button" variant="outline" disabled={submitting}>
								Cancel
							</Button>
						</DialogClose>
						<Button type="submit" disabled={submitting}>
							{submitting ? (
								<Loader2 className="size-4 animate-spin" />
							) : (
								"Save changes"
							)}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
