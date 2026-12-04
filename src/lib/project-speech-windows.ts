/**
 * Default Min/Max minutes for a speech, from its Pathways project (#1674).
 *
 * PROVENANCE: the "Speech Length" line of each project's TI evaluation form.
 * All 64 PDFs linked from `evaluation-resources.ts` were downloaded on
 * 2026-12-03 and read with `pdftotext`; that covers all 60 catalog project
 * names plus the generic form. PINNED by hand like `evaluation-resources.ts`,
 * not derived from it. Issue #1674 has the table.
 *
 * A project whose form gives options or two speeches (Focus on the Positive,
 * Planning and Implementing, Manage Projects Successfully, Team Building,
 * Reaching Consensus, Leading in Difficult Situations) defaults to 5-7; the
 * maintainer decided that on 2026-12-03 and the club can override. Create a
 * Podcast and The Power of Humor use the in-club 2-3 part.
 *
 * Client-safe: no db, no server imports. Pure.
 */

export type ProjectSpeechWindow = { min: number; max: number };

/** The house default: a speech with no project, or a 5-7 project. */
export const DEFAULT_SPEECH_WINDOW: ProjectSpeechWindow = { min: 5, max: 7 };

const FIVE_TO_SEVEN = [
	"Active Listening",
	"Building a Social Media Presence",
	"Communicate Change",
	"Connect with Storytelling",
	"Connect with Your Audience",
	"Creating Effective Visual Aids",
	"Develop a Communication Plan",
	"Develop Your Vision",
	"Effective Body Language",
	"Engage Your Audience with Humor",
	"Evaluation and Feedback",
	"High Performance Leadership",
	"Improvement Through Positive Coaching",
	"Inspire Your Audience",
	"Introduction to Toastmasters Mentoring",
	"Introduction to Vocal Variety and Body Language",
	"Know Your Sense of Humor",
	"Leading in Your Volunteer Organization",
	"Leading Your Team",
	"Lessons Learned",
	"Make Connections Through Networking",
	"Manage Change",
	"Manage Successful Events",
	"Managing Time",
	"Motivate Others",
	"Negotiate the Best Outcome",
	"Persuasive Speaking",
	"Prepare for an Interview",
	"Present a Proposal",
	"Public Relations Strategies",
	"Researching and Presenting",
	"Successful Collaboration",
	"Understanding Conflict Resolution",
	"Understanding Emotional Intelligence",
	"Understanding Vocal Variety",
	"Understanding Your Communication Style",
	"Understanding Your Leadership Style",
	"Using Descriptive Language",
	"Using Presentation Software",
	"Writing a Speech with Purpose",
	// Ambiguous forms, decided 5-7 (#1674).
	"Focus on the Positive",
	"Planning and Implementing",
	"Manage Projects Successfully",
	"Team Building",
	"Reaching Consensus",
	"Leading in Difficult Situations",
];

const OTHER_WINDOWS: Record<string, ProjectSpeechWindow> = {
	"Ice Breaker": { min: 4, max: 6 },
	"Deliver Social Speeches": { min: 3, max: 4 },
	"Write a Compelling Blog": { min: 2, max: 3 },
	"The Power of Humor in an Impromptu Speech": { min: 2, max: 3 },
	"Create a Podcast": { min: 2, max: 3 },
	"Lead in Any Situation": { min: 8, max: 10 },
	"Reflect on Your Path": { min: 10, max: 12 },
	"Managing a Difficult Audience": { min: 10, max: 15 },
	"Question-and-Answer Session": { min: 15, max: 20 },
	"Deliver Your Message with Humor": { min: 18, max: 22 },
	"Prepare to Speak Professionally": { min: 18, max: 22 },
	"Manage Online Meetings": { min: 20, max: 25 },
	"Ethical Leadership": { min: 20, max: 40 },
	"Moderate a Panel Discussion": { min: 20, max: 40 },
};

/** Strip the `(Legacy)` suffix and case: how a project name is looked up. */
export const projectWindowKey = (name: string): string =>
	name
		.replace(/\s*\(Legacy\)\s*$/i, "")
		.trim()
		.toLowerCase();

export const PROJECT_SPEECH_WINDOWS: ReadonlyMap<string, ProjectSpeechWindow> =
	new Map([
		...FIVE_TO_SEVEN.map((n): [string, ProjectSpeechWindow] => [
			projectWindowKey(n),
			DEFAULT_SPEECH_WINDOW,
		]),
		...Object.entries(OTHER_WINDOWS).map(
			([n, w]): [string, ProjectSpeechWindow] => [projectWindowKey(n), w],
		),
	]);

/** The window for a catalog project name; 5-7 for none or an unknown name. */
export function speechWindowForProject(
	name: string | null | undefined,
): ProjectSpeechWindow {
	if (!name) return DEFAULT_SPEECH_WINDOW;
	return (
		PROJECT_SPEECH_WINDOWS.get(projectWindowKey(name)) ?? DEFAULT_SPEECH_WINDOW
	);
}

/**
 * The window for a picked project id, looked up in the picker's paths; 5-7 for
 * no pick (clearing a project resets) or an id the paths do not hold. The one
 * lookup both speech editors share.
 */
export function windowForProjectId(
	paths: ReadonlyArray<{
		projects: ReadonlyArray<{ id: string; name: string }>;
	}>,
	id: string | null,
): ProjectSpeechWindow {
	for (const path of paths)
		for (const p of path.projects)
			if (p.id === id) return speechWindowForProject(p.name);
	return DEFAULT_SPEECH_WINDOW;
}
