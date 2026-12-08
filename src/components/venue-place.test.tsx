// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { VenuePlace } from "#/components/venue-place";

afterEach(cleanup);

const href = (q: string) =>
	`https://www.google.com/maps/search/?api=1&query=${q}`;

// The meeting detail page draws this component for a signed-out reader (#1704).
describe("VenuePlace", () => {
	// protects=AC1: label, then address, then a Directions link on the address;
	// fails_when=the address line or the link is missing, or the room is in the query;
	// no_claim=the page around it.
	it("draws the label, the address and Directions", () => {
		render(
			<VenuePlace
				location="Hall · Room 100"
				address="9 Elm St"
				venueName="Hall"
			/>,
		);
		expect(screen.getByText("Hall · Room 100")).toBeTruthy();
		expect(screen.getByTestId("venue-address").textContent).toBe("9 Elm St");
		expect(
			screen.getByRole("link", { name: /Directions/ }).getAttribute("href"),
		).toBe(href("9%20Elm%20St"));
	});

	// protects=AC3: an address-only venue shows its address once;
	// fails_when=a second address line appears.
	it("draws an address-only venue once", () => {
		render(
			<VenuePlace location="9 Elm St" address="9 Elm St" venueName={null} />,
		);
		expect(screen.queryByTestId("venue-address")).toBeNull();
		expect(screen.getAllByText("9 Elm St")).toHaveLength(1);
	});

	// protects=AC2: no address links by the venue name; no venue draws nothing;
	// fails_when=the fallback is the label (room included), or an empty block shows.
	it("falls back to the name, and draws nothing without a venue", () => {
		const { container, rerender } = render(
			<VenuePlace location="Hall · Room 100" address={null} venueName="Hall" />,
		);
		expect(
			screen.getByRole("link", { name: /Directions/ }).getAttribute("href"),
		).toBe(href("Hall"));
		rerender(<VenuePlace location={null} address={null} venueName={null} />);
		expect(container.textContent).toBe("");
	});
});
