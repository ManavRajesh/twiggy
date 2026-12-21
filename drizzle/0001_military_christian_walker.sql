ALTER TABLE "orders" ADD COLUMN "eta_minutes" integer NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_eta_minutes_positive" CHECK ("orders"."eta_minutes" > 0);