// The range-cancel preview and result (#1855). Presentational: the route owns
// the server calls and hands this the plan, so the same plan the server hashes
// is the one rendered here.
//
// Three groups, each with a count and hidden when empty: dates added as
// cancelled, meetings cancelled (with who holds a role), meetings left alone.
// After the apply it switches to the drafted notices. The app DRAFTS and a
// human sends (ADR-0028): each notice has a Copy button, nothing is sent.

import { Copy, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "#/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "#/components/ui/dialog";
import { formatCalendarDay } from "#/lib/format";
import {
	RANGE_NO_RULE_MESSAGE,
	RANGE_STALE_MESSAGE,
	type RangeCancelNotice,
	type RangeCancelPlan,
	type RangeSkipReason,
	rangeCancelCount,
} from "#/lib/meeting-range-cancel";

const SKIP_LABEL: Record<RangeSkipReason, string> = {
	completed: "Already completed",
	started: "Already started",
	already_cancelled: "Already cancelled",
};

/** "Thu, Feb 11, 2027" from a club-local YYYY-MM-DD, with no timezone shift. */
const dayLabel = (date: string) =>
	formatCalendarDay(date, { withWeekday: true, withYear: true });

async function copyText(text: string) {
	try {
		await navigator.clipboard.writeText(text);
		toast.success("Notice copied — paste it to share");
	} catch {
		toast.error("Couldn't copy — your browser blocked clipboard access");
	}
}

export interface RangeCancelDone {
	created: number;
	cancelled: number;
	notices: RangeCancelNotice[];
}

function Group({
	title,
	count,
	children,
}: {
	title: string;
	count: number;
	children: React.ReactNode;
}) {
	return (
		<section className="space-y-1" data-testid={`group-${title}`}>
			<h3 className="text-sm font-semibold">
				{title} ({count})
			</h3>
			<ul className="space-y-1 text-sm">{children}</ul>
		</section>
	);
}

export function CancelRangeDialog({
	open,
	onOpenChange,
	plan,
	stale,
	submitting,
	done,
	onConfirm,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	plan: RangeCancelPlan | null;
	/** The apply answered PLAN_STALE: `plan` is the fresh one. */
	stale: boolean;
	submitting: boolean;
	/** Set after a successful apply: the dialog shows the notices. */
	done: RangeCancelDone | null;
	onConfirm: () => void;
}) {
	// While the apply is in flight the X, Escape and a click outside are all
	// refused: closing then would lose the drafted notices the result carries.
	const handleOpenChange = (next: boolean) => {
		if (!next && submitting && !done) return;
		onOpenChange(next);
	};
	return (
		<Dialog open={open} onOpenChange={handleOpenChange}>
			<DialogContent showCloseButton={!(submitting && !done)}>
				{done ? (
					<DoneBody done={done} onClose={() => onOpenChange(false)} />
				) : plan ? (
					<PlanBody
						plan={plan}
						stale={stale}
						submitting={submitting}
						onConfirm={onConfirm}
						onClose={() => onOpenChange(false)}
					/>
				) : null}
			</DialogContent>
		</Dialog>
	);
}

function PlanBody({
	plan,
	stale,
	submitting,
	onConfirm,
	onClose,
}: {
	plan: RangeCancelPlan;
	stale: boolean;
	submitting: boolean;
	onConfirm: () => void;
	onClose: () => void;
}) {
	const n = rangeCancelCount(plan);
	return (
		<>
			<DialogHeader>
				<DialogTitle>Cancel meetings in a date range</DialogTitle>
				<DialogDescription>
					{dayLabel(plan.startDate)} to {dayLabel(plan.endDate)}. Each meeting
					can be restored one at a time. Nothing is sent to anyone.
				</DialogDescription>
			</DialogHeader>
			<div className="space-y-4">
				{stale ? (
					<p
						role="alert"
						className="rounded-md border border-warning bg-warning/10 px-3 py-2 text-sm"
					>
						{RANGE_STALE_MESSAGE}
					</p>
				) : null}
				{plan.noRule ? (
					<p className="text-sm text-muted-foreground">
						{RANGE_NO_RULE_MESSAGE}
					</p>
				) : null}
				{n === 0 ? (
					<p className="text-sm">Nothing to cancel in this range.</p>
				) : null}
				{plan.toCreate.length > 0 ? (
					<Group
						title="Will be added as cancelled"
						count={plan.toCreate.length}
					>
						{plan.toCreate.map((d) => (
							<li key={d.scheduledAt}>{dayLabel(d.date)}</li>
						))}
					</Group>
				) : null}
				{plan.toCancel.length > 0 ? (
					<Group title="Will be cancelled" count={plan.toCancel.length}>
						{plan.toCancel.map((m) => (
							<li key={m.meetingId}>
								<div>{dayLabel(m.date)}</div>
								{m.holders.length > 0 ? (
									<div className="text-muted-foreground">
										{m.holders
											.map((h) => `${h.roleName}: ${h.name}`)
											.join(", ")}
									</div>
								) : null}
							</li>
						))}
					</Group>
				) : null}
				{plan.skipped.length > 0 ? (
					<Group title="Left as they are" count={plan.skipped.length}>
						{plan.skipped.map((m) => (
							<li key={m.meetingId}>
								{dayLabel(m.date)}
								<span className="text-muted-foreground">
									{" "}
									— {SKIP_LABEL[m.reason]}
								</span>
							</li>
						))}
					</Group>
				) : null}
			</div>
			<DialogFooter>
				<Button variant="outline" onClick={onClose} disabled={submitting}>
					Close
				</Button>
				<Button
					variant="destructive"
					onClick={onConfirm}
					disabled={n === 0 || submitting}
				>
					{submitting ? (
						<>
							<Loader2 className="mr-2 size-4 animate-spin" />
							Cancelling…
						</>
					) : (
						`Cancel ${n} ${n === 1 ? "meeting" : "meetings"}`
					)}
				</Button>
			</DialogFooter>
		</>
	);
}

function DoneBody({
	done,
	onClose,
}: {
	done: RangeCancelDone;
	onClose: () => void;
}) {
	return (
		<>
			<DialogHeader>
				<DialogTitle>Cancellation notices</DialogTitle>
				<DialogDescription>
					Copy each notice into your club's chat or an email. Nothing is sent
					from GavelUp.
				</DialogDescription>
			</DialogHeader>
			<div className="space-y-4">
				{done.notices.length === 0 ? (
					<p className="text-sm">
						No one was assigned to these meetings, so there is no one to tell.
					</p>
				) : (
					<ul className="space-y-3" data-testid="range-notices">
						{done.notices.map((notice) => (
							<li key={notice.meetingId} className="space-y-1">
								<div className="flex items-center justify-between gap-2">
									<span className="text-sm font-semibold">
										{dayLabel(notice.date)}
									</span>
									<Button
										variant="outline"
										size="sm"
										onClick={() => copyText(notice.text)}
									>
										<Copy className="mr-1 size-3.5" />
										Copy
									</Button>
								</div>
								<pre className="whitespace-pre-wrap rounded-md bg-muted px-3 py-2 text-sm">
									{notice.text}
								</pre>
							</li>
						))}
					</ul>
				)}
			</div>
			<DialogFooter>
				<Button onClick={onClose}>Close</Button>
			</DialogFooter>
		</>
	);
}
