-- Inventory operations (P1.6–P1.8, issue #3): reservations / available-to-
-- promise, returns + quarantine buckets, and reorder rules / purchase
-- requisitions. Stock aggregates move only through applyStockDeltas() in the
-- API; the CHECKs below are the last line of defence.

-- FiscalYear.closingEntry is one-to-one; the schema always implied it but the
-- unique index was missing, which Prisma 7 rejects at generate time.
CREATE UNIQUE INDEX "fiscal_years_closing_entry_id_key"
  ON "fiscal_years"("closing_entry_id");

-- New movement kinds ----------------------------------------------------------
ALTER TYPE "MovementType" ADD VALUE IF NOT EXISTS 'CUSTOMER_RETURN';
ALTER TYPE "MovementType" ADD VALUE IF NOT EXISTS 'SUPPLIER_RETURN';
ALTER TYPE "MovementType" ADD VALUE IF NOT EXISTS 'QUARANTINE';
ALTER TYPE "MovementType" ADD VALUE IF NOT EXISTS 'QUARANTINE_RELEASE';
ALTER TYPE "MovementType" ADD VALUE IF NOT EXISTS 'DAMAGE_WRITE_OFF';

CREATE TYPE "ReservationStatus" AS ENUM ('ACTIVE', 'FULFILLED', 'RELEASED');
CREATE TYPE "ReturnKind" AS ENUM ('CUSTOMER', 'SUPPLIER');
CREATE TYPE "ReturnDisposition" AS ENUM ('GOOD', 'QUARANTINE');
CREATE TYPE "RequisitionStatus" AS ENUM ('OPEN', 'FULFILLED', 'CANCELLED');
CREATE TYPE "RequisitionSource" AS ENUM ('MANUAL', 'REORDER_SUGGESTION');

-- Stock buckets ----------------------------------------------------------------
ALTER TABLE "inventory_stock"
  ADD COLUMN "quantity_quarantined" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "inventory_stock"
  ADD CONSTRAINT "inventory_stock_quarantined_nonnegative"
  CHECK ("quantity_quarantined" >= 0);

-- Reserved + quarantined is a subset of what is physically on hand; this is
-- what limits every issue/transfer/adjustment to available stock.
ALTER TABLE "inventory_stock"
  ADD CONSTRAINT "inventory_stock_allocated_le_on_hand"
  CHECK ("quantity_reserved" + "quantity_quarantined" <= "quantity_on_hand");

-- Reservations -------------------------------------------------------------------
CREATE TABLE "inventory_reservations" (
  "reservation_id" UUID NOT NULL,
  "company_id" UUID NOT NULL,
  "product_id" UUID NOT NULL,
  "warehouse_id" UUID NOT NULL,
  "quantity" INTEGER NOT NULL,
  "fulfilled_quantity" INTEGER NOT NULL DEFAULT 0,
  "status" "ReservationStatus" NOT NULL DEFAULT 'ACTIVE',
  "reference_id" UUID,
  "created_by" UUID NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "inventory_reservations_pkey" PRIMARY KEY ("reservation_id"),
  CONSTRAINT "inventory_reservations_quantity_positive" CHECK ("quantity" > 0),
  CONSTRAINT "inventory_reservations_fulfilled_within_quantity"
    CHECK ("fulfilled_quantity" >= 0 AND "fulfilled_quantity" <= "quantity"),
  CONSTRAINT "inventory_reservations_fulfilled_status"
    CHECK ("status" <> 'FULFILLED' OR "fulfilled_quantity" = "quantity")
);

CREATE INDEX "inventory_reservations_company_id_warehouse_id_created_at_idx"
  ON "inventory_reservations"("company_id", "warehouse_id", "created_at" DESC);

ALTER TABLE "inventory_reservations"
  ADD CONSTRAINT "inventory_reservations_company_id_fkey"
  FOREIGN KEY ("company_id") REFERENCES "companies"("company_id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "inventory_reservations"
  ADD CONSTRAINT "inventory_reservations_product_id_fkey"
  FOREIGN KEY ("product_id") REFERENCES "products"("product_id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "inventory_reservations"
  ADD CONSTRAINT "inventory_reservations_warehouse_id_fkey"
  FOREIGN KEY ("warehouse_id") REFERENCES "warehouses"("warehouse_id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "inventory_reservations"
  ADD CONSTRAINT "inventory_reservations_created_by_fkey"
  FOREIGN KEY ("created_by") REFERENCES "users"("user_id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- Returns ------------------------------------------------------------------------
CREATE TABLE "inventory_returns" (
  "return_id" UUID NOT NULL,
  "company_id" UUID NOT NULL,
  "kind" "ReturnKind" NOT NULL,
  "disposition" "ReturnDisposition",
  "original_transaction_id" UUID NOT NULL,
  "movement_id" UUID,
  "journal_entry_id" UUID,
  "product_id" UUID NOT NULL,
  "warehouse_id" UUID NOT NULL,
  "quantity" INTEGER NOT NULL,
  "unit_cost" NUMERIC(15, 4) NOT NULL,
  "created_by" UUID NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "inventory_returns_pkey" PRIMARY KEY ("return_id"),
  CONSTRAINT "inventory_returns_quantity_positive" CHECK ("quantity" > 0),
  CONSTRAINT "inventory_returns_unit_cost_nonnegative" CHECK ("unit_cost" >= 0),
  CONSTRAINT "inventory_returns_disposition_kind"
    CHECK ("kind" = 'CUSTOMER' OR "disposition" IS NULL)
);

CREATE UNIQUE INDEX "inventory_returns_movement_id_key"
  ON "inventory_returns"("movement_id");
CREATE INDEX "inventory_returns_company_id_original_transaction_id_idx"
  ON "inventory_returns"("company_id", "original_transaction_id");
CREATE INDEX "inventory_returns_company_id_warehouse_id_created_at_idx"
  ON "inventory_returns"("company_id", "warehouse_id", "created_at" DESC);

ALTER TABLE "inventory_returns"
  ADD CONSTRAINT "inventory_returns_company_id_fkey"
  FOREIGN KEY ("company_id") REFERENCES "companies"("company_id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "inventory_returns"
  ADD CONSTRAINT "inventory_returns_original_transaction_id_fkey"
  FOREIGN KEY ("original_transaction_id") REFERENCES "inventory_transactions"("transaction_id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "inventory_returns"
  ADD CONSTRAINT "inventory_returns_movement_id_fkey"
  FOREIGN KEY ("movement_id") REFERENCES "inventory_transactions"("transaction_id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "inventory_returns"
  ADD CONSTRAINT "inventory_returns_product_id_fkey"
  FOREIGN KEY ("product_id") REFERENCES "products"("product_id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "inventory_returns"
  ADD CONSTRAINT "inventory_returns_warehouse_id_fkey"
  FOREIGN KEY ("warehouse_id") REFERENCES "warehouses"("warehouse_id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "inventory_returns"
  ADD CONSTRAINT "inventory_returns_created_by_fkey"
  FOREIGN KEY ("created_by") REFERENCES "users"("user_id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- Reorder rules + purchase requisitions ------------------------------------------
CREATE TABLE "inventory_reorder_rules" (
  "rule_id" UUID NOT NULL,
  "company_id" UUID NOT NULL,
  "product_id" UUID NOT NULL,
  "warehouse_id" UUID NOT NULL,
  "reorder_point" INTEGER NOT NULL,
  "target_quantity" INTEGER,
  "lead_time_days" INTEGER NOT NULL DEFAULT 7,

  CONSTRAINT "inventory_reorder_rules_pkey" PRIMARY KEY ("rule_id"),
  CONSTRAINT "inventory_reorder_rules_reorder_point_nonnegative"
    CHECK ("reorder_point" >= 0),
  CONSTRAINT "inventory_reorder_rules_target_nonnegative"
    CHECK ("target_quantity" IS NULL OR "target_quantity" >= 0),
  CONSTRAINT "inventory_reorder_rules_target_gte_point"
    CHECK ("target_quantity" IS NULL OR "target_quantity" >= "reorder_point"),
  CONSTRAINT "inventory_reorder_rules_lead_time_nonnegative"
    CHECK ("lead_time_days" >= 0)
);

CREATE UNIQUE INDEX "inventory_reorder_rules_product_id_warehouse_id_key"
  ON "inventory_reorder_rules"("product_id", "warehouse_id");
CREATE INDEX "inventory_reorder_rules_company_id_idx"
  ON "inventory_reorder_rules"("company_id");

ALTER TABLE "inventory_reorder_rules"
  ADD CONSTRAINT "inventory_reorder_rules_company_id_fkey"
  FOREIGN KEY ("company_id") REFERENCES "companies"("company_id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "inventory_reorder_rules"
  ADD CONSTRAINT "inventory_reorder_rules_product_id_fkey"
  FOREIGN KEY ("product_id") REFERENCES "products"("product_id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "inventory_reorder_rules"
  ADD CONSTRAINT "inventory_reorder_rules_warehouse_id_fkey"
  FOREIGN KEY ("warehouse_id") REFERENCES "warehouses"("warehouse_id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "purchase_requisitions" (
  "requisition_id" UUID NOT NULL,
  "company_id" UUID NOT NULL,
  "product_id" UUID NOT NULL,
  "warehouse_id" UUID NOT NULL,
  "quantity" INTEGER NOT NULL,
  "quantity_received" INTEGER NOT NULL DEFAULT 0,
  "status" "RequisitionStatus" NOT NULL DEFAULT 'OPEN',
  "source" "RequisitionSource" NOT NULL DEFAULT 'MANUAL',
  "created_by" UUID NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "purchase_requisitions_pkey" PRIMARY KEY ("requisition_id"),
  CONSTRAINT "purchase_requisitions_quantity_positive" CHECK ("quantity" > 0),
  CONSTRAINT "purchase_requisitions_received_nonnegative"
    CHECK ("quantity_received" >= 0),
  CONSTRAINT "purchase_requisitions_fulfilled_status"
    CHECK ("status" <> 'FULFILLED' OR "quantity_received" >= "quantity")
);

CREATE INDEX "purchase_requisitions_company_id_warehouse_id_created_at_idx"
  ON "purchase_requisitions"("company_id", "warehouse_id", "created_at" DESC);

ALTER TABLE "purchase_requisitions"
  ADD CONSTRAINT "purchase_requisitions_company_id_fkey"
  FOREIGN KEY ("company_id") REFERENCES "companies"("company_id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "purchase_requisitions"
  ADD CONSTRAINT "purchase_requisitions_product_id_fkey"
  FOREIGN KEY ("product_id") REFERENCES "products"("product_id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "purchase_requisitions"
  ADD CONSTRAINT "purchase_requisitions_warehouse_id_fkey"
  FOREIGN KEY ("warehouse_id") REFERENCES "warehouses"("warehouse_id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "purchase_requisitions"
  ADD CONSTRAINT "purchase_requisitions_created_by_fkey"
  FOREIGN KEY ("created_by") REFERENCES "users"("user_id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
