import { describe, expect, it, vi } from "vitest";

/**
 * protects=what `tools/list` tells a client about each tool's effects;
 * fails_when=a tool leaves `readOnlyHint` out (the protocol then reads it as a
 * writer, and ChatGPT Pro hides it), a writer is marked read-only, or a writer
 * leaves `destructiveHint` / `idempotentHint` out (flipping `assign_roles` to
 * read-only, or `whoami` to a writer, is the mutation check);
 * no_claim=that a tool marked read-only writes nothing: the hint is a
 * declaration, and the type allows no other shape, but only review keeps it
 * true. Adding a read-only tool means editing this list, on purpose.
 */
vi.mock("#/db", () => ({ db: {} }));

const { MCP_TOOLS } = await import("#/server/mcp/tools");

describe("MCP tool annotations", () => {
	it("every tool states readOnlyHint itself", () => {
		for (const t of MCP_TOOLS) {
			expect(Object.hasOwn(t.annotations ?? {}, "readOnlyHint"), t.name).toBe(
				true,
			);
			expect(typeof t.annotations.readOnlyHint, t.name).toBe("boolean");
		}
	});

	it("exactly these tools are read-only", () => {
		expect(
			MCP_TOOLS.filter((t) => t.annotations.readOnlyHint)
				.map((t) => t.name)
				.sort(),
		).toEqual([
			"find_people",
			"get_agenda",
			"get_attendance",
			"get_import_report",
			"get_lineup_blast",
			"get_meeting_recap",
			"get_my_feedback",
			"get_my_schedule",
			"list_agenda_templates",
			"list_meetings",
			"list_venues",
			"whoami",
		]);
	});

	it("every writer states destructiveHint and idempotentHint", () => {
		for (const t of MCP_TOOLS) {
			if (t.annotations.readOnlyHint) continue;
			expect(typeof t.annotations.destructiveHint, t.name).toBe("boolean");
			expect(typeof t.annotations.idempotentHint, t.name).toBe("boolean");
		}
	});

	it("a tool that can clear or remove what is there is destructive", () => {
		const destructive = MCP_TOOLS.filter(
			(t) => !t.annotations.readOnlyHint && t.annotations.destructiveHint,
		)
			.map((t) => t.name)
			.sort();
		expect(destructive).toEqual([
			"apply_agenda_template",
			"assign_roles",
			"cancel_meeting",
			"cancel_meetings_in_range",
			"claim_open_role",
			"convert_guest",
			"delete_agenda_template",
			"edit_agenda",
			"edit_agenda_template",
			"edit_guest",
			"edit_meeting",
			"edit_member",
			"edit_role_slots",
			"edit_speaker_slots",
			"merge_guests",
			"merge_members",
			"record_attendance",
			"record_table_topics",
			"release_my_role",
			"request_cover",
			"save_agenda_as_template",
			"set_attendance",
			"set_awards",
			"set_contact_preference",
			"set_default_agenda_template",
			"set_member_standing",
			"set_my_attendance",
			"set_my_contact_preference",
			"set_my_speech_details",
			"undo_guest_conversion",
			"unlink_guest",
			"update_meeting_schedule",
		]);
	});

	it("exactly these writers are idempotent", () => {
		const idempotent = MCP_TOOLS.filter(
			(t) => !t.annotations.readOnlyHint && t.annotations.idempotentHint,
		)
			.map((t) => t.name)
			.sort();
		expect(idempotent).toEqual([
			"cancel_meeting",
			"cancel_meetings_in_range",
			"create_meetings",
			"edit_agenda_template",
			"edit_guest",
			"edit_member",
			"record_attendance",
			"reopen_meeting",
			"reschedule_meeting",
			"restore_meeting",
			"set_attendance",
			"set_awards",
			"set_contact_preference",
			"set_default_speaker_count",
			"set_my_attendance",
			"set_my_contact_preference",
			"set_my_speech_details",
			"update_meeting_schedule",
		]);
	});
});
