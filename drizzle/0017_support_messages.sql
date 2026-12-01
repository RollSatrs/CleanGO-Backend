CREATE TABLE IF NOT EXISTS "support_messages" (
 "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 "incident_id" uuid NOT NULL REFERENCES "order_incidents"("id"),
 "sender_id" uuid NOT NULL REFERENCES "users"("id"),
 "sender_role" text NOT NULL CHECK ("sender_role" IN ('client','cleaner','admin')),
 "body" text NOT NULL DEFAULT '',
 "photos" text[] NOT NULL DEFAULT '{}',
 "created_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "support_messages_incident_created_idx" ON "support_messages" ("incident_id","created_at","id");
