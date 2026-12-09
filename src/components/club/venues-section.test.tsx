// @vitest-environment jsdom
//
// The Venues section's refusals (#1703): a server error that names a field shows
// under THAT input; one that names none is the general alert.
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { markVenueField } from "#/lib/venue-limits";

vi.mock("sonner", () => ({ toast: { success: vi.fn() } }));
vi.mock("#/server/venues", () => ({
	createVenue: vi.fn(),
	updateVenue: vi.fn(),
	archiveVenue: vi.fn(),
	unarchiveVenue: vi.fn(),
}));

const { createVenue } = await import("#/server/venues");
const { VenuesSection } = await import("./venues-section");

afterEach(() => {
	cleanup();
	vi.mocked(createVenue).mockReset();
});

const mount = () =>
	render(
		<VenuesSection clubId="c1" venues={[]} onChanged={async () => undefined} />,
	);

describe("VenuesSection refusals", () => {
	// protects=a refusal that names a field is shown under that input, aria-invalid and described by it, and not as the general alert;
	// fails_when=the field marker is not read, so the message lands in the general alert or on the wrong input;
	// no_claim=the server side of the marker (venues.integration.test.ts).
	it("shows a field refusal under its input", async () => {
		vi.mocked(createVenue).mockRejectedValue(
			new Error(markVenueField("name", 'The club already has "Hall".')),
		);
		mount();
		await userEvent.type(screen.getByLabelText("Name"), "Hall");
		await userEvent.click(screen.getByRole("button", { name: "Add venue" }));
		const input = await screen.findByLabelText("Name");
		await waitFor(() =>
			expect(input.getAttribute("aria-invalid")).toBe("true"),
		);
		const msg = screen.getByText('The club already has "Hall".');
		expect(input.getAttribute("aria-describedby")).toBe(msg.id);
		expect(screen.queryByRole("alert")).toBeNull();
		expect(screen.getByLabelText("Address").getAttribute("aria-invalid")).toBe(
			null,
		);
	});

	// protects=an error that names no field is the general alert and marks no input;
	// fails_when=every error is forced onto an input, or the alert is dropped;
	// no_claim=the wording of any refusal.
	it("shows an unnamed error as the general alert", async () => {
		vi.mocked(createVenue).mockRejectedValue(new Error("Something broke."));
		mount();
		await userEvent.type(screen.getByLabelText("Name"), "Hall");
		await userEvent.click(screen.getByRole("button", { name: "Add venue" }));
		expect((await screen.findByRole("alert")).textContent).toBe(
			"Something broke.",
		);
		expect(screen.getByLabelText("Name").getAttribute("aria-invalid")).toBe(
			null,
		);
	});
});
