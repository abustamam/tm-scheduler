// Club settings, Venues section (#1703, part of #1700). An admin or VP Education
// adds, edits, archives and unarchives the club's venues here; every location
// form picks from them. The server gates each write (`venue-admin-logic.ts`),
// this component only decides what to draw.
import { Loader2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "#/components/ui/button";
import { Input } from "#/components/ui/input";
import { Label } from "#/components/ui/label";
import { MEETING_LIMITS } from "#/lib/meeting-limits";
import { VENUE_ADDRESS_MAX } from "#/lib/venue-limits";
import {
	archiveVenue,
	createVenue,
	unarchiveVenue,
	updateVenue,
} from "#/server/venues";

/** A venue as the section reads it (a `ClubVenue`, without importing server code). */
export type VenueRow = {
	id: string;
	name: string | null;
	address: string | null;
	label: string;
	archived: boolean;
};

const errMessage = (err: unknown) =>
	err instanceof Error ? err.message : "Something went wrong.";

function VenueFields({
	idPrefix,
	name,
	address,
	onName,
	onAddress,
}: {
	idPrefix: string;
	name: string;
	address: string;
	onName: (v: string) => void;
	onAddress: (v: string) => void;
}) {
	return (
		<div className="grid gap-3 sm:grid-cols-2">
			<div className="space-y-1">
				<Label htmlFor={`${idPrefix}-name`}>Name</Label>
				<Input
					id={`${idPrefix}-name`}
					value={name}
					maxLength={MEETING_LIMITS.location}
					placeholder="e.g. Community Hall"
					onChange={(e) => onName(e.target.value)}
				/>
			</div>
			<div className="space-y-1">
				<Label htmlFor={`${idPrefix}-address`}>Address</Label>
				<Input
					id={`${idPrefix}-address`}
					value={address}
					maxLength={VENUE_ADDRESS_MAX}
					placeholder="e.g. 124 Main St, Springfield"
					onChange={(e) => onAddress(e.target.value)}
				/>
			</div>
		</div>
	);
}

function VenueItem({
	venue,
	readOnly,
	onChanged,
}: {
	venue: VenueRow;
	readOnly: boolean;
	onChanged: () => void | Promise<void>;
}) {
	const [editing, setEditing] = useState(false);
	const [name, setName] = useState(venue.name ?? "");
	const [address, setAddress] = useState(venue.address ?? "");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	async function run(action: () => Promise<unknown>, done: string) {
		setBusy(true);
		setError(null);
		try {
			await action();
			toast.success(done);
			setEditing(false);
			await onChanged();
		} catch (err) {
			setError(errMessage(err));
		} finally {
			setBusy(false);
		}
	}

	if (editing) {
		return (
			<li className="space-y-3 rounded-md border p-3">
				<VenueFields
					idPrefix={`edit-${venue.id}`}
					name={name}
					address={address}
					onName={setName}
					onAddress={setAddress}
				/>
				{error ? (
					<p role="alert" className="text-sm text-destructive">
						{error}
					</p>
				) : null}
				<div className="flex flex-wrap gap-2">
					<Button
						type="button"
						size="sm"
						disabled={busy}
						onClick={() =>
							run(
								() =>
									updateVenue({ data: { venueId: venue.id, name, address } }),
								"Venue saved.",
							)
						}
					>
						{busy ? <Loader2 className="size-4 animate-spin" /> : "Save venue"}
					</Button>
					<Button
						type="button"
						size="sm"
						variant="outline"
						disabled={busy}
						onClick={() => {
							setEditing(false);
							setError(null);
							setName(venue.name ?? "");
							setAddress(venue.address ?? "");
						}}
					>
						Cancel
					</Button>
				</div>
			</li>
		);
	}

	return (
		<li className="space-y-2 rounded-md border p-3">
			<div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
				<div className="min-w-0">
					<p className="break-words font-semibold">{venue.label}</p>
					{venue.name && venue.address ? (
						<p className="break-words text-sm text-muted-foreground">
							{venue.address}
						</p>
					) : null}
				</div>
				{readOnly ? null : (
					<div className="flex flex-wrap gap-2">
						{venue.archived ? (
							<Button
								type="button"
								size="sm"
								variant="outline"
								disabled={busy}
								onClick={() =>
									run(
										() => unarchiveVenue({ data: { venueId: venue.id } }),
										"Venue unarchived.",
									)
								}
							>
								Unarchive
							</Button>
						) : (
							<>
								<Button
									type="button"
									size="sm"
									variant="outline"
									disabled={busy}
									onClick={() => setEditing(true)}
								>
									Edit
								</Button>
								<Button
									type="button"
									size="sm"
									variant="outline"
									disabled={busy}
									onClick={() =>
										run(
											() => archiveVenue({ data: { venueId: venue.id } }),
											"Venue archived.",
										)
									}
								>
									Archive
								</Button>
							</>
						)}
					</div>
				)}
			</div>
			{error ? (
				<p role="alert" className="text-sm text-destructive">
					{error}
				</p>
			) : null}
		</li>
	);
}

export function VenuesSection({
	clubId,
	venues,
	readOnly = false,
	onChanged,
}: {
	clubId: string;
	/** Active and archived venues of the club. */
	venues: readonly VenueRow[];
	/** A read-only impersonator sees the list but no controls. */
	readOnly?: boolean;
	onChanged: () => void | Promise<void>;
}) {
	const active = venues.filter((v) => !v.archived);
	const archived = venues.filter((v) => v.archived);
	const [name, setName] = useState("");
	const [address, setAddress] = useState("");
	const [adding, setAdding] = useState(false);
	const [error, setError] = useState<string | null>(null);

	async function onAdd(e: React.FormEvent<HTMLFormElement>) {
		e.preventDefault();
		setAdding(true);
		setError(null);
		try {
			await createVenue({ data: { clubId, name, address } });
			toast.success("Venue added.");
			setName("");
			setAddress("");
			await onChanged();
		} catch (err) {
			setError(errMessage(err));
		} finally {
			setAdding(false);
		}
	}

	return (
		<section aria-labelledby="venues-heading" className="max-w-xl space-y-3">
			<div>
				<h2 id="venues-heading" className="text-lg font-semibold">
					Venues
				</h2>
				<p className="text-sm text-muted-foreground">
					The places your club meets. Meetings, the schedule and the default
					location pick one of these and add a room. Changing a venue's name or
					address changes it on every meeting that uses it, past ones included.
				</p>
			</div>
			{active.length === 0 ? (
				<p className="text-sm text-muted-foreground">No venues yet.</p>
			) : (
				<ul className="space-y-2">
					{active.map((v) => (
						<VenueItem
							key={v.id}
							venue={v}
							readOnly={readOnly}
							onChanged={onChanged}
						/>
					))}
				</ul>
			)}
			{readOnly ? null : (
				<form onSubmit={onAdd} className="space-y-3 rounded-md border p-3">
					<h3 className="text-sm font-semibold">Add a venue</h3>
					<VenueFields
						idPrefix="new-venue"
						name={name}
						address={address}
						onName={setName}
						onAddress={setAddress}
					/>
					<p className="text-xs text-muted-foreground">
						A name or an address is enough. Two active venues cannot share a
						name.
					</p>
					{error ? (
						<p role="alert" className="text-sm text-destructive">
							{error}
						</p>
					) : null}
					<Button type="submit" size="sm" disabled={adding}>
						{adding ? <Loader2 className="size-4 animate-spin" /> : "Add venue"}
					</Button>
				</form>
			)}
			{archived.length > 0 ? (
				<details className="space-y-2">
					<summary className="cursor-pointer text-sm font-semibold">
						Archived ({archived.length})
					</summary>
					<ul className="mt-2 space-y-2">
						{archived.map((v) => (
							<VenueItem
								key={v.id}
								venue={v}
								readOnly={readOnly}
								onChanged={onChanged}
							/>
						))}
					</ul>
				</details>
			) : null}
		</section>
	);
}
