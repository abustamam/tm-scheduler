// @vitest-environment jsdom
//
// The venue picker (#1703) and how the "Edit meeting" dialog uses it. The server
// modules are mocked (importing them reaches `#/db`), the same pattern the other
// meta-dialog suites use.
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("#/server/meetings", () => ({
	updateMeeting: vi.fn(async () => ({ clubId: "c1" })),
}));
vi.mock("#/server/venues", () => ({
	listMeetingVenues: vi.fn(),
}));

const { updateMeeting } = await import("#/server/meetings");
const { listMeetingVenues } = await import("#/server/venues");
const { MeetingMetaDialog } = await import(
	"#/components/agenda/meeting-meta-dialog"
);
const { VenuePicker, archivedCurrentOption } = await import("./venue-picker");

afterEach(() => {
	cleanup();
	vi.mocked(updateMeeting).mockClear();
	vi.mocked(listMeetingVenues).mockReset();
});

const HALL = { id: "11111111-1111-4111-8111-111111111111", label: "Hall" };
const LIBRARY = {
	id: "33333333-3333-4333-8333-333333333333",
	label: "Library",
};
const OLD = "44444444-4444-4444-8444-444444444444";

const venueSelect = () => screen.getByLabelText("Venue") as HTMLSelectElement;
const roomInput = () => screen.getByLabelText("Room") as HTMLInputElement;

describe("VenuePicker", () => {
	// protects=a row whose venue is archived shows it selected, labelled "(archived)", beside the active venues;
	// fails_when=the current archived venue is missing from the select (a save would silently re-point it) or unlabelled;
	// no_claim=that an archived venue can be newly picked: it is offered only as the current value.
	it("shows an archived current venue selected and labelled", () => {
		const archived = archivedCurrentOption([HALL], {
			venueId: OLD,
			label: "Old Hall",
		});
		render(
			<VenuePicker
				venues={[HALL]}
				defaultVenueId={OLD}
				defaultRoom="A"
				archivedCurrent={archived}
			/>,
		);
		expect(venueSelect().value).toBe(OLD);
		const labels = [...venueSelect().options].map((o) => o.textContent);
		expect(labels).toEqual(["No venue", "Hall", "Old Hall (archived)"]);
		expect(roomInput().value).toBe("A");
		// An active current venue, or none, adds nothing.
		expect(
			archivedCurrentOption([HALL], { venueId: HALL.id, label: "Hall" }),
		).toBeNull();
		expect(archivedCurrentOption([HALL], null)).toBeNull();
	});

	// protects="No venue" disables the Room field and clears what was typed, and reports a null pair;
	// fails_when=the room stays editable with no venue, or a stale room is reported;
	// no_claim=the server's own room-needs-venue rule.
	it('"No venue" disables and clears the room', async () => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		render(
			<VenuePicker
				venues={[HALL]}
				defaultVenueId={HALL.id}
				defaultRoom="A"
				onChange={onChange}
			/>,
		);
		expect(roomInput().disabled).toBe(false);
		await user.selectOptions(venueSelect(), "");
		expect(roomInput().disabled).toBe(true);
		expect(roomInput().value).toBe("");
		expect(onChange).toHaveBeenLastCalledWith({ venueId: null, room: null });
		await user.selectOptions(venueSelect(), HALL.id);
		await user.type(roomInput(), " B ");
		expect(onChange).toHaveBeenLastCalledWith({ venueId: HALL.id, room: "B" });
	});
});

type MeetingProp = Parameters<typeof MeetingMetaDialog>[0]["meeting"];
const meeting = (over: Record<string, unknown> = {}) =>
	({
		id: "22222222-2222-4222-8222-222222222222",
		clubId: "55555555-5555-4555-8555-555555555555",
		scheduledAt: new Date("2026-09-15T00:00:00Z"),
		lengthMinutes: 90,
		meetingNumber: null,
		location: "Hall · A",
		venueId: HALL.id,
		room: "A",
		venueName: "Hall",
		address: null,
		joinUrl: null,
		theme: "New beginnings",
		wordOfTheDay: null,
		wodDefinition: null,
		wodExample: null,
		notes: null,
		reminders: null,
		...over,
	}) as unknown as MeetingProp;

