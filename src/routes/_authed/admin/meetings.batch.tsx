import { createFileRoute, redirect, useRouter } from "@tanstack/react-router";
import { Loader2, X } from "lucide-react";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { VenuePicker } from "#/components/club/venue-picker";
import { NavTabs, NEW_MEETINGS_TABS } from "#/components/nav-tabs";
import { PageContainer } from "#/components/page-container";
import { Button } from "#/components/ui/button";
import { Input } from "#/components/ui/input";
import { Label } from "#/components/ui/label";
import { effectiveAdminClub } from "#/lib/effective-admin";
import {
	generateOccurrences,
	MAX_BATCH,
	type Occurrence,
	ORDINAL_OPTIONS,
	type Ordinal,
	type RecurrenceInput,
	WEEKDAY_LABELS,
	type Weekday,
} from "#/lib/meeting-recurrence";
import { navDestination } from "#/lib/nav-destinations";
import { workspaceTitle } from "#/lib/page-title";
import { plural } from "#/lib/plural";
import {
	batchCreateMeetings,
	getClubMeetingDates,
	getMeetingFormDefaults,
} from "#/server/batch-meetings";
import { listClubVenues } from "#/server/venues";

export const Route = createFileRoute("/_authed/admin/meetings/batch")({
	beforeLoad: ({ context }) => {
		const adminClub = effectiveAdminClub(context);
		if (!adminClub) {
			throw redirect({ to: "/dashboard" });
		}
		return { adminClub };
	},
	loader: async ({ context }) => {
		const [existingDates, defaults, venues] = await Promise.all([
			getClubMeetingDates({ data: context.adminClub.clubId }),
			getMeetingFormDefaults({ data: context.adminClub.clubId }),
			listClubVenues({ data: { clubId: context.adminClub.clubId } }),
		]);
		return { existingDates, defaults, venues };
	},
	component: BatchMeetings,
	head: ({ match }) => ({
		meta: [
			{
				title: workspaceTitle("Batch-create meetings", match.context),
			},
		],
	}),
});

const selectClass =
	"flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

type Mode = "interval" | "monthly";
type BoundKind = "count" | "until";

