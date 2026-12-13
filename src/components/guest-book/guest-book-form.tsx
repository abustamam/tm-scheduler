import { useMutation } from "@tanstack/react-query";
import { CheckCircle2, Loader2 } from "lucide-react";
import { type ReactNode, useState } from "react";
import { BrandMark } from "#/components/brand-mark";
import { ThemeToggle } from "#/components/club/theme-toggle";
import { Button } from "#/components/ui/button";
import { Input } from "#/components/ui/input";
import { Label } from "#/components/ui/label";
import { Toaster } from "#/components/ui/sonner";

/**
 * The public guest-book page chrome: brand header, a centred column, the
 * route's footer and the toaster. Shared by the club guest book and the
 * per-meeting one (#1690) so the two cannot drift. The footer is a slot the ROUTE
 * fills with `<PublicFooter />`: these routes escape the `/club/$clubId` shell,
 * so each owes the disclaimer itself (#381), and `public-disclaimer.guard.test.ts`
 * looks for it in the route file.
 */
export function GuestBookShell({
	clubName,
	clubNumber,
	footer,
	children,
}: {
	clubName: string;
	clubNumber: string | null;
	footer: ReactNode;
	children: ReactNode;
}) {
	return (
		<div className="flex min-h-svh w-full flex-col bg-background">
			<header className="flex items-center gap-3 border-b border-border px-4 py-3 md:px-6">
				<BrandMark size="sm" />
				<span className="min-w-0 flex-1 truncate text-right text-xs font-semibold tracking-[0.04em] text-muted-foreground uppercase">
					{clubNumber ? `${clubName} · Club ${clubNumber}` : clubName}
				</span>
				<ThemeToggle compact />
			</header>
			<main className="mx-auto flex w-full max-w-md flex-1 flex-col justify-center gap-6 px-5 py-10">
				{children}
			</main>
			{footer}
			<Toaster position="top-center" />
		</div>
	);
}

export interface GuestBookValues {
	name: string;
	email: string;
	phone: string;
}

/**
 * The guest-book form and its success card. `onSubmit` returns `false` when it
 * handled the outcome itself (the per-meeting page switching to a closed state);
 * a thrown error shows under the form; anything else shows the success card.
 */
export function GuestBookForm({
	heading,
	subheading,
	successText,
	successExtra,
	onSubmit,
}: {
	heading: ReactNode;
	subheading: ReactNode;
	successText: ReactNode;
	/** Extra links under the success text (the meeting page's agenda link). */
	successExtra?: ReactNode;
	onSubmit: (values: GuestBookValues) => Promise<boolean | undefined>;
}) {
	const [name, setName] = useState("");
	const [email, setEmail] = useState("");
	const [phone, setPhone] = useState("");
	const [done, setDone] = useState(false);

	const submit = useMutation({
		mutationFn: () =>
			onSubmit({
				name: name.trim(),
				email: email.trim(),
				phone: phone.trim(),
			}),
		onSuccess: (shown) => {
			if (shown !== false) setDone(true);
		},
	});

	function handleSubmit(e: React.FormEvent) {
		e.preventDefault();
		if (!name.trim() || submit.isPending) return;
		submit.mutate();
	}

	if (done) {
		return (
			<div className="flex flex-col items-center gap-4 rounded-2xl border border-border bg-card px-6 py-10 text-center shadow-sm">
				<CheckCircle2 className="size-12 text-success" aria-hidden />
				<div className="space-y-1">
					<h1 className="font-display text-2xl font-semibold text-foreground">
						Welcome, {name.trim().split(/\s+/)[0] || "friend"}!
					</h1>
					<p className="text-sm text-muted-foreground">{successText}</p>
				</div>
				<Button
					type="button"
					variant="outline"
					onClick={() => {
						setName("");
						setEmail("");
						setPhone("");
						submit.reset();
						setDone(false);
					}}
				>
					Sign in another guest
				</Button>
				{successExtra}
			</div>
		);
	}

	return (
		<form onSubmit={handleSubmit} className="space-y-6">
			<header className="space-y-1">
				<h1 className="font-display text-2xl font-semibold text-foreground">
					{heading}
				</h1>
				<p className="text-sm text-muted-foreground">{subheading}</p>
			</header>

			<div className="space-y-4 rounded-2xl border border-border bg-card p-5 shadow-sm">
				<div className="space-y-2">
					<Label htmlFor="guest-name">Your name</Label>
					<Input
						id="guest-name"
						value={name}
						onChange={(e) => setName(e.target.value)}
						placeholder="Jamie Rivera"
						autoComplete="name"
						required
					/>
				</div>
				<div className="space-y-2">
					<Label htmlFor="guest-phone">
						Phone{" "}
						<span className="font-normal text-muted-foreground">
							(optional)
						</span>
					</Label>
					<Input
						id="guest-phone"
						type="tel"
						value={phone}
						onChange={(e) => setPhone(e.target.value)}
						placeholder="(555) 123-4567"
						autoComplete="tel"
					/>
				</div>
				<div className="space-y-2">
					<Label htmlFor="guest-email">
						Email{" "}
						<span className="font-normal text-muted-foreground">
							(optional)
						</span>
					</Label>
					<Input
						id="guest-email"
						type="email"
						value={email}
						onChange={(e) => setEmail(e.target.value)}
						placeholder="jamie@example.com"
						autoComplete="email"
					/>
				</div>
			</div>

			{submit.isError ? (
				<p className="text-sm text-destructive">
					{submit.error instanceof Error
						? submit.error.message
						: "Something went wrong — please try again."}
				</p>
			) : null}

			<Button
				type="submit"
				className="w-full"
				disabled={!name.trim() || submit.isPending}
			>
				{submit.isPending ? (
					<Loader2 className="size-4 animate-spin" aria-hidden />
				) : (
					"Sign the guest book"
				)}
			</Button>
			<p className="text-center text-xs text-muted-foreground">
				The club's officers see what you enter, so they can welcome you back.
			</p>
		</form>
	);
}
