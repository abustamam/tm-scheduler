import { ExternalLink, MapPin } from "lucide-react";
import { directionsLink } from "#/lib/map-link";
import { separateAddress } from "#/lib/venue";

/**
 * A venue as a guest needs it (#1704): the short label, then the address on its
 * own line, then a Directions link. An address-only venue draws its address once
 * (its label already is the address). The link's query is the address, else the
 * venue's bare name, never the room.
 */
export function VenuePlace({
	location,
	address,
	venueName,
	className = "text-sm",
}: {
	location: string | null | undefined;
	address: string | null | undefined;
	venueName: string | null | undefined;
	className?: string;
}) {
	if (!location) return null;
	const addressLine = separateAddress(location, address);
	const map = directionsLink(address, venueName);
	return (
		<div
			data-testid="venue-place"
			className={`flex items-start gap-1.5 ${className}`}
		>
			<MapPin className="mt-0.5 size-4 shrink-0" aria-hidden />
			<div className="min-w-0 break-words">
				<div>{location}</div>
				{addressLine ? (
					<div data-testid="venue-address" className="text-muted-foreground">
						{addressLine}
					</div>
				) : null}
				{map ? (
					<a
						href={map}
						target="_blank"
						rel="noopener noreferrer"
						className="inline-flex min-h-11 items-center gap-1 font-semibold text-primary underline underline-offset-2"
					>
						Directions
						<ExternalLink className="size-3" aria-hidden />
					</a>
				) : null}
			</div>
		</div>
	);
}
