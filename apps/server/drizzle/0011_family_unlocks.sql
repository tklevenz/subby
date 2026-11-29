-- Per-phone unlocks and gifted slots (test purchases and grants only) give way to family unlocks (LAUNCH.md P4).
DELETE FROM "purchases" WHERE "kind" NOT IN ('backup', 'family', 'upgrade');--> statement-breakpoint
DROP INDEX "purchases_device_idx";--> statement-breakpoint
ALTER TABLE "purchases" ALTER COLUMN "family_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "families" ADD COLUMN "limit_lowered_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "purchases" ADD COLUMN "moved_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "devices" DROP COLUMN "left_locked_at";