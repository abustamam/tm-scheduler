// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AssigneePicker, TableTopicsCapture } from "./table-topics-capture";

afterEach(cleanup);

class RO {
	observe() {}
	unobserve() {}
	disconnect() {}
}
// cmdk and Radix popovers need these in jsdom.
globalThis.ResizeObserver ??= RO as unknown as typeof ResizeObserver;
Element.prototype.scrollIntoView ??= () => {};

function open(
	unavailableMemberIds: string[],
	extra: {
		roster?: {
			memberId: string;
			name: string;
			preferredName?: string | null;
		}[];
		clubGuests?: { id: string; name: string; stage?: string }[];
		busy?: boolean;
		onAdd?: (p: unknown) => void;
	} = {},
) {
	return render(
		<TableTopicsCapture
			speakers={[]}
			canEdit={true}
			busy={extra.busy ?? false}
			roster={
				extra.roster ?? [
					{ memberId: "a", name: "Ada Here" },
					{ memberId: "b", name: "Bo Absent" },
				]
			}
			unavailableMemberIds={unavailableMemberIds}
			clubGuests={extra.clubGuests ?? []}
			onAdd={extra.onAdd ?? (() => {})}
			onRemove={() => {}}
			onMove={() => {}}
		/>,
	);
}

const ADD = "Add a speaker…";
const options = () =>
	screen.queryAllByRole("option").map((o) => o.textContent ?? "");

describe("TableTopicsCapture unavailable members (#1319)", () => {
	it("does not list a member whose id is unavailable", async () => {
		// protects: the shared rule, applied inside the component both mounting
		//   sites use, hides (not greys out) an unavailable member.
		// fails_when: the roster is handed to the picker unfiltered.
		// no_claim: how the ids are computed (server) or passed (route guard).
		open(["b"]);
		await userEvent.type(screen.getByPlaceholderText(ADD), "Bo");
		// Anchor: the list did render (only the create item is left).
		expect(options()).toEqual(["Add “Bo” as a new guest"]);
		expect(screen.queryByText("Bo Absent")).toBeNull();
	});

	it("lists everyone when nobody is unavailable", async () => {
		// protects: the filter removes only the named ids.
		// fails_when: the filter drops the whole roster.
		// no_claim: nothing about awards pickers, which do not use this prop.
		open([]);
		await userEvent.type(screen.getByPlaceholderText(ADD), "Bo");
		expect(screen.getByText("Bo Absent")).toBeTruthy();
	});
});

describe("TableTopicsCapture inline combobox (#1774)", () => {
	it("renders no topic input and no list while the query is blank", () => {
		// protects: AC2 and AC6, the topic box is gone and the roster is not dumped
		//   under every minutes page.
		// fails_when: a "Topic" input returns, or the list shows for a blank query.
		// no_claim: the layout at 375px (geometry is not asserted in jsdom).
		open([]);
		expect(screen.queryByPlaceholderText(/topic/i)).toBeNull();
		expect(screen.queryByLabelText(/topic$/i)).toBeNull();
		expect(screen.getByLabelText("Add a Table Topics speaker")).toBeTruthy();
		expect(screen.queryAllByRole("option")).toHaveLength(0);
		expect(screen.queryByRole("listbox")).toBeNull();
	});

	it("adds the top match on Enter, then clears and refocuses the input", async () => {
		// protects: AC3, a name typed and Enter'd adds that member and readies the
		//   input for the next name.
		// fails_when: Enter picks nothing or the wrong row, the query survives, or
		//   focus is lost after the add.
		// no_claim: the server write (onAdd is a spy).
		const onAdd = vi.fn();
		open([], { onAdd });
		const input = screen.getByPlaceholderText(ADD) as HTMLInputElement;
		await userEvent.type(input, "Ada");
		await userEvent.keyboard("{Enter}");
		expect(onAdd).toHaveBeenCalledTimes(1);
		expect(onAdd).toHaveBeenCalledWith({ memberId: "a" });
		const after = screen.getByPlaceholderText(ADD) as HTMLInputElement;
		expect(after.value).toBe("");
		expect(document.activeElement).toBe(after);
	});

	it("shows only the create item for a name nobody has, and Enter creates the trimmed guest", async () => {
		// protects: AC4, exactly one item, and Enter adds a new guest by trimmed name.
		// fails_when: the create item needs a match to render, an empty-state row
		//   shows beside it, or the name is sent untrimmed.
		// no_claim: duplicate-guest detection (out of scope, #1774).
		const onAdd = vi.fn();
		open([], { onAdd });
		await userEvent.type(screen.getByPlaceholderText(ADD), "  Zed Quux ");
		expect(options()).toEqual(["Add “Zed Quux” as a new guest"]);
		expect(screen.queryByText("No matching people.")).toBeNull();
		await userEvent.keyboard("{Enter}");
		expect(onAdd).toHaveBeenCalledWith({ newGuest: { name: "Zed Quux" } });
		expect((screen.getByPlaceholderText(ADD) as HTMLInputElement).value).toBe(
			"",
		);
	});

	it("lists the matches first and the create item last", async () => {
		// protects: AC5, a match is the default pick and the create item trails.
		// fails_when: the create item is not last, or Enter on a match creates a guest.
		// no_claim: ranking among several matches (searchPeople's own tests).
		open([], {
			clubGuests: [{ id: "g1", name: "Adam Visitor", stage: "prospect" }],
		});
		await userEvent.type(screen.getByPlaceholderText(ADD), "Ad");
		const names = options();
		expect(names).toHaveLength(3);
		expect(names[0]).toContain("Ada Here");
		expect(names[1]).toContain("Adam Visitor");
		expect(names[2]).toBe("Add “Ad” as a new guest");
	});

	it("picks an existing guest by id", async () => {
		// protects: a guest row sends guestId, not a new guest.
		// fails_when: a guest pick is sent as memberId or as newGuest.
		// no_claim: the Guest badge styling.
		const onAdd = vi.fn();
		open([], {
			onAdd,
			clubGuests: [{ id: "g1", name: "Gus Visitor", stage: "prospect" }],
		});
		await userEvent.type(screen.getByPlaceholderText(ADD), "Gus");
		await userEvent.keyboard("{Enter}");
		expect(onAdd).toHaveBeenCalledWith({ guestId: "g1" });
	});

	it("disables every item while busy", async () => {
		// protects: a double-tap on a phone cannot queue the same add twice.
		// fails_when: items stay enabled while busy, the create item included.
		// no_claim: that the parent actually sets busy during a write.
		const onAdd = vi.fn();
		open([], { busy: true, onAdd });
		await userEvent.type(screen.getByPlaceholderText(ADD), "Ad");
		const items = screen.getAllByRole("option");
		expect(items.length).toBeGreaterThan(1);
		for (const item of items) {
			expect(item.getAttribute("aria-disabled")).toBe("true");
		}
		await userEvent.keyboard("{Enter}");
		expect(onAdd).not.toHaveBeenCalled();
	});
});

