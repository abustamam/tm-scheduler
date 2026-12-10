// Guards #1679's wiring: the meeting route must feed the first-time list and the
// roles-list marker through the shared visibility rule, with the officer flag
// `effectiveCanManage` (false in member preview) and the viewer's own id. The
// rule itself is unit-tested in meeting-readiness-panel.test.tsx; a route that
// stops calling it, or swaps its inputs, passes every component test through its
// props, so the wiring is pinned here from the comment-blind source.
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { readSource } from "#/test/guard-source";

const route = readSource(
	resolve(__dirname, "routes/club.$clubId.meeting.$meetingId.tsx"),
);

describe("the meeting route's first-time wiring (#1679)", () => {
	// protects=the roles-list marker is computed by the shared rule from the officer flag (preview-aware) and the viewer's id; fails_when=the call is replaced by an inline filter, or its officer flag is not effectiveCanManage, or the viewer id is dropped; no_claim=the rule itself (panel test)
	it("computes the marker with firstTimeSlotIdsFor(holders, effectiveCanManage, myId)", () => {
		expect(route).toMatch(
			/firstTimeSlotIdsFor\(\s*firstTimeRoleHolders \?\? null,\s*effectiveCanManage,\s*myId,?\s*\)/,
		);
	});

	// protects=the panel's inputs carry the preview-aware officer flag and the viewer's id; fails_when=isOfficer is fed canManage or true, or viewerMemberId is dropped; no_claim=what the panel renders
	it("hands the panel isOfficer: effectiveCanManage and viewerMemberId: myId", () => {
		const ctx =
			route.match(/const firstTimeContext = \{[\s\S]*?\};/)?.[0] ?? "";
		expect(ctx).toMatch(/isOfficer:\s*effectiveCanManage/);
		expect(ctx).toMatch(/viewerMemberId:\s*myId/);
	});
});
