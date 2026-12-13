// The Meeting recap sheet (#1760): the follow-up message for a COMPLETED
// meeting, drafted for an officer or the meeting's Toastmaster to paste into
// the club's chat or an email. A sibling of the Lineup blast sheet.
//
// The app DRAFTS; a human sends. Every action here copies text or opens the
// person's own mail app — nothing is sent from GavelUp's servers. The draft is
// built HERE with `buildMeetingRecap`, the builder `get_meeting_recap` uses, so
// the sheet and the connector cannot draft different messages. No toggles and
// no editing (#1744 decision 4): the officer edits after pasting.

import { Copy, Loader2, Mail } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { copyRich, copyText } from "#/components/club/copy-draft";
import { Button } from "#/components/ui/button";
import { Label } from "#/components/ui/label";
import {
	Sheet,
	SheetContent,
	SheetDescription,
	SheetHeader,
	SheetTitle,
} from "#/components/ui/sheet";
import { Textarea } from "#/components/ui/textarea";
import {
	buildMeetingRecap,
	type MeetingRecapData,
	meetingRecapMailtoHref,
} from "#/lib/meeting-recap";
import { getMeetingRecap } from "#/server/meeting-recap";

export function MeetingRecapSheet({
	open,
	onOpenChange,
	meetingId,
	selfMemberId,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	meetingId: string;
	/** The viewer's roster id, for the Toastmaster arm of the server's check. */
	selfMemberId: string | null;
}) {
	const [data, setData] = useState<MeetingRecapData | null>(null);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		if (!open) return;
		let cancelled = false;
		setError(null);
		getMeetingRecap({ data: { meetingId, selfMemberId } })
			.then((d) => {
				if (!cancelled) setData(d);
			})
			.catch((err: unknown) => {
				if (!cancelled) {
					setError(
						err instanceof Error ? err.message : "Something went wrong.",
					);
				}
			});
		return () => {
			cancelled = true;
		};
	}, [open, meetingId, selfMemberId]);

	const recap = useMemo(() => (data ? buildMeetingRecap(data) : null), [data]);
	const mailHref = useMemo(
		() => (recap ? meetingRecapMailtoHref(recap) : null),
		[recap],
	);

	return (
		<Sheet open={open} onOpenChange={onOpenChange}>
			<SheetContent side="right" className="w-full overflow-y-auto sm:max-w-lg">
				<SheetHeader>
					<SheetTitle>Meeting recap</SheetTitle>
					<SheetDescription>
						A draft for you to send to the club. Nothing is sent from GavelUp.
					</SheetDescription>
				</SheetHeader>
				<div className="space-y-4 px-4 pb-6">
					{error ? (
						<p className="text-destructive text-sm">{error}</p>
					) : !recap ? (
						<p className="flex items-center gap-2 text-muted-foreground text-sm">
							<Loader2 className="size-4 animate-spin" /> Loading…
						</p>
					) : (
						<>
							<div className="space-y-1">
								<Label htmlFor="recap-text">Message</Label>
								<Textarea
									id="recap-text"
									rows={14}
									readOnly
									value={recap.text}
								/>
							</div>
							<div className="flex flex-wrap gap-2">
								<Button
									type="button"
									size="sm"
									onClick={() => copyText(recap.text, "Recap")}
								>
									<Copy className="size-4" aria-hidden /> Copy for WhatsApp
								</Button>
								<Button
									type="button"
									size="sm"
									variant="outline"
									onClick={() => copyRich(recap.html, recap.text, "Recap")}
								>
									<Copy className="size-4" aria-hidden /> Copy for email
								</Button>
								{mailHref ? (
									<Button type="button" size="sm" variant="outline" asChild>
										<a href={mailHref}>
											<Mail className="size-4" aria-hidden /> Open in mail app
										</a>
									</Button>
								) : null}
							</div>
							{mailHref ? null : (
								<p className="text-muted-foreground text-sm">
									Too long to open in a mail app — use Copy for email.
								</p>
							)}
						</>
					)}
				</div>
			</SheetContent>
		</Sheet>
	);
}
