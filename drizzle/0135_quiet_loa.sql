CREATE TABLE "venues" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"club_id" uuid NOT NULL,
	"name" text,
	"address" text,
	"archived_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "venues_club_id_id_unique" UNIQUE("club_id","id"),
	CONSTRAINT "venues_name_or_address_check" CHECK (coalesce(btrim("venues"."name", E' \t\r\n'), '') <> '' OR coalesce(btrim("venues"."address", E' \t\r\n'), '') <> '')
);
--> statement-breakpoint
ALTER TABLE "club_meeting_recurrence" ADD COLUMN "venue_id" uuid;--> statement-breakpoint
ALTER TABLE "club_meeting_recurrence" ADD COLUMN "room" text;--> statement-breakpoint
ALTER TABLE "clubs" ADD COLUMN "default_venue_id" uuid;--> statement-breakpoint
ALTER TABLE "clubs" ADD COLUMN "default_room" text;--> statement-breakpoint
ALTER TABLE "meetings" ADD COLUMN "venue_id" uuid;--> statement-breakpoint
ALTER TABLE "meetings" ADD COLUMN "room" text;--> statement-breakpoint
ALTER TABLE "venues" ADD CONSTRAINT "venues_club_id_clubs_id_fk" FOREIGN KEY ("club_id") REFERENCES "public"."clubs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "venues_active_label_unique" ON "venues" USING btree ("club_id",lower(btrim(coalesce(nullif(btrim("name", E' \t\r\n'), ''), "address"), E' \t\r\n'))) WHERE "venues"."archived_at" IS NULL;--> statement-breakpoint
ALTER TABLE "club_meeting_recurrence" ADD CONSTRAINT "club_meeting_recurrence_venue_fk" FOREIGN KEY ("club_id","venue_id") REFERENCES "public"."venues"("club_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clubs" ADD CONSTRAINT "clubs_default_venue_fk" FOREIGN KEY ("id","default_venue_id") REFERENCES "public"."venues"("club_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meetings" ADD CONSTRAINT "meetings_venue_fk" FOREIGN KEY ("club_id","venue_id") REFERENCES "public"."venues"("club_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "meetings_venue_id_idx" ON "meetings" USING btree ("venue_id");--> statement-breakpoint
ALTER TABLE "club_meeting_recurrence" ADD CONSTRAINT "club_meeting_recurrence_room_needs_venue_check" CHECK ("club_meeting_recurrence"."venue_id" IS NOT NULL OR "club_meeting_recurrence"."room" IS NULL);--> statement-breakpoint
ALTER TABLE "clubs" ADD CONSTRAINT "clubs_default_room_needs_venue_check" CHECK ("clubs"."default_venue_id" IS NOT NULL OR "clubs"."default_room" IS NULL);--> statement-breakpoint
ALTER TABLE "meetings" ADD CONSTRAINT "meetings_room_needs_venue_check" CHECK ("meetings"."venue_id" IS NOT NULL OR "meetings"."room" IS NULL);--> statement-breakpoint
-- Backfill (#1702): one venue per club per distinct case-folded, trimmed
-- non-blank location across the three old columns. "Trimmed" strips spaces,
-- tabs, CRs and newlines only (btrim with an explicit set), the same set the
-- venues CHECK, the label index and the TypeScript `trimVenueText` use, so a
-- location of just "\n" is no venue and "\tHall\t" is "Hall". The name is
-- min(value), so case variants collapse deterministically. Nothing is parsed,
-- rooms stay null.
INSERT INTO "venues" ("club_id", "name")
SELECT "club_id", min("v")
FROM (
	SELECT "id" AS "club_id", btrim("default_location", E' \t\r\n') AS "v" FROM "clubs"
	UNION ALL
	SELECT "club_id", btrim("location", E' \t\r\n') FROM "club_meeting_recurrence"
	UNION ALL
	SELECT "club_id", btrim("location", E' \t\r\n') FROM "meetings"
) AS "found"
WHERE "v" <> ''
GROUP BY "club_id", lower("v");--> statement-breakpoint
UPDATE "clubs" SET "default_venue_id" = "venues"."id"
FROM "venues"
WHERE "venues"."club_id" = "clubs"."id"
	AND lower("venues"."name") = lower(btrim("clubs"."default_location", E' \t\r\n'));--> statement-breakpoint
UPDATE "club_meeting_recurrence" SET "venue_id" = "venues"."id"
FROM "venues"
WHERE "venues"."club_id" = "club_meeting_recurrence"."club_id"
	AND lower("venues"."name") = lower(btrim("club_meeting_recurrence"."location", E' \t\r\n'));--> statement-breakpoint
UPDATE "meetings" SET "venue_id" = "venues"."id"
FROM "venues"
WHERE "venues"."club_id" = "meetings"."club_id"
	AND lower("venues"."name") = lower(btrim("meetings"."location", E' \t\r\n'));