function BatchMeetings() {
	const { adminClub } = Route.useRouteContext();
	const { existingDates, defaults, venues } = Route.useLoaderData();
	const router = useRouter();
	const existing = useMemo(() => new Set(existingDates), [existingDates]);

	const [mode, setMode] = useState<Mode>(defaults.mode);
	const [weekday, setWeekday] = useState<Weekday>(defaults.weekday);
	const [intervalWeeks, setIntervalWeeks] = useState(defaults.intervalWeeks);
	const [ordinals, setOrdinals] = useState<Ordinal[]>(defaults.ordinals);
	const [startDate, setStartDate] = useState(defaults.startDate);
	const [timeOfDay, setTimeOfDay] = useState(defaults.timeOfDay);
	const [boundKind, setBoundKind] = useState<BoundKind>("count");
	const [count, setCount] = useState(12);
	const [until, setUntil] = useState("");
	const [pair, setPair] = useState<{
		venueId: string | null;
		room: string | null;
	}>({ venueId: defaults.venueId, room: defaults.room });

	const [preview, setPreview] = useState<Occurrence[] | null>(null);
	const [clamped, setClamped] = useState(false);
	const [removed, setRemoved] = useState<Set<string>>(new Set());
	const [submitting, setSubmitting] = useState(false);

	function onGenerate() {
		if (!startDate) {
			toast.error("Pick a start date.");
			return;
		}
		if (!timeOfDay) {
			toast.error("Pick a time of day.");
			return;
		}
		if (mode === "monthly" && ordinals.length === 0) {
			toast.error("Pick at least one monthly ordinal (e.g. 1st, 3rd).");
			return;
		}
		if (boundKind === "until" && !until) {
			toast.error("Pick an until-date.");
			return;
		}

		const bound =
			boundKind === "count"
				? ({ kind: "count", count } as const)
				: ({ kind: "until", until } as const);
		const input: RecurrenceInput =
			mode === "interval"
				? {
						mode: "interval",
						weekday,
						intervalWeeks,
						startDate,
						timeOfDay,
						bound,
					}
				: {
						mode: "monthly",
						weekday,
						ordinals,
						startDate,
						timeOfDay,
						bound,
					};

		const { occurrences, clamped: didClamp } = generateOccurrences(input);
		setPreview(occurrences);
		setClamped(didClamp);
		setRemoved(new Set());
	}

	function toggleOrdinal(o: Ordinal) {
		setOrdinals((prev) =>
			prev.includes(o) ? prev.filter((x) => x !== o) : [...prev, o],
		);
	}

	function removeRow(date: string) {
		setRemoved((prev) => new Set(prev).add(date));
	}

	// Rows still in play (not user-removed); each flagged if it duplicates an
	// existing meeting on the same calendar date.
	const visible = (preview ?? []).filter((o) => !removed.has(o.date));
	const toCreate = visible.filter((o) => !existing.has(o.date));
	const skippedCount = visible.filter((o) => existing.has(o.date)).length;

	async function onCreate() {
		if (toCreate.length === 0) {
			toast.error("Nothing to create.");
			return;
		}
		setSubmitting(true);
		try {
			const result = await batchCreateMeetings({
				data: {
					clubId: adminClub.clubId,
					wallTimes: toCreate.map((o) => o.wallTime),
					venueId: pair.venueId,
					room: pair.room,
				},
			});
			const skipMsg = result.skippedDates.length
				? `, skipped ${result.skippedDates.length} already scheduled`
				: "";
			toast.success(
				`Created ${plural(result.createdCount, "meeting")}${skipMsg}.`,
			);
			await router.navigate({
				to: "/schedule",
				search: { view: "members", count: "all" },
			});
		} catch (err) {
			toast.error(err instanceof Error ? err.message : "Something went wrong.");
			setSubmitting(false);
		}
	}

	return (
		<PageContainer className="space-y-6">
			<NavTabs
				tabs={NEW_MEETINGS_TABS}
				label={navDestination("new-meetings").label}
			/>
			<div>
				<h1 className="font-display text-3xl font-semibold tracking-[-0.02em]">
					Batch-create meetings
				</h1>
				<p className="text-sm text-muted-foreground">
					Generate a season of meetings for {adminClub.name} from a recurrence,
					then review before creating. Up to {MAX_BATCH} at a time.
				</p>
			</div>

			<div className="grid gap-6 md:grid-cols-2">
				<div className="max-w-xl space-y-4">
					<div className="grid grid-cols-2 gap-4">
						<div className="space-y-2">
							<Label htmlFor="startDate">Start date</Label>
							<Input
								id="startDate"
								type="date"
								value={startDate}
								onChange={(e) => setStartDate(e.target.value)}
								required
							/>
						</div>
						<div className="space-y-2">
							<Label htmlFor="timeOfDay">Time of day</Label>
							<Input
								id="timeOfDay"
								type="time"
								value={timeOfDay}
								onChange={(e) => setTimeOfDay(e.target.value)}
								required
							/>
						</div>
					</div>

					<div className="space-y-2">
						<Label>Cadence</Label>
						<div className="flex gap-4 text-sm">
							<label className="flex items-center gap-2">
								<input
									type="radio"
									name="mode"
									checked={mode === "interval"}
									onChange={() => setMode("interval")}
								/>
								Every N weeks
							</label>
							<label className="flex items-center gap-2">
								<input
									type="radio"
									name="mode"
									checked={mode === "monthly"}
									onChange={() => setMode("monthly")}
								/>
								Monthly ordinals
							</label>
						</div>
					</div>

					<div className="space-y-2">
						<Label htmlFor="weekday">Weekday</Label>
						<select
							id="weekday"
							className={selectClass}
							value={weekday}
							onChange={(e) => setWeekday(Number(e.target.value) as Weekday)}
						>
							{WEEKDAY_LABELS.map((label, i) => (
								<option key={label} value={i}>
									{label}
								</option>
							))}
						</select>
					</div>

					{mode === "interval" ? (
						<div className="space-y-2">
							<Label htmlFor="intervalWeeks">Every N weeks</Label>
							<Input
								id="intervalWeeks"
								type="number"
								min={1}
								value={intervalWeeks}
								onChange={(e) =>
									setIntervalWeeks(Math.max(1, Number(e.target.value) || 1))
								}
							/>
							<p className="text-xs text-muted-foreground">
								1 = weekly, 2 = biweekly, …
							</p>
						</div>
					) : (
						<div className="space-y-2">
							<Label>Which weeks of the month</Label>
							<div className="flex flex-wrap gap-3 text-sm">
								{ORDINAL_OPTIONS.map((opt) => (
									<label
										key={String(opt.value)}
										className="flex items-center gap-2"
									>
										<input
											type="checkbox"
											checked={ordinals.includes(opt.value)}
											onChange={() => toggleOrdinal(opt.value)}
										/>
										{opt.label}
									</label>
								))}
							</div>
						</div>
					)}

					<div className="space-y-2">
						<Label>How many</Label>
						<div className="flex items-center gap-3 text-sm">
							<label className="flex items-center gap-2">
								<input
									type="radio"
									name="bound"
									checked={boundKind === "count"}
									onChange={() => setBoundKind("count")}
								/>
								Next
							</label>
							<Input
								type="number"
								min={1}
								max={MAX_BATCH}
								className="w-24"
								value={count}
								disabled={boundKind !== "count"}
								onChange={(e) =>
									setCount(Math.max(1, Number(e.target.value) || 1))
								}
							/>
							<span className="text-muted-foreground">meetings</span>
						</div>
						<div className="flex items-center gap-3 text-sm">
							<label className="flex items-center gap-2">
								<input
									type="radio"
									name="bound"
									checked={boundKind === "until"}
									onChange={() => setBoundKind("until")}
								/>
								Until
							</label>
							<Input
								type="date"
								className="w-44"
								value={until}
								disabled={boundKind !== "until"}
								onChange={(e) => setUntil(e.target.value)}
							/>
						</div>
					</div>

					<VenuePicker
						idPrefix="batch"
						venues={venues}
						defaultVenueId={defaults.venueId}
						defaultRoom={defaults.room}
						onChange={setPair}
					/>

					<Button type="button" variant="secondary" onClick={onGenerate}>
						Generate preview
					</Button>
				</div>

				<div className="space-y-3">
					<h2 className="text-sm font-semibold">Preview</h2>
					{preview == null ? (
						<p className="text-sm text-muted-foreground">
							Set a cadence and generate to preview the dates.
						</p>
					) : visible.length === 0 ? (
						<p className="text-sm text-muted-foreground">
							No dates generated. Adjust the inputs and try again.
						</p>
					) : (
						<>
							{clamped && (
								<p className="rounded-md bg-warning-soft px-3 py-2 text-xs text-warning-foreground">
									Capped at {MAX_BATCH} meetings — narrow the range to generate
									the rest in a later batch.
								</p>
							)}
							<p className="text-sm text-muted-foreground">
								{toCreate.length} meeting{toCreate.length === 1 ? "" : "s"} will
								be created
								{skippedCount > 0 ? ` · ${skippedCount} skipped` : ""}
							</p>
							<ul className="divide-y rounded-md border">
								{visible.map((o) => {
									const isDup = existing.has(o.date);
									return (
										<li
											key={o.date}
											className={`flex items-center justify-between gap-2 px-3 py-2 text-sm ${
												isDup ? "text-muted-foreground" : ""
											}`}
										>
											<span>
												{WEEKDAY_LABELS[o.weekday]}, {o.date}
												{isDup && (
													<span className="ml-2 text-xs italic">
														already scheduled — will skip
													</span>
												)}
											</span>
											<button
												type="button"
												aria-label={`Remove ${o.date}`}
												className="text-muted-foreground hover:text-foreground"
												onClick={() => removeRow(o.date)}
											>
												<X className="size-4" />
											</button>
										</li>
									);
								})}
							</ul>
							<Button
								type="button"
								disabled={submitting || toCreate.length === 0}
								onClick={onCreate}
								className="w-full"
							>
								{submitting ? (
									<Loader2 className="size-4 animate-spin" />
								) : (
									`Create ${toCreate.length} meeting${toCreate.length === 1 ? "" : "s"}`
								)}
							</Button>
						</>
					)}
				</div>
			</div>
		</PageContainer>
	);
}
