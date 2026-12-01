-- Owners and admins can run the safe disk cleanup on a server by hand
-- (POST /servers/:serverId/cleanup with dryRun: false). Each run is audited as server.disk_cleaned
-- or server.disk_cleanup_failed and shown on the server timeline. Dry runs are not audited.
-- Additive enum values only.
ALTER TYPE "public"."activity_action" ADD VALUE IF NOT EXISTS 'server.disk_cleaned';
--> statement-breakpoint
ALTER TYPE "public"."activity_action" ADD VALUE IF NOT EXISTS 'server.disk_cleanup_failed';
