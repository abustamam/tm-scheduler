import { describe, expect, it } from "vitest";
import {
	MAX_TABLE_TOPICS_SPEAKERS,
	SPEAKER_NAME_MAX,
	TABLE_TOPICS_CAP_MESSAGE,
} from "./table-topics-timer-speakers";

describe("the Timer's Table Topics speaker bounds (#1696)", () => {
	it("pins the absolute values, so raising either needs this test changed", () => {
		// protects=the 20-speaker cap and the 80-character name limit stay what the maintainer approved; fails_when=either constant is raised or lowered; no_claim=where the constants are enforced (timings.integration.test.ts, the guard test)
		expect(MAX_TABLE_TOPICS_SPEAKERS).toBe(20);
		expect(SPEAKER_NAME_MAX).toBe(80);
		expect(TABLE_TOPICS_CAP_MESSAGE).toBe(
			"This meeting already has 20 Table Topics speakers.",
		);
	});
});
