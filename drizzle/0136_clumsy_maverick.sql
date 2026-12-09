ALTER TABLE "meeting_timings" ALTER COLUMN "slot_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "meeting_timings" ADD COLUMN "table_topics_speaker_id" uuid;--> statement-breakpoint
ALTER TABLE "meeting_timings" ADD COLUMN "window_min_seconds" integer;--> statement-breakpoint
ALTER TABLE "meeting_timings" ADD COLUMN "window_max_seconds" integer;--> statement-breakpoint
ALTER TABLE "meeting_timings" ADD CONSTRAINT "meeting_timings_tt_speaker_fk" FOREIGN KEY ("table_topics_speaker_id") REFERENCES "public"."table_topics_speakers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "meeting_timings_tt_speaker_unique" ON "meeting_timings" USING btree ("table_topics_speaker_id");--> statement-breakpoint
ALTER TABLE "meeting_timings" ADD CONSTRAINT "meeting_timings_one_subject" CHECK (("meeting_timings"."slot_id" is null) <> ("meeting_timings"."table_topics_speaker_id" is null));