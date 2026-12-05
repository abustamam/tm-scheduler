// src/components/club/use-duty-page-as-seed.ts
//
// Lets a one-field task page (`/me/theme`, `/me/word`, `/me/topics`) honour the
// `?as=<memberId>` a nudge now carries (#1688). Mirrors the seed-and-strip
// effect on the personal page (`club.$clubId.meeting.$meetingId_.me.tsx`),
// which stays untouched; the two share a query key, so the answer is fetched
// once for both.
//
// `?as=` grants nothing (ADR-0026). The id is validated server-side against the
// club's roster by `getPublicPersonalMeetingView`; this only decides whether to
// store it as THIS browser's unverified pick, through `resolveAsSeed`.
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import { useRequireIdentity } from "#/components/club/identity-gate";
import { resolveAsSeed, useCurrentMember } from "#/lib/member-identity";
import { getPublicPersonalMeetingView } from "#/server/personal-meeting";

export function useDutyPageAsSeed(args: {
	/** The RAW `$clubId` param: the key the identity gate stores under. */
	clubId: string;
	clubUuid: string;
	meetingId: string;
	as: string | undefined;
}): { pending: boolean } {
	const { clubId, clubUuid, meetingId, as } = args;
	const navigate = useNavigate();
	const { member: picked, setMember } = useCurrentMember(clubId);
	const { sessionMember } = useRequireIdentity();
	// The id whose seed write has been ATTEMPTED. `setMember` writes
	// localStorage, which throws when storage is blocked or full; without this,
	// `pending` would wait forever for a pick that can never land.
	const [attempted, setAttempted] = useState<string | null>(null);

	// A session wins outright, so there is nothing to look up for it: the
	// candidate could only ever be thrown away.
	const lookup = Boolean(as) && !sessionMember;
	const view = useQuery({
		// Same key as the personal page, so the cache is shared.
		queryKey: ["personal-meeting", clubUuid, meetingId, as],
		queryFn: () =>
			getPublicPersonalMeetingView({
				data: {
					clubId: clubUuid,
					meetingKey: meetingId,
					memberId: as as string,
				},
			}),
		enabled: lookup,
	});

	// Only a SUCCESSFUL response carries the server's verdict. A rejected id is
	// a successful `null`; a failed request is not an answer and must not strip
	// a valid `?as=`.
	// Memoised: the effect below depends on it, and a fresh object every render
	// would re-run it (and re-write the stored pick) every render.
	const answer = view.data;
	const answered = view.isSuccess;
	const decision = useMemo(
		() =>
			as && answered
				? resolveAsSeed({
						asParam: as,
						sessionMember,
						candidate: answer?.member ?? null,
						existingPick: picked,
					})
				: null,
		[as, answered, answer, sessionMember, picked],
	);

	useEffect(() => {
		if (!as) return;
		if (sessionMember) {
			void navigate({ to: ".", search: { as: undefined }, replace: true });
			return;
		}
		if (!decision) return;
		if (decision.seed) {
			try {
				setMember(decision.seed);
			} catch {
				// Storage unavailable: fall through to the normal identity flow.
			}
			setAttempted(decision.seed.id);
		}
		if (decision.stripParam) {
			void navigate({ to: ".", search: { as: undefined }, replace: true });
		}
	}, [as, sessionMember, decision, setMember, navigate]);

	// Pending until the answer is in AND, when it says to seed, until the seed
	// has landed in the stored pick (or its write has been attempted and failed):
	// otherwise the first render after the response reads no member and flashes
	// "We couldn't tell who you are".
	const seedLanding =
		decision?.seed != null &&
		picked?.id !== decision.seed.id &&
		attempted !== decision.seed.id;
	return { pending: lookup && (view.isPending || seedLanding) };
}
