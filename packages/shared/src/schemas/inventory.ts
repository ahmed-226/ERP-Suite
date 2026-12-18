import { z } from 'zod';
import {
  MOVEMENT_TYPES,
  RETURN_DISPOSITIONS,
  RETURN_KINDS,
  REQUISITION_SOURCES,
  type MovementType,
  type ReservationStatus,
  type ReturnDisposition,
  type ReturnKind,
  type RequisitionSource,
  type RequisitionStatus,
  type StocktakeStatus,
} from '../constants';
import { optionalIsoDateSchema, uuidSchema } from './common';

export const receiptSchema = z.object({
  productId: z.string().uuid(),
  warehouseId: z.string().uuid(),
  quantity: z.number().int().positive(),
  unitCost: z.number().min(0),
  referenceType: z.string().max(50).nullable().optional(),
  referenceId: z.string().uuid().nullable().optional(),
});
export type ReceiptInput = z.infer<typeof receiptSchema>;

export const issueSchema = z.object({
  productId: z.string().uuid(),
  warehouseId: z.string().uuid(),
  quantity: z.number().int().positive(),
  /** When set, the issue fulfils this reservation (its reserved units). */
  reservationId: z.string().uuid().nullable().optional(),
  referenceType: z.string().max(50).nullable().optional(),
  referenceId: z.string().uuid().nullable().optional(),
});
export type IssueInput = z.infer<typeof issueSchema>;

export const transferSchema = z
  .object({
    productId: z.string().uuid(),
    fromWarehouseId: z.string().uuid(),
    toWarehouseId: z.string().uuid(),
    quantity: z.number().int().positive(),
  })
  .refine((v) => v.fromWarehouseId !== v.toWarehouseId, {
    message: 'Source and destination warehouses must differ',
    path: ['toWarehouseId'],
  });
export type TransferInput = z.infer<typeof transferSchema>;

export const adjustmentSchema = z.object({
  productId: z.string().uuid(),
  warehouseId: z.string().uuid(),
  quantityDelta: z
    .number()
    .int()
    .refine((n) => n !== 0, 'Adjustment delta cannot be zero'),
  reason: z.string().min(1).max(500),
});
export type AdjustmentInput = z.infer<typeof adjustmentSchema>;

export interface InventoryStock {
  stockId: string;
  productId: string;
  warehouseId: string;
  sku: string;
  productName: string;
  warehouseCode: string;
  warehouseName: string;
  quantityOnHand: number;
  quantityReserved: number;
  quantityQuarantined: number;
  /** On hand minus reserved minus quarantined — the only freely issuable pool. */
  quantityAvailable: number;
  reorderThreshold: number;
  isLowStock: boolean;
  updatedAt: string;
}

export interface InventoryTransaction {
  transactionId: string;
  productId: string;
  warehouseId: string;
  sku: string;
  productName: string;
  warehouseCode: string;
  movementType: MovementType;
  quantity: number;
  unitCost: number;
  referenceId: string | null;
  createdBy: string;
  createdByName: string;
  createdAt: string;
}

const emptyToUndefined = (value: unknown) => (value === '' ? undefined : value);

export const stockFilterSchema = z.object({
  productId: z.preprocess(emptyToUndefined, uuidSchema.optional()),
  warehouseId: z.preprocess(emptyToUndefined, uuidSchema.optional()),
  lowStock: z.preprocess((value) => {
    if (value === undefined || value === '') return undefined;
    if (value === 'true' || value === true) return true;
    if (value === 'false' || value === false) return false;
    return value;
  }, z.boolean().optional()),
  search: z.preprocess(
    (value) => (typeof value === 'string' ? value.trim() || undefined : value),
    z.string().optional(),
  ),
});

export type StockFilter = z.infer<typeof stockFilterSchema>;

export const movementFilterSchema = z.object({
  productId: z.preprocess(emptyToUndefined, uuidSchema.optional()),
  warehouseId: z.preprocess(emptyToUndefined, uuidSchema.optional()),
  movementType: z.preprocess(emptyToUndefined, z.enum(MOVEMENT_TYPES).optional()),
  from: optionalIsoDateSchema,
  to: optionalIsoDateSchema,
});

export type MovementFilter = z.infer<typeof movementFilterSchema>;

export const stocktakeLineInputSchema = z.object({
  productId: z.string().uuid(),
  countedQuantity: z.number().int().min(0),
});

export const createStocktakeSchema = z.object({
  warehouseId: z.string().uuid(),
  notes: z.string().max(500).nullable().optional(),
  lines: z.array(stocktakeLineInputSchema).min(1),
});

export type CreateStocktakeInput = z.infer<typeof createStocktakeSchema>;

export interface StocktakeLine {
  lineId: string;
  productId: string;
  sku: string;
  productName: string;
  systemQuantity: number;
  countedQuantity: number;
  variance: number;
}

