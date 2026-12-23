-- Order lifecycle guards (hand-written; drizzle-kit cannot express triggers).
-- Extends the snapshot guard from 0001: the ETA snapshot is immutable, the status may only
-- move forward along PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED, CANCELLED is
-- reachable only from PLACED or ACCEPTED, terminal states are final, and the cancel reason is
-- written once together with the cancellation. Status events are append-only.

CREATE OR REPLACE FUNCTION "twiggy_order_status_rank"(s "order_status") RETURNS integer
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE s
    WHEN 'PLACED' THEN 0 WHEN 'ACCEPTED' THEN 1 WHEN 'PREPARING' THEN 2
    WHEN 'OUT_FOR_DELIVERY' THEN 3 WHEN 'DELIVERED' THEN 4 WHEN 'CANCELLED' THEN 5 END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "twiggy_guard_order_snapshot"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."id" IS DISTINCT FROM OLD."id"
     OR NEW."user_id" IS DISTINCT FROM OLD."user_id"
     OR NEW."confirmation_id" IS DISTINCT FROM OLD."confirmation_id"
     OR NEW."restaurant_id" IS DISTINCT FROM OLD."restaurant_id"
     OR NEW."address_snapshot" IS DISTINCT FROM OLD."address_snapshot"
     OR NEW."subtotal_paise" IS DISTINCT FROM OLD."subtotal_paise"
     OR NEW."fees_paise" IS DISTINCT FROM OLD."fees_paise"
     OR NEW."total_paise" IS DISTINCT FROM OLD."total_paise"
     OR NEW."approvals" IS DISTINCT FROM OLD."approvals"
     OR NEW."schedule" IS DISTINCT FROM OLD."schedule"
     OR NEW."placed_at" IS DISTINCT FROM OLD."placed_at"
     OR NEW."eta_minutes" IS DISTINCT FROM OLD."eta_minutes"
     OR NEW."estimated_delivery_at" IS DISTINCT FROM OLD."estimated_delivery_at"
     OR (OLD."cancelled_at" IS NOT NULL AND NEW."cancelled_at" IS DISTINCT FROM OLD."cancelled_at")
     OR (OLD."cancel_reason" IS NOT NULL AND NEW."cancel_reason" IS DISTINCT FROM OLD."cancel_reason")
  THEN
    RAISE EXCEPTION 'order snapshot columns are immutable'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW."status" IS DISTINCT FROM OLD."status" THEN
    IF OLD."status" IN ('DELIVERED', 'CANCELLED') THEN
      RAISE EXCEPTION 'order is in a terminal state' USING ERRCODE = 'restrict_violation';
    END IF;
    IF NEW."status" = 'CANCELLED' AND OLD."status" NOT IN ('PLACED', 'ACCEPTED') THEN
      RAISE EXCEPTION 'order can no longer be cancelled' USING ERRCODE = 'restrict_violation';
    END IF;
    IF "twiggy_order_status_rank"(NEW."status") <= "twiggy_order_status_rank"(OLD."status") THEN
      RAISE EXCEPTION 'order status cannot move backwards' USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "order_status_events_immutable"
  BEFORE UPDATE OR DELETE ON "order_status_events"
  FOR EACH ROW EXECUTE FUNCTION "twiggy_reject_mutation"();
