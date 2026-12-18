/**
 * Domain enums and the permission catalog. These values are shared by the client,
 * the mock store, and (Stage B) the API and database CHECK constraints, so they
 * must stay in sync with `dev/docs/erd.md`.
 */

export const ACCOUNT_TYPES = ['ASSET', 'LIABILITY', 'EQUITY', 'REVENUE', 'EXPENSE'] as const;
export type AccountType = (typeof ACCOUNT_TYPES)[number];

export const JOURNAL_STATUSES = ['DRAFT', 'POSTED', 'VOIDED'] as const;
export type JournalStatus = (typeof JOURNAL_STATUSES)[number];

/** `referenceType` of the mirror entry posted when a POSTED entry is reversed. */
export const REVERSAL_REFERENCE_TYPE = 'REVERSAL';

export const ENTRY_TYPES = ['DEBIT', 'CREDIT'] as const;
export type EntryType = (typeof ENTRY_TYPES)[number];

export const MOVEMENT_TYPES = [
  'GOODS_RECEIPT',
  'SALES_ISSUE',
  'TRANSFER_IN',
  'TRANSFER_OUT',
  'ADJUSTMENT',
  'CUSTOMER_RETURN',
  'SUPPLIER_RETURN',
  'QUARANTINE',
  'QUARANTINE_RELEASE',
  'DAMAGE_WRITE_OFF',
] as const;
export type MovementType = (typeof MOVEMENT_TYPES)[number];

export const STOCKTAKE_STATUSES = ['DRAFT', 'APPLIED', 'CANCELLED'] as const;
export type StocktakeStatus = (typeof STOCKTAKE_STATUSES)[number];

export const RESERVATION_STATUSES = ['ACTIVE', 'FULFILLED', 'RELEASED'] as const;
export type ReservationStatus = (typeof RESERVATION_STATUSES)[number];

export const RETURN_KINDS = ['CUSTOMER', 'SUPPLIER'] as const;
export type ReturnKind = (typeof RETURN_KINDS)[number];

export const RETURN_DISPOSITIONS = ['GOOD', 'QUARANTINE'] as const;
export type ReturnDisposition = (typeof RETURN_DISPOSITIONS)[number];

export const REQUISITION_STATUSES = ['OPEN', 'FULFILLED', 'CANCELLED'] as const;
export type RequisitionStatus = (typeof REQUISITION_STATUSES)[number];

export const REQUISITION_SOURCES = ['MANUAL', 'REORDER_SUGGESTION'] as const;
export type RequisitionSource = (typeof REQUISITION_SOURCES)[number];

/**
 * Movement quantities are signed: positive brings stock in, negative takes it
 * out. Directional movement types derive their sign from the type, so the API,
 * mock store and seed data cannot drift; an ADJUSTMENT already carries the
 * caller's signed delta.
 */
export function signedMovementQuantity(movementType: MovementType, quantity: number): number {
  switch (movementType) {
    case 'GOODS_RECEIPT':
    case 'TRANSFER_IN':
    case 'CUSTOMER_RETURN':
      return Math.abs(quantity);
    case 'SALES_ISSUE':
    case 'TRANSFER_OUT':
    case 'SUPPLIER_RETURN':
    case 'DAMAGE_WRITE_OFF':
      return -Math.abs(quantity);
    case 'ADJUSTMENT':
      return quantity;
    case 'QUARANTINE':
    case 'QUARANTINE_RELEASE':
      // Bucket reclassification only: on-hand does not change.
      return 0;
  }
}

export const PERMISSIONS = [
  'accounts:read',
  'accounts:write',
  'journals:read',
  'journals:write',
  'journals:post',
  'products:read',
  'products:write',
  'warehouses:read',
  'warehouses:write',
  'inventory:read',
  'inventory:write',
  'reports:read',
  'users:read',
  'users:write',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

export const ROLE_CODES = ['ADMIN', 'ACCOUNTANT', 'STOREKEEPER', 'VIEWER'] as const;
export type RoleCode = (typeof ROLE_CODES)[number];

/** Chart-of-accounts codes the inventory/GL integration and closing depend on. */
export const SYSTEM_ACCOUNT_CODES = {
  inventory: '1200',
  accountsPayable: '2000',
  retainedEarnings: '3100',
  salesRevenue: '4000',
  costOfGoodsSold: '5000',
  operatingExpenses: '5100',
} as const;

export const FISCAL_PERIOD_STATUSES = ['OPEN', 'CLOSED'] as const;
export type FiscalPeriodStatus = (typeof FISCAL_PERIOD_STATUSES)[number];

export const FISCAL_YEAR_STATUSES = ['OPEN', 'CLOSED'] as const;
export type FiscalYearStatus = (typeof FISCAL_YEAR_STATUSES)[number];
