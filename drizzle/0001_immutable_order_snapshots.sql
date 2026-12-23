-- Order snapshots are historical records: prices, quantities, the delivery address and the
-- approvals that were shown to the user must never change after placement.
-- (Hand-written migration; drizzle-kit cannot express triggers.)

CREATE FUNCTION "twiggy_reject_mutation"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% rows are immutable (% blocked)', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "order_items_immutable"
  BEFORE UPDATE OR DELETE ON "order_items"
  FOR EACH ROW EXECUTE FUNCTION "twiggy_reject_mutation"();
--> statement-breakpoint
CREATE FUNCTION "twiggy_guard_order_snapshot"() RETURNS trigger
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
     OR (OLD."cancelled_at" IS NOT NULL AND NEW."cancelled_at" IS DISTINCT FROM OLD."cancelled_at")
  THEN
    RAISE EXCEPTION 'order snapshot columns are immutable'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "orders_snapshot_immutable"
  BEFORE UPDATE ON "orders"
  FOR EACH ROW EXECUTE FUNCTION "twiggy_guard_order_snapshot"();
--> statement-breakpoint
CREATE TRIGGER "orders_no_delete"
  BEFORE DELETE ON "orders"
  FOR EACH ROW EXECUTE FUNCTION "twiggy_reject_mutation"();
