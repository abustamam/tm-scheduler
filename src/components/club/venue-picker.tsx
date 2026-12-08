// The venue and room fields every location form shares (#1703, part of #1700):
// a Venue select (the club's active venues, "No venue", and the current value
// when it is archived) and a Room text field. Presentational: the caller loads
// the venues and reads the pair back, either from a <form>'s FormData (the
// fields are named) or from `onChange`.
import { useState } from "react";
import { Input } from "#/components/ui/input";
import { Label } from "#/components/ui/label";
import { MEETING_LIMITS } from "#/lib/meeting-limits";

/** One entry in the Venue select. */
export type VenueOption = { id: string; label: string };

const selectClass =
	"flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-base shadow-xs focus-visible:border-ring focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 md:text-sm dark:bg-input/30";

/**
 * The extra option for a row whose CURRENT venue is archived (the active list
 * does not carry it): labelled "(archived)", so a save keeps it. Null when the
 * row has no venue, or its venue is in the list already.
 */
export function archivedCurrentOption(
	venues: readonly VenueOption[],
	current: { venueId: string | null; label: string | null } | null | undefined,
): VenueOption | null {
	if (!current?.venueId) return null;
	if (venues.some((v) => v.id === current.venueId)) return null;
	return {
		id: current.venueId,
		label: `${current.label?.trim() || "Current venue"} (archived)`,
	};
}

export function VenuePicker({
	venues,
	defaultVenueId = null,
	defaultRoom = null,
	archivedCurrent = null,
	idPrefix = "venue",
	venueFieldName = "venueId",
	roomFieldName = "room",
	venueLabel = "Venue",
	disabled = false,
	onChange,
}: {
	/** The club's ACTIVE venues, by label. */
	venues: readonly VenueOption[];
	defaultVenueId?: string | null;
	defaultRoom?: string | null;
	/** From {@link archivedCurrentOption}. */
	archivedCurrent?: VenueOption | null;
	/** Prefix for the two input ids, so a page with two pickers keeps unique ids. */
	idPrefix?: string;
	venueFieldName?: string;
	roomFieldName?: string;
	venueLabel?: string;
	disabled?: boolean;
	onChange?: (pair: { venueId: string | null; room: string | null }) => void;
}) {
	const [venueId, setVenueId] = useState(defaultVenueId ?? "");
	const [room, setRoom] = useState(defaultRoom ?? "");
	const options = archivedCurrent ? [...venues, archivedCurrent] : venues;
	const noVenue = venueId === "";

	function emit(nextVenue: string, nextRoom: string) {
		onChange?.({
			venueId: nextVenue || null,
			room: nextVenue ? nextRoom.trim() || null : null,
		});
	}

	return (
		<div className="grid gap-4 sm:grid-cols-2">
			<div className="space-y-2">
				<Label htmlFor={`${idPrefix}-venue`}>{venueLabel}</Label>
				<select
					id={`${idPrefix}-venue`}
					name={venueFieldName}
					className={selectClass}
					value={venueId}
					disabled={disabled}
					onChange={(e) => {
						const next = e.target.value;
						// "No venue" takes the room with it: a room never stands alone.
						const nextRoom = next === "" ? "" : room;
						setVenueId(next);
						setRoom(nextRoom);
						emit(next, nextRoom);
					}}
				>
					<option value="">No venue</option>
					{options.map((v) => (
						<option key={v.id} value={v.id}>
							{v.label}
						</option>
					))}
				</select>
				{venues.length === 0 && !archivedCurrent ? (
					<p className="text-xs text-muted-foreground">
						This club has no venues yet. An admin or VP Education adds them in
						Club settings.
					</p>
				) : null}
			</div>
			<div className="space-y-2">
				<Label htmlFor={`${idPrefix}-room`}>Room</Label>
				<Input
					id={`${idPrefix}-room`}
					name={roomFieldName}
					maxLength={MEETING_LIMITS.location}
					value={room}
					disabled={disabled || noVenue}
					placeholder={noVenue ? "Pick a venue first" : "e.g. Room B"}
					onChange={(e) => {
						setRoom(e.target.value);
						emit(venueId, e.target.value);
					}}
				/>
			</div>
		</div>
	);
}