async function openDialog(over: Record<string, unknown> = {}) {
	vi.mocked(listMeetingVenues).mockResolvedValue([
		{ ...HALL, name: "Hall", address: null, archived: false },
		{ ...LIBRARY, name: "Library", address: null, archived: false },
	]);
	render(
		<MeetingMetaDialog
			open
			onOpenChange={() => {}}
			meeting={meeting(over)}
			timezone="America/Chicago"
			selfMemberId="66666666-6666-4666-8666-666666666666"
			canReschedule={false}
			onSaved={vi.fn(async () => {})}
		/>,
	);
	await screen.findByLabelText("Venue");
	return userEvent.setup();
}

const save = () => screen.getByRole("button", { name: /save changes/i });
const sent = () =>
	(
		vi.mocked(updateMeeting).mock.calls[0][0] as unknown as {
			data: Record<string, unknown>;
		}
	).data;

describe("the meta dialog's venue picker", () => {
	// protects=the dialog asks for the venues through THIS meeting (the TMOD's no-session arm), and opening then saving unchanged sends back exactly the stored pair and never `location`;
	// fails_when=the pair is altered by an open-save, `location` is sent, or the list is read by club alone;
	// no_claim=that the server then writes nothing (venues.integration.test.ts "resubmitting the same pair").
	it("round-trips the stored pair when saved unchanged", async () => {
		const user = await openDialog();
		expect(vi.mocked(listMeetingVenues).mock.calls[0][0]).toEqual({
			data: expect.objectContaining({
				meetingId: "22222222-2222-4222-8222-222222222222",
				selfMemberId: "66666666-6666-4666-8666-666666666666",
			}),
		});
		expect(venueSelect().value).toBe(HALL.id);
		await user.click(save());
		await waitFor(() => expect(updateMeeting).toHaveBeenCalledTimes(1));
		expect(sent()).toMatchObject({ venueId: HALL.id, room: "A" });
		expect(sent()).not.toHaveProperty("location");
	});

	// protects=a TMOD picks another active venue and types a room, and that is what is sent;
	// fails_when=the select or room input is not wired into the payload;
	// no_claim=that the server accepts it (venues.integration.test.ts).
	it("sends a newly picked venue and room", async () => {
		const user = await openDialog();
		await user.selectOptions(venueSelect(), LIBRARY.id);
		await user.clear(roomInput());
		await user.type(roomInput(), "Back room");
		await user.click(save());
		await waitFor(() => expect(updateMeeting).toHaveBeenCalledTimes(1));
		expect(sent()).toMatchObject({ venueId: LIBRARY.id, room: "Back room" });
	});

	// protects=a meeting whose venue is archived (not in the active list) opens on it, labelled "(archived)", and saving keeps it;
	// fails_when=the select falls back to "No venue" and the save clears the venue;
	// no_claim=the server's acceptance of a current archived venue.
	it("keeps an archived current venue on save", async () => {
		const user = await openDialog({
			venueId: OLD,
			venueName: "Old Hall",
			room: null,
			location: "Old Hall",
		});
		expect(venueSelect().value).toBe(OLD);
		expect([...venueSelect().options].map((o) => o.textContent)).toContain(
			"Old Hall (archived)",
		);
		await user.click(save());
		await waitFor(() => expect(updateMeeting).toHaveBeenCalledTimes(1));
		expect(sent()).toMatchObject({ venueId: OLD, room: null });
	});

	// protects=when the venue list cannot be read the save sends neither venueId nor room, so the stored place is not cleared;
	// fails_when=a failed read is treated as "No venue";
	// no_claim=the failure message wording.
	it("leaves the place alone when the venues fail to load", async () => {
		vi.mocked(listMeetingVenues).mockRejectedValue(new Error("nope"));
		render(
			<MeetingMetaDialog
				open
				onOpenChange={() => {}}
				meeting={meeting()}
				timezone="America/Chicago"
				selfMemberId={null}
				canReschedule={false}
				onSaved={vi.fn(async () => {})}
			/>,
		);
		await screen.findByText(/Couldn't load the club's venues/);
		const user = userEvent.setup();
		await user.click(save());
		await waitFor(() => expect(updateMeeting).toHaveBeenCalledTimes(1));
		expect(sent().venueId).toBeUndefined();
		expect(sent().room).toBeUndefined();
	});
});