export interface Stocktake {
  stocktakeId: string;
  warehouseId: string;
  warehouseCode: string;
  warehouseName: string;
  status: StocktakeStatus;
  notes: string | null;
  createdBy: string;
  createdByName: string;
  appliedBy: string | null;
  appliedByName: string | null;
  appliedAt: string | null;
  createdAt: string;
  lines: StocktakeLine[];
}

// ------------------------------------------------------------ reservations

export const createReservationSchema = z.object({
  productId: z.string().uuid(),
  warehouseId: z.string().uuid(),
  quantity: z.number().int().positive(),
  referenceId: z.string().uuid().nullable().optional(),
});
export type CreateReservationInput = z.infer<typeof createReservationSchema>;

export interface InventoryReservation {
  reservationId: string;
  productId: string;
  warehouseId: string;
  sku: string;
  productName: string;
  warehouseCode: string;
  warehouseName: string;
  quantity: number;
  fulfilledQuantity: number;
  /** quantity - fulfilledQuantity while ACTIVE. */
  remainingQuantity: number;
  status: ReservationStatus;
  referenceId: string | null;
  createdBy: string;
  createdByName: string;
  createdAt: string;
}

// ----------------------------------------------------------------- returns

export const createReturnSchema = z
  .object({
    kind: z.enum(RETURN_KINDS),
    /** SALES_ISSUE for a customer return, GOODS_RECEIPT for a supplier return. */
    originalTransactionId: z.string().uuid(),
    quantity: z.number().int().positive(),
    /** Customer returns only: back to available stock, or into quarantine. */
    disposition: z.enum(RETURN_DISPOSITIONS).nullable().optional(),
  })
  .refine((v) => v.kind === 'CUSTOMER' || v.disposition == null, {
    message: 'Disposition applies to customer returns only',
    path: ['disposition'],
  });
export type CreateReturnInput = z.infer<typeof createReturnSchema>;

export interface InventoryReturn {
  returnId: string;
  kind: ReturnKind;
  disposition: ReturnDisposition | null;
  originalTransactionId: string;
  /** The CUSTOMER_RETURN / SUPPLIER_RETURN movement this return posted. */
  transactionId: string | null;
  journalEntryId: string | null;
  productId: string;
  warehouseId: string;
  sku: string;
  productName: string;
  warehouseCode: string;
  quantity: number;
  /** Server-derived from the original movement — never client-supplied. */
  unitCost: number;
  createdBy: string;
  createdByName: string;
  createdAt: string;
}

// -------------------------------------------------------------- quarantine

export const quarantineSchema = z.object({
  productId: z.string().uuid(),
  warehouseId: z.string().uuid(),
  quantity: z.number().int().positive(),
  reason: z.string().max(500).nullable().optional(),
});
export type QuarantineInput = z.infer<typeof quarantineSchema>;

// ----------------------------------------------------------------- reorder

export const upsertReorderRuleSchema = z
  .object({
    productId: z.string().uuid(),
    warehouseId: z.string().uuid(),
    reorderPoint: z.number().int().min(0),
    targetQuantity: z.number().int().min(0).nullable().optional(),
    leadTimeDays: z.number().int().min(0).max(365).optional(),
  })
  .refine(
    (v) =>
      v.targetQuantity == null || v.targetQuantity >= v.reorderPoint,
    { message: 'Target quantity cannot be below the reorder point', path: ['targetQuantity'] },
  );
export type UpsertReorderRuleInput = z.infer<typeof upsertReorderRuleSchema>;

export interface InventoryReorderRule {
  ruleId: string;
  productId: string;
  warehouseId: string;
  sku: string;
  productName: string;
  warehouseCode: string;
  warehouseName: string;
  reorderPoint: number;
  targetQuantity: number | null;
  leadTimeDays: number;
}

export interface ReorderSuggestion {
  productId: string;
  warehouseId: string;
  sku: string;
  productName: string;
  warehouseCode: string;
  warehouseName: string;
  quantityOnHand: number;
  quantityReserved: number;
  quantityQuarantined: number;
  quantityAvailable: number;
  reorderPoint: number;
  targetQuantity: number | null;
  leadTimeDays: number;
  /** Units issued (SALES_ISSUE) in the last 30 days for this bucket. */
  recentDemandQuantity: number;
  suggestedQuantity: number;
  estimatedCost: number;
}

export const createPurchaseRequisitionSchema = z.object({
  productId: z.string().uuid(),
  warehouseId: z.string().uuid(),
  quantity: z.number().int().positive(),
  source: z.enum(REQUISITION_SOURCES).optional(),
});
export type CreatePurchaseRequisitionInput = z.infer<typeof createPurchaseRequisitionSchema>;

export interface PurchaseRequisition {
  requisitionId: string;
  productId: string;
  warehouseId: string;
  sku: string;
  productName: string;
  warehouseCode: string;
  warehouseName: string;
  quantity: number;
  quantityReceived: number;
  status: RequisitionStatus;
  source: RequisitionSource;
  createdBy: string;
  createdByName: string;
  createdAt: string;
}
