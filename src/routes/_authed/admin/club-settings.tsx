import {
	createFileRoute,
	Link,
	redirect,
	useRouter,
} from "@tanstack/react-router";
import { Download, Loader2 } from "lucide-react";
import {
	type ChangeEvent,
	lazy,
	Suspense,
	useEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { toast } from "sonner";
import { AreaNotice } from "#/components/club/area-notice";
import { CharterSettings } from "#/components/club/charter-settings";
import {
	archivedCurrentOption,
	VenuePicker,
} from "#/components/club/venue-picker";
import { PageContainer } from "#/components/page-container";
import { Button } from "#/components/ui/button";
import { Input } from "#/components/ui/input";
import { Label } from "#/components/ui/label";
import {
	AGENDA_LAYOUT_HINTS,
	AGENDA_LAYOUT_LABELS,
	AGENDA_LAYOUTS,
	type AgendaLayout,
} from "#/lib/agenda-layouts";
import { CONTACT_MAILTO } from "#/lib/brand";
import { GE_LOCKED_MESSAGE } from "#/lib/club-agendas-copy";
import { clubExportUrl, exportLinkAllowed } from "#/lib/club-export-url";
import {
	ALLOWED_LOGO_MIME_TYPES,
	isAllowedLogoMime,
	MAX_LOGO_BYTES,
	MAX_LOGO_DIMENSION,
	MAX_LOGO_KB,
} from "#/lib/club-logo-limits";
import { clubLogoUrl } from "#/lib/club-logo-url";
import { REBUILD_CONFIRM } from "#/lib/demo-club-copy";
import {
	effectiveAdminClub,
	effectiveAdminClubFor,
} from "#/lib/effective-admin";
import {
	type ImageDimensions,
	readImageDimensions,
} from "#/lib/image-dimensions";
import {
	JOIN_URL_NOT_A_LINK_MESSAGE,
	MEETING_LIMITS,
} from "#/lib/meeting-limits";
import { navPageTitle } from "#/lib/page-title";
import { normalizePresentationUrl } from "#/lib/presentation-url";
import {
	formatTableTopicsClock,
	MAX_TABLE_TOPICS_SECONDS,
	refusalAfterEdit,
	TABLE_TOPICS_DEFAULT_TIMING,
	type TableTopicsField,
	type TableTopicsRefusal,
	tableTopicsClockText,
	validateTableTopicsForm,
} from "#/lib/table-topics-limits";
import {
	getClubLogoMeta,
	removeClubLogoFn,
	uploadClubLogo,
} from "#/server/club-logo";
import {
	applyDefaultJoinUrl,
	countMeetingsWithoutJoinUrl,
	getClubProfileSettings,
	loadClubAgendaSettings,
	loadClubCharter,
	loadClubTimezoneSettings,
	resetDemoClubFromClub,
	updateClubAgendaSettings,
	updateClubProfile,
	updateClubTimezone,
} from "#/server/clubs";

// Client-side pre-checks only — fast feedback before the upload round-trip.
// The server (`src/server/club-logo-logic.ts`) is the authoritative check: the
// same limits, the same header parser, plus a magic-byte sniff this client
// doesn't repeat. Nothing here is re-declared; why that matters is in
// `#/lib/club-logo-limits`.

/**
 * The selected image's intrinsic size, or null when we can't tell.
 *
 * Reads the file's HEADER through the same `#/lib/image-dimensions` parser the
 * server runs, rather than decoding the image. `createImageBitmap` was the
 * first cut of this and was the wrong tool twice over: it cost 52.9 ms and
 * 244 MB of renderer RSS on the 8000x8000 / 243 KiB PNG the cap exists for
 * (measured in headless Chrome) — a full decode, on the REJECT path, to learn
 * two numbers — and being a different implementation from the server's parser
 * it could disagree with it about the same file, silently, with every gate
 * green. One shared function removes both problems.
 *
 * The WHOLE file is read, not a prefix: the parser walks to IEND to prove the
 * structure, so a truncated slice returns null. That is affordable because the
 * byte cap is checked before this runs, so `file` is already under
 * `MAX_LOGO_BYTES` — 256 KiB of `ArrayBuffer`, no decode, nothing retained.
 *
 * Null means "don't block". This is a shortcut to the error message, never the
 * gate: the server re-runs this exact parser plus a magic-byte sniff, and its
 * messages distinguish "not a valid PNG or JPEG" from a size problem.
 */
async function readImageSize(file: File): Promise<ImageDimensions | null> {
	try {
		const bytes = new Uint8Array(await file.arrayBuffer());
		return readImageDimensions(bytes, file.type);
	} catch {
		return null;
	}
}

/** Read a File into the base64 string the upload server fn expects (no data: prefix). */
async function fileToBase64(file: File): Promise<string> {
	const buffer = await file.arrayBuffer();
	const bytes = new Uint8Array(buffer);
	let binary = "";
	for (let i = 0; i < bytes.length; i++) {
		binary += String.fromCharCode(bytes[i]);
	}
	return btoa(binary);
}

/**
 * Every user-visible string in the Club logo section, in one place.
 *
 * ADR-0024 constraint 1 forbids naming any trademark in this feature's copy.
 * `club-logo-copy.guard.test.ts` greps THIS BLOCK rather than the whole file,
 * because the file legitimately says "Toastmaster of the Day" elsewhere
 * (nominative use, ADR-0024 decision 2). Keep all logo copy here so the guard
 * stays enforceable — a string inlined in JSX escapes it.
 *
 * Every limit named in this copy is INTERPOLATED from `#/lib/club-logo-limits`,
 * never typed out (#504). A hardcoded "up to 256KB" is a second declaration of
 * the cap wearing prose, and it goes stale the same silent way the constants
 * did. `club-settings.test.tsx`'s "logo copy is derived from the shared limits"
 * block asserts these strings still contain the values the checks use AND that
 * the help text reaches the DOM — the string alone proves nothing to a user.
 */
export const CLUB_LOGO_COPY = {
	sectionTitle: "Club logo",
	// Names every surface, not just print. This said "Shown on the printed
	// meeting agenda." until #725 put the mark on the projected splashes and in
	// the export, at which point an officer reading it had no reason to upload a
	// logo for the thing the ROOM sees. A club deciding whether to upload one is
	// the only reader this line has, so it has to list where the upload lands.
	// Adding a surface? Add it here — ADR-0024 has the full list.
	sectionDescription:
		"Shown on the printed agenda, role sheets and Word of the Day poster, on the projected slides, and in the .pptx export.",
	currentLabel: "Current logo",
	uploadCta: "Upload a logo",
	replaceCta: "Replace logo",
	emptyState: "No logo set yet.",
	selectedFilePrefix: "Selected: ",
	helpText: `PNG or JPEG. Max ${MAX_LOGO_KB} KB, and no larger than ${MAX_LOGO_DIMENSION} x ${MAX_LOGO_DIMENSION} pixels.`,
	attestationLabel: "I confirm my club is authorized to use this image.",
	responsibilityNote:
		"Your club is responsible for the image it uploads. Questions?",
	contactLinkText: "Contact us.",
	saveCta: "Save club logo",
	removeCta: "Remove logo",
	uploadSuccess: "Club logo saved.",
	removeSuccess: "Club logo removed.",
	typeError: "Club logo must be a PNG or JPEG image.",
	sizeError: `Club logo must be ${MAX_LOGO_KB} KB or smaller.`,
	// A function, so the client can name the size it measured the way the server
	// does (`club-logo-logic.ts` appends the same parenthetical). The two paths
	// are both live for one file — a browser this parser can't read falls through
	// to the server — so they should read as one message, not two.
	dimensionError: (size: ImageDimensions | null) =>
		`Club logo must be ${MAX_LOGO_DIMENSION} x ${MAX_LOGO_DIMENSION} pixels or smaller${
			size ? ` (this one is ${size.width} x ${size.height})` : ""
		}.`,
	genericError: "Something went wrong.",
} as const;

/** The one search key this route reads (#685) — see `validateSearch` below.
 *  Local, like every other route's search type here: nothing imports it. */
type ClubSettingsSearch = { club?: string };

export const Route = createFileRoute("/_authed/admin/club-settings")({
	/**
	 * `?club=<uuid>` names the club to show, for a caller that already knows one
	 * (#685). Optional and defaulted to `undefined`, so the two global-navigation
	 * links — the app-shell nav item and the command palette, both of which have
	 * no club in hand — keep resolving from workspace context exactly as before.
	 *
	 * The value is a club UUID. NOT a slug — `/club/$clubId` canonicalises its
	 * segment to the club's slug (`resolveClubOrRedirect`), so a caller reading
	 * that URL must send the resolved `clubUuid` instead; sending the slug
	 * matches no club here and bounces the viewer to `/dashboard`. That is
	 * exactly the regression the first cut of #685 shipped.
	 *
	 * Not validated as a uuid here on purpose: `beforeLoad` matches the value
	 * against the viewer's own club list, so a malformed id simply finds nothing
	 * and is refused by the same branch that refuses a real club they have no
	 * rights on. A second shape check would be a second place to keep in step.
	 */
	validateSearch: (search: Record<string, unknown>): ClubSettingsSearch => ({
		club: typeof search.club === "string" ? search.club : undefined,
	}),
	beforeLoad: ({ context, search }) => {
		// ONE resolution, returned into route context and read by both the loader
		// and the component below. The guard admitting one club while the loader
		// rendered another is the failure mode this shape exists to make
		// unreachable.
		//
		// An explicit `?club` is matched against the viewer's OWN admin clubs and
		// REFUSED when it doesn't resolve — never silently swapped for the
		// context-resolved club, which would reinstate #685 in a harder-to-see
		// form (the officer lands on the wrong club's settings again, now
		// believing the link is fixed). The refusal is the same `/dashboard`
		// bounce the route already gives a non-admin.
		const adminClub = search.club
			? effectiveAdminClubFor(context, search.club)
			: effectiveAdminClub(context);
		if (!adminClub) {
			throw redirect({ to: "/dashboard" });
		}
		return { adminClub };
	},
	loader: async ({ context }) => {
		const [profile, agenda, logoMeta, timezone, charter, areaNotice] =
			await Promise.all([
				getClubProfileSettings({ data: context.adminClub.clubId }),
				loadClubAgendaSettings({ data: context.adminClub.clubId }),
				// Degrades to "no logo" rather than blanking the whole settings page,
				// matching the five public logo loaders, which already catch. It
				// matters across a rolling deploy: a server fn's URL is derived from
				// file+name, not content, so a tab left open across #504's POST->GET
				// flip keeps POSTing to a URL that now answers 405.
				getClubLogoMeta({ data: { clubId: context.adminClub.clubId } }).catch(
					() => null,
				),
				loadClubTimezoneSettings({ data: context.adminClub.clubId }),
				// Charter status (#944). Non-fatal like the logo: a failed read hides
				// the Charter section rather than blanking the settings page, which
				// is also what a tab loaded before this fn existed gets.
				loadClubCharter({ data: context.adminClub.clubId }).catch(() => null),
				// The Area Director notice (#1118). Non-fatal like the charter above.
				// Imported here, not at the top, like the promo template below: this
				// page's component tests stub every server module they import by hand
				// and run the component, never this loader, so a top-level import
				// would load `#/db` under jsdom for tests that never call it.
				import("#/server/club-area-notice")
					.then(({ loadClubAreaNotice }) =>
						loadClubAreaNotice({ data: context.adminClub.clubId }),
					)
					.catch(() => null),
			]);
		// The blast template (#931). Imported here rather than at the top so the
		// promo module stays out of this page's first chunk; the editor that
		// reads it is lazy for the same reason. Non-fatal, like the logo above:
		// a failed read hides the Promote section rather than blanking the whole
		// settings page (including across a rolling deploy).
		const promoTemplate = await import("#/server/promo")
			.then(({ getPromoTemplate }) =>
				getPromoTemplate({ data: context.adminClub.clubId }),
			)
			.catch(() => null);
		// The guest invite drafts (#1547): same shape, same reason. A failed read
		// hides the "Guest invites" section only.
		const guestInviteTemplates = await import("#/server/guest-invite-template")
			.then(({ getGuestInviteTemplates }) =>
				getGuestInviteTemplates({ data: context.adminClub.clubId }),
			)
			.catch(() => null);
		// The club's venues, archived included (#1703). Imported here for the same
		// reason as the promo template, and non-fatal like it: a failed read hides
		// the Venues section and the default picker, and leaves the stored default
		// as it is.
		const venues = await import("#/server/venues")
			.then(({ listClubVenues }) =>
				listClubVenues({
					data: { clubId: context.adminClub.clubId, includeArchived: true },
				}),
			)
			.catch(() => null);
		return {
			profile,
			agenda,
			logoMeta,
			timezone,
			venues,
			promoTemplate,
			guestInviteTemplates,
			charter,
			areaNotice,
		};
	},
	component: ClubSettings,
	head: ({ match }) => ({
		meta: [
			{
				title: navPageTitle("/admin/club-settings", match.context),
			},
		],
	}),
});

const textareaClass =
	"flex w-full rounded-md border border-input bg-transparent px-3 py-2 text-base shadow-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring md:text-sm";

/**
 * Native <select> styled to match the shadcn <Input> (there is no shadcn Select
 * in `ui/`).
 *
 * Tracks `input.tsx`'s CURRENT classes rather than copying the older string in
 * `/admin/roles`, `/admin/schedule` and `/admin/meetings/batch`, which has
 * drifted: those three predate the `shadow-xs` / 3px tinted focus ring /
 * `dark:bg-input/30` styling and sit among other selects, where the difference
 * is invisible. This select sits directly among Input-styled text fields
 * (District, Meeting schedule, Default country code), so a thin single-colour
 * focus ring and a flat dark background read as a bug. Those three copies are
 * recorded in TODOS.md rather than changed here.
 *
 * `text-base md:text-sm`, not a bare `text-sm`: iOS Safari auto-zooms the page
 * when a form control under 16px takes focus, and this control opens a
 * 400-entry picker — the one place on the page where that zoom is most
 * disruptive.
 */
const selectClass =
	"flex h-9 w-full min-w-0 rounded-md border border-input bg-transparent px-3 py-1 text-base shadow-xs transition-[color,box-shadow] outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 md:text-sm dark:bg-input/30";

/**
 * "America/Chicago (GMT-5)" — the offset is what makes a 400-entry list
 * pickable, since an admin knows their offset far better than which IANA city
 * names their zone.
 *
 * Offsets are CURRENT, not fixed: a zone on summer time shows its summer
 * offset, which is the one that matches the admin's clock as they read it. The
 * zone id is what gets stored either way, so the label drifting across a DST
 * boundary changes nothing about the setting.
 *
 * The `try` is for a zone the SERVER's ICU lists and this browser's does not
 * resolve (the two builds' alias tables differ — see `CLUB_TIMEZONES`); such an
 * option stays selectable, just without an offset.
 *
 * Called only by `ZoneOptions`, and only once hydration has finished, so it
 * always runs in the BROWSER: the server's tz data never reaches a label
 * (#1030). Exported so its degraded paths are reachable from a test, since both
 * depend on how the browser's `Intl` answers.
 */
export function zoneLabel(zone: string): string {
	const name = zoneName(zone);
	try {
		const offset = new Intl.DateTimeFormat("en-US", {
			timeZone: zone,
			timeZoneName: "shortOffset",
		})
			.formatToParts(new Date())
			.find((p) => p.type === "timeZoneName")?.value;
		return offset ? `${name} (${offset})` : name;
	} catch {
		return name;
	}
}

/** The zone id as words, with no offset: all the server renders (#1030). */
function zoneName(zone: string): string {
	return zone.replace(/_/g, " ");
}

const noSubscription = () => () => {};

/**
 * The time-zone picker's `<option>` list, offsets added only AFTER hydration
 * (#1030).
 *
 * An offset comes from tz data, and the server's Node and the admin's browser
 * each ship their own. They disagree: Node's ICU spells UTC+0 `GMT` where
 * Chrome spells it `GMT+0`, and on production the server put Africa/Casablanca
 * and Africa/El Aaiun at GMT+0 while Chrome put them at GMT+1. So any offset in
 * the SERVER's HTML is a hydration mismatch (React #418) on some pair of
 * machines, and no spelling of the number can fix a disagreement about the
 * number itself.
 *
 * The server render and the hydrating render therefore both print the bare zone
 * name (`getServerSnapshot` is what React reads while hydrating), and React
 * re-renders with the browser's offsets straight after. The browser's answer is
 * the one worth showing anyway: it matches the clock the admin is reading. The
 * stored value is the zone id either way.
 *
 * Exported so `club-settings-zone-hydration.test.tsx` can hydrate it under two
 * disagreeing `Intl`s without mounting the whole route.
 */
export function ZoneOptions({ zones }: { zones: readonly string[] }) {
	const hydrated = useSyncExternalStore(
		noSubscription,
		() => true,
		() => false,
	);
	/**
	 * Memoized because this component re-renders with its parent: it is not
	 * wrapped in `memo`, and the route keeps the lead-time input and three
	 * checkboxes as its own state, so every keystroke and toggle there renders
	 * this again. Without the memo each one would rebuild ~420 labels, each
	 * constructing an `Intl.DateTimeFormat` (~28ms measured). `zones` is loader
	 * data and referentially stable, so the list is built twice per load: bare
	 * names for hydration, then once with offsets.
	 */
	const options = useMemo(
		() =>
			zones.map((z) => ({
				value: z,
				label: hydrated ? zoneLabel(z) : zoneName(z),
			})),
		[zones, hydrated],
	);
	return options.map((o) => (
		<option key={o.value} value={o.value}>
			{o.label}
		</option>
	));
}

const VenuesSection = lazy(() =>
	import("#/components/club/venues-section").then((m) => ({
		default: m.VenuesSection,
	})),
);

const PromoTemplateEditor = lazy(() =>
	import("#/components/club/promo-template-editor").then((m) => ({
		default: m.PromoTemplateEditor,
	})),
);

const GuestInviteTemplateEditor = lazy(() =>
	import("#/components/club/guest-invite-template-editor").then((m) => ({
		default: m.GuestInviteTemplateEditor,
	})),
);

/**
 * The demo club's reset card (#1200). Rendered only when the loader's club row
 * has `isDemo`, which is DISPLAY only: `resetDemoClubFromClub` refuses a club that
 * is not the demo club and a caller who is not its admin, whatever this page
 * shows. The warning is the one the superadmin console confirms with.
 *
 * The reset deletes this club and builds a new one, so the club the page is
 * showing stops existing. `/` is where the active-club cookie falls back to the
 * presenter's new demo club, as in the club switcher.
 */
function DemoResetCard({ clubId }: { clubId: string }) {
	const router = useRouter();
	const [busy, setBusy] = useState(false);

	async function onReset() {
		if (busy || !window.confirm(REBUILD_CONFIRM)) return;
		setBusy(true);
		try {
			await resetDemoClubFromClub({ data: { clubId } });
			toast.success("Rebuilt the demo club.");
			await router.navigate({ to: "/", replace: true });
			// After the navigation, never before: invalidating first would re-run
			// this page's loaders for the club that no longer exists.
			await router.invalidate();
		} catch (err) {
			toast.error(
				err instanceof Error ? err.message : "Couldn't rebuild the demo club.",
			);
			setBusy(false);
		}
	}

	return (
		<section
			aria-labelledby="demo-reset-heading"
			className="space-y-3 rounded-xl border border-dashed border-border bg-surface-soft p-4"
		>
			<h2 id="demo-reset-heading" className="text-sm font-bold">
				Demo club
			</h2>
			<p className="text-sm text-muted-foreground">{REBUILD_CONFIRM}</p>
			<Button type="button" variant="outline" onClick={onReset} disabled={busy}>
				{busy ? <Loader2 className="size-4 animate-spin" /> : "Reset demo club"}
			</Button>
		</section>
	);
}

/**
 * "Apply to N upcoming meetings without a link" (#1534). Shown only while a
 * default is saved and some upcoming meeting lacks a link. N comes from the
 * server, and the write re-checks the null.
 */
function ApplyDefaultJoinUrl({
	clubId,
	defaultJoinUrl,
}: {
	clubId: string;
	defaultJoinUrl: string | null;
}) {
	const [count, setCount] = useState(0);
	const [busy, setBusy] = useState(false);
	useEffect(() => {
		if (!defaultJoinUrl) {
			setCount(0);
			return;
		}
		let live = true;
		countMeetingsWithoutJoinUrl({ data: clubId })
			.then((n) => {
				if (live) setCount(n);
			})
			.catch(() => {
				if (live) setCount(0);
			});
		return () => {
			live = false;
		};
	}, [clubId, defaultJoinUrl]);
	if (!defaultJoinUrl || count === 0) return null;
	async function apply() {
		setBusy(true);
		try {
			const { updated } = await applyDefaultJoinUrl({ data: { clubId } });
			toast.success(
				`Added the link to ${updated} upcoming meeting${updated === 1 ? "" : "s"}.`,
			);
			setCount(await countMeetingsWithoutJoinUrl({ data: clubId }));
		} catch (err) {
			toast.error(err instanceof Error ? err.message : "Something went wrong.");
		} finally {
			setBusy(false);
		}
	}
	return (
		<Button type="button" variant="outline" onClick={apply} disabled={busy}>
			{busy ? <Loader2 className="size-4 animate-spin" /> : null}
			Apply to {count} upcoming meeting{count === 1 ? "" : "s"} without a link
		</Button>
	);
}

function ClubSettings() {
	const { adminClub, impersonating } = Route.useRouteContext();
	// "View as this club" passes this page's admin-view reads but not the admin
	// write the guest invite editor's Save runs.
	const viewingReadOnly = !exportLinkAllowed(impersonating, adminClub.clubId);
	const {
		profile,
		agenda,
		logoMeta,
		timezone,
		venues,
		promoTemplate,
		guestInviteTemplates,
		charter,
		areaNotice,
	} = Route.useLoaderData();
	const router = useRouter();
	const [submitting, setSubmitting] = useState(false);
	const [geIntroduces, setGeIntroduces] = useState(
		agenda.geIntroducesFunctionaries,
	);
	const [digitalVoting, setDigitalVoting] = useState(
		agenda.digitalVotingEnabled,
	);
	const [printLayout, setPrintLayout] = useState<AgendaLayout>(
		agenda.defaultPrintLayout,
	);
	const [savingAgenda, setSavingAgenda] = useState(false);
	// Held as the TEXT the admin typed, not as parsed seconds: a controlled
	// number field that reformats mid-keystroke fights the person typing "2:30"
	// the moment they have typed "2:". Seeded through `tableTopicsClockText`
	// rather than by an inline conditional, because nothing in this file is
	// reachable from vitest and the rule it carries — a null column renders EMPTY,
	// never `0:00` — is the difference between "this club states no window" and
	// "this club's minimum is zero seconds" (#679).
	const [ttMin, setTtMin] = useState(
		tableTopicsClockText(agenda.tableTopicsMinSeconds),
	);
	const [ttMax, setTtMax] = useState(
		tableTopicsClockText(agenda.tableTopicsMaxSeconds),
	);
	/** The last refusal, kept WHOLE rather than as a field name. The toast says
	 *  the sentence once and disappears; the field keeps `aria-invalid` but a bare
	 *  red border is not a reason, so the message is also rendered under the input
	 *  it belongs to and pointed at by `aria-describedby`. */
	const [ttRefusal, setTtRefusal] = useState<TableTopicsRefusal | null>(null);
	/** Which refusal survives an edit is `refusalAfterEdit`'s rule, not this
	 *  file's — see it for why touching the OTHER field must leave the marker
	 *  standing. Written inline here in the first cut of #679, which is the exact
	 *  mistake #679 exists to correct, one scale down. */
	const clearTtRefusal = (field: TableTopicsField) =>
		setTtRefusal((prev) => refusalAfterEdit(prev, field));
	const [zone, setZone] = useState(timezone.timezone);
	const [savingZone, setSavingZone] = useState(false);
	const [logoFile, setLogoFile] = useState<File | null>(null);
	const [logoAttested, setLogoAttested] = useState(false);
	// Monotonic selection counter — see `onLogoFileChange`. A ref, not state: it
	// must not re-render, and a superseded pick has to read the CURRENT value
	// after its await, which a captured state value cannot give it.
	const logoPickSeq = useRef(0);
	const [uploadingLogo, setUploadingLogo] = useState(false);
	const [removingLogo, setRemovingLogo] = useState(false);

	const logoSrc = logoMeta
		? clubLogoUrl(adminClub.clubId, logoMeta.updatedAt)
		: null;

	async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
		e.preventDefault();
		const form = new FormData(e.currentTarget);
		const defaultJoinUrl = String(form.get("defaultJoinUrl") ?? "").trim();
		// Refuse a typo rather than store null: the server normalizes "tbd" to
		// nothing, and the link would look saved and be gone (#1534).
		if (defaultJoinUrl && normalizePresentationUrl(defaultJoinUrl) === null) {
			toast.error(JOIN_URL_NOT_A_LINK_MESSAGE);
			return;
		}
		setSubmitting(true);
		try {
			await updateClubProfile({
				data: {
					clubId: adminClub.clubId,
					district: String(form.get("district") ?? ""),
					mission: String(form.get("mission") ?? ""),
					meetingSchedule: String(form.get("meetingSchedule") ?? ""),
					// The picker's pair (#1703). Absent when the venues did not load:
					// the stored default is then left alone.
					...(form.get("defaultVenueId") === null
						? {}
						: {
								defaultVenueId: String(form.get("defaultVenueId")) || null,
								defaultRoom:
									String(form.get("defaultRoom") ?? "").trim() || null,
							}),
					defaultJoinUrl,
					defaultCountryCode: String(form.get("defaultCountryCode") ?? ""),
				},
			});
			toast.success("Club profile saved.");
			await router.invalidate();
		} catch (err) {
			toast.error(err instanceof Error ? err.message : "Something went wrong.");
		} finally {
			setSubmitting(false);
		}
	}

	async function onSaveAgenda(e: React.FormEvent<HTMLFormElement>) {
		e.preventDefault();
		// Validated BEFORE the request, so a typo is caught where the admin can see
		// which field is wrong rather than coming back as a server error on a form
		// that has already been submitted. The four branches used to be written out
		// here, where nothing can test them — and the ceiling check was missing for
		// exactly as long as that was true (#679).
		const result = validateTableTopicsForm(ttMin, ttMax);
		if (!result.ok) {
			setTtRefusal({ field: result.field, message: result.message });
			toast.error(result.message);
			return;
		}
		setTtRefusal(null);
		setSavingAgenda(true);
		try {
			await updateClubAgendaSettings({
				data: {
					clubId: adminClub.clubId,
					geIntroducesFunctionaries: geIntroduces,
					tableTopicsMinSeconds: result.minSeconds,
					tableTopicsMaxSeconds: result.maxSeconds,
					digitalVotingEnabled: digitalVoting,
					defaultPrintLayout: printLayout,
				},
			});
			toast.success("Agenda settings saved.");
			await router.invalidate();
		} catch (err) {
			toast.error(err instanceof Error ? err.message : "Something went wrong.");
		} finally {
			setSavingAgenda(false);
		}
	}

	async function onSaveTimezone(e: React.FormEvent<HTMLFormElement>) {
		e.preventDefault();
		setSavingZone(true);
		try {
			await updateClubTimezone({
				data: { clubId: adminClub.clubId, timezone: zone },
			});
			toast.success("Time zone saved.");
			await router.invalidate();
		} catch (err) {
			toast.error(err instanceof Error ? err.message : "Something went wrong.");
		} finally {
			setSavingZone(false);
		}
	}

	async function onLogoFileChange(e: ChangeEvent<HTMLInputElement>) {
		const file = e.target.files?.[0] ?? null;
		// Allow re-selecting the same file later (onChange won't fire otherwise).
		e.target.value = "";
		if (!file) return;

		// A rejected pick must not leave the PREVIOUS one staged. The native input
		// was just cleared above, so a surviving "Selected: old.png" is the only
		// thing on screen saying what Save would send — and it would send a file
		// the admin thinks they replaced, still carrying its earlier attestation.
		function reject(message: string) {
			toast.error(message);
			setLogoFile(null);
			setLogoAttested(false);
		}

		// Fast client-side feedback only — the server re-checks all three (and
		// adds a magic-byte sniff this client can't do), so a check removed here
		// can only make the error slower to surface, never let a bad file through.
		if (!isAllowedLogoMime(file.type)) {
			reject(CLUB_LOGO_COPY.typeError);
			return;
		}
		if (file.size > MAX_LOGO_BYTES) {
			reject(CLUB_LOGO_COPY.sizeError);
			return;
		}
		// The pixel cap, which the client didn't know about at all until #504:
		// bytes don't bound dimensions (a 4000x3000 transparent PNG fits inside
		// the byte cap easily), so without this the admin base64s the whole file
		// and learns it's too big only from the server's reply.
		//
		// `pick` guards re-entrancy: reading the file is async, so a second
		// selection can start before this one resolves and the two would commit in
		// RESOLUTION order rather than selection order.
		const pick = ++logoPickSeq.current;
		const size = await readImageSize(file);
		if (pick !== logoPickSeq.current) return;
		if (
			size &&
			(size.width > MAX_LOGO_DIMENSION || size.height > MAX_LOGO_DIMENSION)
		) {
			reject(CLUB_LOGO_COPY.dimensionError(size));
			return;
		}
		setLogoFile(file);
		// Re-required for the new file, including a replacement of an existing logo.
		setLogoAttested(false);
	}

	async function onUploadLogo(e: React.FormEvent<HTMLFormElement>) {
		e.preventDefault();
		if (!logoFile || !logoAttested) return;
		setUploadingLogo(true);
		try {
			const base64 = await fileToBase64(logoFile);
			await uploadClubLogo({
				data: {
					clubId: adminClub.clubId,
					base64,
					mime: logoFile.type,
					attested: logoAttested,
				},
			});
			toast.success(CLUB_LOGO_COPY.uploadSuccess);
			setLogoFile(null);
			setLogoAttested(false);
			await router.invalidate();
		} catch (err) {
			toast.error(
				err instanceof Error ? err.message : CLUB_LOGO_COPY.genericError,
			);
		} finally {
			setUploadingLogo(false);
		}
	}

	async function onRemoveLogo() {
		setRemovingLogo(true);
		try {
			await removeClubLogoFn({ data: { clubId: adminClub.clubId } });
			toast.success(CLUB_LOGO_COPY.removeSuccess);
			await router.invalidate();
		} catch (err) {
			toast.error(
				err instanceof Error ? err.message : CLUB_LOGO_COPY.genericError,
			);
		} finally {
			setRemovingLogo(false);
		}
	}

	return (
		<PageContainer className="space-y-4">
			<div>
				<h1 className="font-display text-3xl font-semibold tracking-[-0.02em]">
					Club settings
				</h1>
				<p className="text-sm text-muted-foreground">
					District, mission, and meeting schedule for{" "}
					{profile?.name ?? adminClub.name}. These appear on the printable
					meeting agenda. Leave a field blank to omit it.
				</p>
			</div>

			<AreaNotice notice={areaNotice} />

			<form onSubmit={onSubmit} className="max-w-xl space-y-4">
				<div className="space-y-2">
					<Label htmlFor="district">District</Label>
					<Input
						id="district"
						name="district"
						defaultValue={profile?.district ?? ""}
						placeholder="e.g. District 39"
					/>
				</div>
				<div className="space-y-2">
					<Label htmlFor="meetingSchedule">Meeting schedule</Label>
					<Input
						id="meetingSchedule"
						name="meetingSchedule"
						defaultValue={profile?.meetingSchedule ?? ""}
						placeholder="e.g. 2nd & 4th Thursday, 6:45–7:45 PM"
					/>
				</div>
				{venues ? (
					<div className="space-y-2">
						<VenuePicker
							idPrefix="default"
							venueFieldName="defaultVenueId"
							roomFieldName="defaultRoom"
							venueLabel="Default meeting venue"
							venues={venues.filter((v) => !v.archived)}
							defaultVenueId={profile?.defaultVenueId ?? null}
							defaultRoom={profile?.defaultRoom ?? null}
							archivedCurrent={archivedCurrentOption(
								venues.filter((v) => !v.archived),
								{
									venueId: profile?.defaultVenueId ?? null,
									label: profile?.defaultLocation ?? null,
								},
							)}
						/>
						<p className="text-xs text-muted-foreground">
							Prefilled on the new-meeting forms, and used for meetings created
							automatically when the schedule has no venue of its own. Add
							venues in the Venues section below.
						</p>
					</div>
				) : null}
				<div className="space-y-2">
					<Label htmlFor="defaultJoinUrl">Default video call link</Label>
					<Input
						id="defaultJoinUrl"
						name="defaultJoinUrl"
						maxLength={MEETING_LIMITS.joinUrl}
						defaultValue={profile?.defaultJoinUrl ?? ""}
						placeholder="e.g. https://zoom.us/j/1234567890"
					/>
					<p className="text-xs text-muted-foreground">
						New meetings start with this link, including the ones the schedule
						creates. You can still change or clear it on one meeting. It is not
						shown on the public club page.
					</p>
					<ApplyDefaultJoinUrl
						clubId={adminClub.clubId}
						defaultJoinUrl={profile?.defaultJoinUrl ?? null}
					/>
				</div>
				<div className="space-y-2">
					<Label htmlFor="mission">Mission</Label>
					<textarea
						id="mission"
						name="mission"
						rows={4}
						defaultValue={profile?.mission ?? ""}
						className={textareaClass}
						placeholder="Your club's mission statement"
					/>
				</div>
				<div className="space-y-2">
					<Label htmlFor="defaultCountryCode">Default country code</Label>
					<Input
						id="defaultCountryCode"
						name="defaultCountryCode"
						defaultValue={profile?.defaultCountryCode ?? ""}
						placeholder="+1"
					/>
					<p className="text-xs text-muted-foreground">
						Added to member and guest phone numbers that don't include a country
						code, so the "Nudge on WhatsApp" links work and the same number
						typed two ways is recognized as one person. Leave blank to use +1
						(US/Canada) — set yours if your club is elsewhere.
					</p>
				</div>
				<Button type="submit" disabled={submitting} className="w-full">
					{submitting ? (
						<Loader2 className="size-4 animate-spin" />
					) : (
						"Save club profile"
					)}
				</Button>
			</form>

			{venues ? (
				<Suspense fallback={null}>
					<VenuesSection
						key={adminClub.clubId}
						clubId={adminClub.clubId}
						venues={venues}
						readOnly={viewingReadOnly}
						onChanged={() => router.invalidate()}
					/>
				</Suspense>
			) : null}

			{charter ? (
				<CharterSettings
					clubId={adminClub.clubId}
					charterStatus={charter.charterStatus}
					charteredAt={charter.charteredAt}
					clubNumber={charter.clubNumber}
					onSaved={() => router.invalidate()}
				/>
			) : null}

			<div className="pt-2">
				<h2 className="font-display text-xl font-semibold tracking-[-0.01em]">
					Time zone
				</h2>
				<p className="text-sm text-muted-foreground">
					The zone your club meets in. Every meeting time, date and deadline in
					the app is shown and interpreted in it.
				</p>
			</div>

			<form onSubmit={onSaveTimezone} className="max-w-xl space-y-4">
				<div className="space-y-2">
					<Label htmlFor="timezone">Time zone</Label>
					<select
						id="timezone"
						name="timezone"
						className={selectClass}
						value={zone}
						onChange={(e) => setZone(e.target.value)}
					>
						<ZoneOptions zones={timezone.zones} />
					</select>
					<p className="text-xs text-muted-foreground">
						Meeting times won't change, but their dates might — dates are shown
						in whichever zone you pick here. If you've already shared a link to
						a meeting, re-share it after saving: the old link may stop working.
					</p>
				</div>
				{/* The label is swapped for a spinner while saving, so a role+name
				    query cannot find this button in exactly the state worth
				    asserting. The testid is the stable handle. */}
				<Button
					type="submit"
					data-testid="save-timezone"
					disabled={savingZone}
					className="w-full"
				>
					{savingZone ? (
						<Loader2 className="size-4 animate-spin" />
					) : (
						"Save time zone"
					)}
				</Button>
			</form>

			<div className="pt-2">
				<h2 className="font-display text-xl font-semibold tracking-[-0.01em]">
					Meeting agenda
				</h2>
				<p className="text-sm text-muted-foreground">
					How your club runs its meeting, on the generated agenda and the
					projected slides.
				</p>
			</div>

			<form onSubmit={onSaveAgenda} className="max-w-xl space-y-4">
				<div className="space-y-2">
					<label className="flex items-center gap-2 text-sm font-semibold">
						<input
							type="checkbox"
							checked={geIntroduces}
							// Locked while the club runs its own default agenda (#910,
							// spec D5): the setting shapes only the STANDARD agenda, so
							// it would change nothing a meeting shows. The server refuses
							// a change too (`updateClubAgendaSettings`); this is the
							// explanation, not the rule.
							disabled={agenda.adopted}
							aria-describedby={agenda.adopted ? "ge-locked-note" : undefined}
							onChange={(e) => setGeIntroduces(e.target.checked)}
						/>
						General Evaluator introduces the functionaries
					</label>
					{agenda.adopted ? (
						<p id="ge-locked-note" className="text-xs text-muted-foreground">
							{GE_LOCKED_MESSAGE}{" "}
							<Link
								to="/admin/agendas"
								search={{ club: adminClub.clubId }}
								className="font-semibold underline"
							>
								Go to Agendas
							</Link>
						</p>
					) : null}
					<p className="text-xs text-muted-foreground">
						Most clubs have the Toastmaster of the Day introduce the Timer,
						Ah-Counter, Grammarian and Vote Counter at the top of the meeting,
						each explaining their own role. Tick this if your General Evaluator
						does it instead. Either way the General Evaluator still calls for
						their reports near the end.
					</p>
				</div>
				<div className="space-y-2 border-t border-border pt-4">
					<label className="flex items-center gap-2 text-sm font-semibold">
						<input
							type="checkbox"
							checked={digitalVoting}
							onChange={(e) => setDigitalVoting(e.target.checked)}
						/>
						Use digital voting (QR ballots)
					</label>
					<p className="text-xs text-muted-foreground">
						Off: no ballot QR on agendas or slides, and no vote panel in the
						Ballot Counter console. Any vote that's open closes when you save.
						Paper voting and recording winners still work. You can also turn it
						off for a single meeting from that meeting's console.
					</p>
				</div>
				<fieldset className="space-y-2 border-t border-border pt-4">
					<legend className="float-left w-full text-sm font-semibold">
						Default print layout
					</legend>
					<p className="clear-left text-xs text-muted-foreground">
						The layout "Print agenda" opens in, for everyone in the club. The
						print page can still switch layouts, and a link you have already
						shared keeps the layout it was copied with.
					</p>
					<div className="space-y-1.5">
						{AGENDA_LAYOUTS.map((id) => (
							<label key={id} className="flex items-center gap-2 text-sm">
								<input
									type="radio"
									name="default-print-layout"
									value={id}
									checked={printLayout === id}
									onChange={() => setPrintLayout(id)}
								/>
								<span className="font-semibold">
									{AGENDA_LAYOUT_LABELS[id]}
								</span>{" "}
								<span className="text-xs text-muted-foreground">
									{AGENDA_LAYOUT_HINTS[id]}
								</span>
							</label>
						))}
					</div>
				</fieldset>
				<div className="space-y-2 border-t border-border pt-4">
					<p className="text-sm font-semibold">Table Topics speaking limits</p>
					<p className="text-xs text-muted-foreground">
						{/* Rendered from the constant, not retyped: this used to be a
						    fourth hand-written copy of "1–2 minutes", so changing the
						    marks would have left the form promising the old window. */}
						Leave both blank to use the standard {TABLE_TOPICS_DEFAULT_TIMING}.
						Set them and your agenda, the projected deck and the Timer's colour
						marks and printed role sheet all switch to your club's own rule —
						the green light at the minimum, red at the maximum, and an answer
						disqualified 30 seconds after red, like every other segment.
					</p>
					{/* The shared `Input`, not a bare `<input>`. The hand-rolled pair
					    this replaces carried only `aria-invalid:border-destructive`, so
					    the invalid state was a 1px border where every neighbouring field
					    in this form shows a destructive RING — weakest in dark, where
					    `--line` is already nearly invisible. It also missed the shared
					    focus ring and used `text-sm`, which makes iOS Safari zoom the
					    page on focus. `Input` ships all three. */}
					{/* Explicit `htmlFor`/`id` rather than nesting the field inside the
					    label. Biome's `noLabelWithoutControl` cannot see through a
					    component boundary, so wrapping `<Input>` in a bare `<label>`
					    fails the gate — and the explicit pair is what every other field
					    in this form already does. */}
					<div className="flex gap-3">
						<div className="flex-1 space-y-1">
							<Label htmlFor="tt-min">Minimum</Label>
							<Input
								id="tt-min"
								type="text"
								inputMode="numeric"
								placeholder="1:00"
								value={ttMin}
								aria-invalid={ttRefusal?.field === "min"}
								aria-describedby={
									ttRefusal?.field === "min" ? "tt-min-error" : undefined
								}
								onChange={(e) => {
									setTtMin(e.target.value);
									clearTtRefusal("min");
								}}
							/>
							{ttRefusal?.field === "min" ? (
								<p id="tt-min-error" className="text-destructive text-xs">
									{ttRefusal.message}
								</p>
							) : null}
						</div>
						<div className="flex-1 space-y-1">
							<Label htmlFor="tt-max">Maximum</Label>
							<Input
								id="tt-max"
								type="text"
								inputMode="numeric"
								placeholder="2:30"
								value={ttMax}
								aria-invalid={ttRefusal?.field === "max"}
								aria-describedby={
									ttRefusal?.field === "max" ? "tt-max-error" : undefined
								}
								onChange={(e) => {
									setTtMax(e.target.value);
									clearTtRefusal("max");
								}}
							/>
							{ttRefusal?.field === "max" ? (
								<p id="tt-max-error" className="text-destructive text-xs">
									{ttRefusal.message}
								</p>
							) : null}
						</div>
					</div>
					<p className="text-xs text-muted-foreground">
						Minutes and seconds, like <code>2:30</code>, up to{" "}
						<code>{formatTableTopicsClock(MAX_TABLE_TOPICS_SECONDS)}</code>. Not{" "}
						<code>2.5</code> — a club that writes its cap as "2.3 min" means two
						minutes thirty, and a decimal here would store the wrong number.
					</p>
				</div>
				<Button type="submit" disabled={savingAgenda} className="w-full">
					{savingAgenda ? (
						<Loader2 className="size-4 animate-spin" />
					) : (
						"Save agenda settings"
					)}
				</Button>
			</form>

			<div className="pt-2">
				<h2 className="font-display text-xl font-semibold tracking-[-0.01em]">
					{CLUB_LOGO_COPY.sectionTitle}
				</h2>
				<p className="text-sm text-muted-foreground">
					{CLUB_LOGO_COPY.sectionDescription}
				</p>
			</div>

			<form onSubmit={onUploadLogo} className="max-w-xl space-y-4">
				<div className="space-y-2">
					<Label>{CLUB_LOGO_COPY.currentLabel}</Label>
					{logoSrc ? (
						<img
							src={logoSrc}
							alt=""
							data-testid="club-logo-preview"
							className="h-16 w-auto max-w-[12rem] rounded-md border border-input object-contain p-2"
						/>
					) : (
						<p className="text-sm text-muted-foreground">
							{CLUB_LOGO_COPY.emptyState}
						</p>
					)}
				</div>

				<div className="space-y-2">
					<Label htmlFor="logoFile">
						{logoSrc ? CLUB_LOGO_COPY.replaceCta : CLUB_LOGO_COPY.uploadCta}
					</Label>
					<Input
						id="logoFile"
						name="logoFile"
						type="file"
						// Derived, not retyped: this filter is what the OS file picker
						// applies, so a hardcoded pair here is a fifth declaration of
						// the allow-list — user-visible, and invisible to the #504
						// guard, which sweeps identifiers and numbers rather than
						// attribute strings. `join()` rather than `join(",")`: comma is
						// its default, and a quote inside a JSX expression container
						// derails `club-logo-copy.guard.test.ts`'s string scan.
						accept={ALLOWED_LOGO_MIME_TYPES.join()}
						onChange={onLogoFileChange}
					/>
					{logoFile ? (
						<p className="text-xs text-muted-foreground">
							{CLUB_LOGO_COPY.selectedFilePrefix}
							{logoFile.name}
						</p>
					) : null}
					<p className="text-xs text-muted-foreground">
						{CLUB_LOGO_COPY.helpText}
					</p>
				</div>

				<label className="flex items-center gap-2 text-sm font-semibold">
					<input
						type="checkbox"
						checked={logoAttested}
						onChange={(e) => setLogoAttested(e.target.checked)}
					/>
					{CLUB_LOGO_COPY.attestationLabel}
				</label>

				<p className="text-xs text-muted-foreground">
					{CLUB_LOGO_COPY.responsibilityNote}{" "}
					<a href={CONTACT_MAILTO} className="underline">
						{CLUB_LOGO_COPY.contactLinkText}
					</a>
				</p>

				<div className="flex gap-2">
					<Button
						type="submit"
						disabled={!logoFile || !logoAttested || uploadingLogo}
						className="flex-1"
					>
						{uploadingLogo ? (
							<Loader2 className="size-4 animate-spin" />
						) : (
							CLUB_LOGO_COPY.saveCta
						)}
					</Button>
					{logoSrc ? (
						<Button
							type="button"
							variant="outline"
							onClick={onRemoveLogo}
							disabled={removingLogo}
						>
							{removingLogo ? (
								<Loader2 className="size-4 animate-spin" />
							) : (
								CLUB_LOGO_COPY.removeCta
							)}
						</Button>
					) : null}
				</div>
			</form>

			{promoTemplate ? (
				<Suspense fallback={null}>
					<PromoTemplateEditor
						// The active club comes from a cookie-backed context, not the URL,
						// so a club switch re-renders this component: a new key remounts
						// the editor, which reads its text once.
						key={adminClub.clubId}
						clubId={adminClub.clubId}
						template={promoTemplate.template}
						storedInvalid={promoTemplate.storedInvalid}
						onSaved={() => router.invalidate()}
					/>
				</Suspense>
			) : null}

			{guestInviteTemplates && !viewingReadOnly ? (
				<Suspense fallback={null}>
					<GuestInviteTemplateEditor
						key={adminClub.clubId}
						clubId={adminClub.clubId}
						templates={guestInviteTemplates}
						timezone={timezone.timezone}
						onSaved={() => router.invalidate()}
					/>
				</Suspense>
			) : guestInviteTemplates ? (
				<section
					aria-labelledby="guest-invite-heading"
					className="space-y-2 pt-2"
				>
					<h2
						id="guest-invite-heading"
						className="font-display text-xl font-semibold tracking-[-0.01em]"
					>
						Guest invites
					</h2>
					<p className="text-sm text-muted-foreground">
						Not available while viewing as this club. Editing the wording needs
						"Act as admin".
					</p>
				</section>
			) : null}

			{/* #915. A plain link, not a server fn: the route streams a file and
			    authorizes on its own (`requireClubRole(…, ["admin"])`, the same
			    rule this page's `beforeLoad` states on the client, except that it
			    refuses "View as this club" — hence `exportLinkAllowed`). */}
			<section aria-labelledby="club-data-heading" className="space-y-3 pt-2">
				<h2
					id="club-data-heading"
					className="font-display text-xl font-semibold tracking-[-0.01em]"
				>
					Your club's data
				</h2>
				<p className="text-sm text-muted-foreground">
					Download your club's roster, meetings, roles, attendance and guests as
					spreadsheets (CSV).
				</p>
				{exportLinkAllowed(impersonating, adminClub.clubId) ? (
					<Button asChild variant="outline">
						<a href={clubExportUrl(adminClub.clubId)} download>
							<Download aria-hidden />
							Download export
						</a>
					</Button>
				) : (
					<p className="text-sm text-muted-foreground">
						Not available while viewing as this club. Exporting needs "Act as
						admin".
					</p>
				)}
			</section>

			{profile?.isDemo ? <DemoResetCard clubId={adminClub.clubId} /> : null}
		</PageContainer>
	);
}
