import { describe, expect, it, vi } from "vitest";

/**
 * #1281. protects=the set of tools a plain club member may call;
 * fails_when=any tool other than these fifteen declares `audience: "member"`
 * (flipping `assign_roles` is the mutation check), or one of them stops;
 * no_claim=that a listed tool is itself safe for a member: each still
 * authorizes through `authenticateToken` and its own query. Adding a member
 * tool means editing this list, on purpose.
 */
vi.mock("#/db", () => ({ db: {} }));

const { MCP_TOOLS } = await import("#/server/mcp/tools");

describe("MCP tool audiences (#1281)", () => {
	it("exactly the fifteen member tools", () => {
		expect(
			MCP_TOOLS.filter((t) => t.audience === "member")
				.map((t) => t.name)
				.sort(),
		).toEqual([
			"claim_open_role",
			"confirm_my_role",
			"edit_meeting",
			"edit_speaker_slots",
			"get_my_feedback",
			"get_my_schedule",
			"list_venues",
			"record_table_topics",
			"release_my_role",
			"request_cover",
			"set_awards",
			"set_my_attendance",
			"set_my_contact_preference",
			"set_my_speech_details",
			"whoami",
		]);
	});

	it("set_attendance (an officer writing ANOTHER member's answer, #1303) is an officer tool", () => {
		const t = MCP_TOOLS.find((x) => x.name === "set_attendance");
		expect(t?.audience).toBe("officer");
		expect(
			MCP_TOOLS.filter((x) => x.audience === "member").map((x) => x.name),
		).not.toContain("set_attendance");
	});

	it("every tool declares an audience", () => {
		for (const t of MCP_TOOLS) {
			expect(["officer", "member"], t.name).toContain(t.audience);
		}
	});
});