describe("TableTopicsCapture picker (#1332)", () => {
	it("finds a member by preferred name", async () => {
		// protects: AC7, the box matches the name a member goes by.
		// fails_when: preferredName is not forwarded from the roster to the picker.
		// no_claim: the route/minutes plumbing that fills preferredName.
		open([], {
			roster: [
				{ memberId: "r", name: "Robert Smith", preferredName: "Bob" },
				{ memberId: "o", name: "Olive Other" },
			],
		});
		await userEvent.type(screen.getByPlaceholderText(ADD), "bob");
		const rows = options();
		expect(rows).toHaveLength(2);
		expect(rows[0]).toContain("goes by Bob");
	});

	it("never brings back a hidden member, whatever is typed", async () => {
		// protects: AC6, #1319's hidden members are removed before the picker sees them.
		// fails_when: the filter moves after the picker, or typing re-includes the row.
		//   The positive control (a visible member IS listed) keeps an empty picker
		//   from passing the negative assertion.
		// no_claim: how unavailableMemberIds is computed.
		open(["b"]);
		const search = screen.getByPlaceholderText(ADD);
		await userEvent.type(search, "Bo Absent");
		expect(screen.queryByText("Bo Absent")).toBeNull();
		await userEvent.clear(search);
		await userEvent.type(search, "Ada");
		expect(screen.getByText("Ada Here")).toBeTruthy();
		expect(screen.queryByText("Bo Absent")).toBeNull();
	});
});

describe("AssigneePicker (Awards) is unchanged (#1774)", () => {
	it("still opens a popover with search and the new-guest form", async () => {
		// protects: AC7, the Awards picker keeps its popover, its blank-list
		//   behaviour and its "New guest name" form after Table Topics left it.
		// fails_when: the form is removed, or its onPick payload changes shape.
		// no_claim: the Awards section's own wiring (awards-section.tsx).
		const onPick = vi.fn();
		render(
			<AssigneePicker
				label="Choose person"
				roster={[{ memberId: "a", name: "Ada Here" }]}
				clubGuests={[]}
				busy={false}
				onPick={onPick}
			/>,
		);
		await userEvent.click(
			screen.getByRole("button", { name: "Choose person" }),
		);
		expect(screen.getByRole("option", { name: /Ada Here/ })).toBeTruthy();
		expect(screen.queryByText(/as a new guest/)).toBeNull();
		await userEvent.type(screen.getByLabelText("New guest name"), "Gia");
		await userEvent.click(screen.getByRole("button", { name: "Add" }));
		expect(onPick).toHaveBeenCalledWith({ newGuest: { name: "Gia" } });
	});
});
