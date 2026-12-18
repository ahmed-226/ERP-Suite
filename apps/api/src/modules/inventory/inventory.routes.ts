import { Router } from 'express';
import type { Request } from 'express';
import {
  adjustmentSchema,
  createPurchaseRequisitionSchema,
  createReservationSchema,
  createReturnSchema,
  createStocktakeSchema,
  issueSchema,
  money,
  moneyToNumber,
  movementFilterSchema,
  quarantineSchema,
  receiptSchema,
  signedMovementQuantity,
  stockFilterSchema,
  transferSchema,
  upsertReorderRuleSchema,
  type MovementType,
} from '@erp/shared';
import { prisma } from '../../db/db';
import { ApiError, notFound } from '../../lib/errors';
import { requireAuth, requirePermission } from '../../middleware/auth';
import { assertPeriodOpen } from '../fiscal/fiscal.service';
import {
  applyStockDeltas,
  availableQuantity,
  lockProductCosting,
  movementInclude,
  serializeMovement,
  serializeStock,
  stockInclude,
  type PrismaTx,
} from './inventory.view';
import { postInventoryJournal, systemAccountIds } from '../integration/gl-posting';

export const inventoryRouter = Router();

inventoryRouter.use(requireAuth);

function idempotencyKey(req: Request): string | null {
  const value = req.header('idempotency-key');
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

async function withInventoryIdempotency<T>(
  req: Request,
  operation: string,
  work: (tx: PrismaTx) => Promise<T>,
): Promise<{ status: number; body: T }> {
  const key = idempotencyKey(req);
  if (!key) {
    const body = await prisma.$transaction((tx) => work(tx));
    return { status: 201, body };
  }

  const companyId = req.user!.companyId;
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('erp-inventory-idempotency'), hashtext(${companyId}), hashtext(${key}))`;
    const existing = await tx.inventoryIdempotencyKey.findUnique({
      where: { companyId_key: { companyId, key } },
      select: { statusCode: true, response: true },
    });
    if (existing) {
      return { status: existing.statusCode, body: existing.response as T };
    }
    const body = await work(tx);
    await tx.inventoryIdempotencyKey.create({
      data: {
        companyId,
        key,
        operation,
        statusCode: 201,
        response: body as object,
      },
    });
    return { status: 201, body };
  });
}

async function assertProductInCompany(companyId: string, productId: string): Promise<void> {
  const exists = await prisma.product.findFirst({
    where: { productId, companyId },
    select: { productId: true },
  });
  if (!exists) throw notFound('Product');
}

async function assertWarehouseInCompany(companyId: string, warehouseId: string): Promise<void> {
  const exists = await prisma.warehouse.findFirst({
    where: { warehouseId, companyId },
    select: { warehouseId: true },
  });
  if (!exists) throw notFound('Warehouse');
}

/** GET /inventory/stock?productId=&warehouseId=&lowStock=&search= */
inventoryRouter.get('/stock', requirePermission('inventory:read'), async (req, res) => {
  const filter = stockFilterSchema.parse(req.query);
  const rows = await prisma.inventoryStock.findMany({
    where: {
      companyId: req.user!.companyId,
      ...(filter.productId ? { productId: filter.productId } : {}),
      ...(filter.warehouseId ? { warehouseId: filter.warehouseId } : {}),
    },
    include: stockInclude,
  });
  let stock = rows.map(serializeStock);
  if (filter.lowStock) stock = stock.filter((s) => s.isLowStock);
  if (filter.search) {
    const q = String(filter.search).toLowerCase();
    stock = stock.filter((s) => `${s.sku} ${s.productName}`.toLowerCase().includes(q));
  }
  res.status(200).json(stock.sort((a, b) => a.sku.localeCompare(b.sku)));
});

/** GET /inventory/movements?productId=&warehouseId=&movementType=&from=&to= */
inventoryRouter.get('/movements', requirePermission('inventory:read'), async (req, res) => {
  const filter = movementFilterSchema.parse(req.query);
  const movements = await prisma.inventoryTransaction.findMany({
    where: {
      companyId: req.user!.companyId,
      ...(filter.productId ? { productId: filter.productId } : {}),
      ...(filter.warehouseId ? { warehouseId: filter.warehouseId } : {}),
      ...(filter.movementType ? { movementType: filter.movementType } : {}),
      ...(filter.from || filter.to
        ? {
            createdAt: {
              ...(filter.from ? { gte: new Date(`${filter.from}T00:00:00.000Z`) } : {}),
              ...(filter.to ? { lte: new Date(`${filter.to}T23:59:59.999Z`) } : {}),
            },
          }
        : {}),
    },
    orderBy: { createdAt: 'desc' },
    include: movementInclude,
  });
  res.status(200).json(movements.map(serializeMovement));
});

/** Creates the movement record + applies the stock delta atomically. */
function recordMovement(
  tx: PrismaTx,
  args: {
    companyId: string;
    productId: string;
    warehouseId: string;
    movementType: MovementType;
    quantity: number;
    unitCost: number;
    referenceId: string | null;
    userId: string;
  },
) {
  return tx.inventoryTransaction.create({
    data: {
      companyId: args.companyId,
      productId: args.productId,
      warehouseId: args.warehouseId,
      movementType: args.movementType,
      quantity: args.quantity,
      unitCost: args.unitCost,
      referenceId: args.referenceId,
      createdBy: args.userId,
    },
    include: movementInclude,
  });
}

/** POST /inventory/receipts — stock in. */
inventoryRouter.post('/receipts', requirePermission('inventory:write'), async (req, res) => {
  const input = receiptSchema.parse(req.body);
  const companyId = req.user!.companyId;
  await assertProductInCompany(companyId, input.productId);
  await assertWarehouseInCompany(companyId, input.warehouseId);

  const result = await withInventoryIdempotency(req, 'receipt', async (tx) => {
    await assertPeriodOpen(tx, companyId, new Date().toISOString().slice(0, 10));
    // Moving average is company-wide: blend the received cost into the value of
    // all on-hand units before the stock delta lands. Locking the product first
    // keeps concurrent receipts from overwriting each other's blend.
    await lockProductCosting(tx, input.productId);
    const product = await tx.product.findUniqueOrThrow({
      where: { productId: input.productId },
      select: { averageCost: true },
    });
    const onHand = await tx.inventoryStock.aggregate({
      where: { companyId, productId: input.productId },
      _sum: { quantityOnHand: true },
    });
    const existingQty = onHand._sum.quantityOnHand ?? 0;
    const newAverage = money(existingQty)
      .times(product.averageCost.toString())
      .plus(money(input.quantity).times(input.unitCost))
      .dividedBy(existingQty + input.quantity);
    await tx.product.update({
      where: { productId: input.productId },
      data: { averageCost: newAverage },
    });

    await applyStockDeltas(tx, {
      companyId,
      productId: input.productId,
      deltas: [{ warehouseId: input.warehouseId, quantityDelta: input.quantity }],
    });
    const created = await recordMovement(tx, {
      companyId,
      productId: input.productId,
      warehouseId: input.warehouseId,
      movementType: 'GOODS_RECEIPT',
      quantity: signedMovementQuantity('GOODS_RECEIPT', input.quantity),
      unitCost: input.unitCost,
      referenceId: input.referenceId ?? null,
      userId: req.user!.userId,
    });
    // Inventory → GL (WORKFLOWS.md §7): DR Inventory / CR Accounts Payable.
    const amount = money(input.quantity).times(input.unitCost);
    if (!amount.isZero()) {
      const accounts = await systemAccountIds(tx, companyId);
      await postInventoryJournal(tx, {
        companyId,
        userId: req.user!.userId,
        entryDate: new Date(),
        referenceType: 'INVENTORY_RECEIPT',
        referenceId: created.transactionId,
        debitAccountId: accounts.inventory,
        creditAccountId: accounts.accountsPayable,
        amount,
      });
    }
    // Receiving against an OPEN purchase requisition (same product/warehouse)
    // books the quantity in; reaching the ordered quantity fulfils it.
    if (input.referenceId) {
      const requisition = await tx.purchaseRequisition.findFirst({
        where: {
          requisitionId: input.referenceId,
          companyId,
          productId: input.productId,
          warehouseId: input.warehouseId,
          status: 'OPEN',
        },
      });
      if (requisition) {
        const received = requisition.quantityReceived + input.quantity;
        await tx.purchaseRequisition.update({
          where: { requisitionId: requisition.requisitionId },
          data: {
            quantityReceived: received,
            status: received >= requisition.quantity ? 'FULFILLED' : 'OPEN',
          },
        });
      }
    }
    return serializeMovement(created);
  });
  res.status(result.status).json(result.body);
});

/** POST /inventory/issues — stock out; fails on insufficient available stock. */
inventoryRouter.post('/issues', requirePermission('inventory:write'), async (req, res) => {
  const input = issueSchema.parse(req.body);
  const companyId = req.user!.companyId;
  await assertProductInCompany(companyId, input.productId);
  await assertWarehouseInCompany(companyId, input.warehouseId);

  const result = await withInventoryIdempotency(req, 'issue', async (tx) => {
    await assertPeriodOpen(tx, companyId, new Date().toISOString().slice(0, 10));
    const product = await tx.product.findUniqueOrThrow({
      where: { productId: input.productId },
      select: { averageCost: true },
    });
    const unitCost = Number(product.averageCost);

    // Fulfilling a reservation issues from its reserved pool: on-hand and the
    // reserved aggregate drop together, and the reservation tracks progress.
    let reservation: { reservationId: string; quantity: number; fulfilledQuantity: number } | null =
      null;
    if (input.reservationId) {
      const found = await tx.inventoryReservation.findFirst({
        where: { reservationId: input.reservationId, companyId },
      });
      if (!found) throw notFound('Reservation');
      if (found.productId !== input.productId || found.warehouseId !== input.warehouseId) {
        throw new ApiError(
          422,
          'RESERVATION_MISMATCH',
          'Reservation does not match the issue product/warehouse',
        );
      }
      if (found.status !== 'ACTIVE') {
        throw new ApiError(409, 'RESERVATION_NOT_ACTIVE', 'Reservation is no longer active');
      }
      const remaining = found.quantity - found.fulfilledQuantity;
      if (input.quantity > remaining) {
        throw new ApiError(
          422,
          'RESERVATION_EXCEEDED',
          `Issue of ${input.quantity} exceeds the ${remaining} units left on this reservation`,
        );
      }
      reservation = found;
    }

    await applyStockDeltas(tx, {
      companyId,
      productId: input.productId,
      deltas: [
        {
          warehouseId: input.warehouseId,
          quantityDelta: -input.quantity,
          reservedDelta: reservation ? -input.quantity : undefined,
        },
      ],
    });
    const created = await recordMovement(tx, {
      companyId,
      productId: input.productId,
      warehouseId: input.warehouseId,
      movementType: 'SALES_ISSUE',
      quantity: signedMovementQuantity('SALES_ISSUE', input.quantity),
      unitCost,
      referenceId: input.referenceId ?? null,
      userId: req.user!.userId,
    });
    // Inventory → GL (WORKFLOWS.md §8): DR COGS / CR Inventory, at valuation cost.
    const amount = money(input.quantity).times(unitCost);
    if (!amount.isZero()) {
      const accounts = await systemAccountIds(tx, companyId);
      await postInventoryJournal(tx, {
        companyId,
        userId: req.user!.userId,
        entryDate: new Date(),
        referenceType: 'SALES_ISSUE',
        referenceId: created.transactionId,
        debitAccountId: accounts.costOfGoodsSold,
        creditAccountId: accounts.inventory,
        amount,
      });
    }
    if (reservation) {
      const fulfilled = reservation.fulfilledQuantity + input.quantity;
      await tx.inventoryReservation.update({
        where: { reservationId: reservation.reservationId },
        data: {
          fulfilledQuantity: fulfilled,
          status: fulfilled >= reservation.quantity ? 'FULFILLED' : 'ACTIVE',
        },
      });
    }
    return serializeMovement(created);
  });
  res.status(result.status).json(result.body);
});

/** POST /inventory/transfers — TRANSFER_OUT + TRANSFER_IN pair. */
inventoryRouter.post('/transfers', requirePermission('inventory:write'), async (req, res) => {
  const input = transferSchema.parse(req.body);
  const companyId = req.user!.companyId;
  await assertProductInCompany(companyId, input.productId);
  await assertWarehouseInCompany(companyId, input.fromWarehouseId);
  await assertWarehouseInCompany(companyId, input.toWarehouseId);

  const result = await withInventoryIdempotency(req, 'transfer', async (tx) => {
    await assertPeriodOpen(tx, companyId, new Date().toISOString().slice(0, 10));
    const product = await tx.product.findUniqueOrThrow({
      where: { productId: input.productId },
      select: { averageCost: true },
    });
    const unitCost = Number(product.averageCost);
    await applyStockDeltas(tx, {
      companyId,
      productId: input.productId,
      deltas: [
        { warehouseId: input.fromWarehouseId, quantityDelta: -input.quantity },
        { warehouseId: input.toWarehouseId, quantityDelta: input.quantity },
      ],
    });
    const out = await recordMovement(tx, {
      companyId,
      productId: input.productId,
      warehouseId: input.fromWarehouseId,
      movementType: 'TRANSFER_OUT',
      quantity: signedMovementQuantity('TRANSFER_OUT', input.quantity),
      unitCost,
      referenceId: null,
      userId: req.user!.userId,
    });
    const inc = await recordMovement(tx, {
      companyId,
      productId: input.productId,
      warehouseId: input.toWarehouseId,
      movementType: 'TRANSFER_IN',
      quantity: signedMovementQuantity('TRANSFER_IN', input.quantity),
      unitCost,
      referenceId: out.transactionId,
      userId: req.user!.userId,
    });
    return [out, inc].map(serializeMovement);
  });
  res.status(result.status).json(result.body);
});

/** POST /inventory/adjustments — signed delta with a reason. */
inventoryRouter.post('/adjustments', requirePermission('inventory:write'), async (req, res) => {
  const input = adjustmentSchema.parse(req.body);
  const companyId = req.user!.companyId;
  await assertProductInCompany(companyId, input.productId);
  await assertWarehouseInCompany(companyId, input.warehouseId);

  const result = await withInventoryIdempotency(req, 'adjustment', async (tx) => {
    await assertPeriodOpen(tx, companyId, new Date().toISOString().slice(0, 10));
    const product = await tx.product.findUniqueOrThrow({
      where: { productId: input.productId },
      select: { averageCost: true },
    });
    const unitCost = Number(product.averageCost);
    await applyStockDeltas(tx, {
      companyId,
      productId: input.productId,
      deltas: [{ warehouseId: input.warehouseId, quantityDelta: input.quantityDelta }],
    });
    const created = await recordMovement(tx, {
      companyId,
      productId: input.productId,
      warehouseId: input.warehouseId,
      movementType: 'ADJUSTMENT',
      quantity: input.quantityDelta,
      unitCost,
      referenceId: null,
      userId: req.user!.userId,
    });
    // Inventory → GL (WORKFLOWS.md §10): a write-off expenses the lost value,
    // a gain brings it back. Zero-value adjustments post nothing (documented).
    const amount = money(Math.abs(input.quantityDelta)).times(unitCost);
    if (!amount.isZero()) {
      const accounts = await systemAccountIds(tx, companyId);
      const writeOff = input.quantityDelta < 0;
      await postInventoryJournal(tx, {
        companyId,
        userId: req.user!.userId,
        entryDate: new Date(),
        referenceType: 'ADJUSTMENT',
        referenceId: created.transactionId,
        debitAccountId: writeOff ? accounts.operatingExpenses : accounts.inventory,
        creditAccountId: writeOff ? accounts.inventory : accounts.operatingExpenses,
        amount,
      });
    }
    return serializeMovement(created);
  });
  res.status(result.status).json(result.body);
});

// ------------------------------------------------------------- reservations

const reservationInclude = {
  product: { select: { sku: true, name: true } },
  warehouse: { select: { code: true, name: true } },
  creator: { select: { fullName: true } },
} as const;

function serializeReservation(r: {
  reservationId: string;
  productId: string;
  warehouseId: string;
  quantity: number;
  fulfilledQuantity: number;
  status: 'ACTIVE' | 'FULFILLED' | 'RELEASED';
  referenceId: string | null;
  createdBy: string;
  createdAt: Date;
  product: { sku: string; name: string };
  warehouse: { code: string; name: string };
  creator: { fullName: string };
}) {
  return {
    reservationId: r.reservationId,
    productId: r.productId,
    warehouseId: r.warehouseId,
    sku: r.product.sku,
    productName: r.product.name,
    warehouseCode: r.warehouse.code,
    warehouseName: r.warehouse.name,
    quantity: r.quantity,
    fulfilledQuantity: r.fulfilledQuantity,
    remainingQuantity: r.quantity - r.fulfilledQuantity,
    status: r.status,
    referenceId: r.referenceId,
    createdBy: r.createdBy,
    createdByName: r.creator.fullName,
    createdAt: r.createdAt.toISOString(),
  };
}

/** GET /inventory/reservations?status=&productId=&warehouseId= */
inventoryRouter.get('/reservations', requirePermission('inventory:read'), async (req, res) => {
  const companyId = req.user!.companyId;
  const status = typeof req.query.status === 'string' ? req.query.status : undefined;
  const productId = typeof req.query.productId === 'string' ? req.query.productId : undefined;
  const warehouseId = typeof req.query.warehouseId === 'string' ? req.query.warehouseId : undefined;
  const rows = await prisma.inventoryReservation.findMany({
    where: {
      companyId,
      ...(status === 'ACTIVE' || status === 'FULFILLED' || status === 'RELEASED' ? { status } : {}),
      ...(productId ? { productId } : {}),
      ...(warehouseId ? { warehouseId } : {}),
    },
    include: reservationInclude,
    orderBy: { createdAt: 'desc' },
  });
  res.status(200).json(rows.map(serializeReservation));
});

/** GET /inventory/reservations/:reservationId */
inventoryRouter.get('/reservations/:reservationId', requirePermission('inventory:read'), async (req, res) => {
  const row = await prisma.inventoryReservation.findFirst({
    where: { reservationId: req.params.reservationId as string, companyId: req.user!.companyId },
    include: reservationInclude,
  });
  if (!row) throw notFound('Reservation');
  res.status(200).json(serializeReservation(row));
});

/** POST /inventory/reservations — allocate available stock to a fulfilment promise. */
inventoryRouter.post('/reservations', requirePermission('inventory:write'), async (req, res) => {
  const input = createReservationSchema.parse(req.body);
  const companyId = req.user!.companyId;
  await assertProductInCompany(companyId, input.productId);
  await assertWarehouseInCompany(companyId, input.warehouseId);

  const result = await withInventoryIdempotency(req, 'reservation', async (tx) => {
    await applyStockDeltas(tx, {
      companyId,
      productId: input.productId,
      deltas: [{ warehouseId: input.warehouseId, quantityDelta: 0, reservedDelta: input.quantity }],
    });
    const created = await tx.inventoryReservation.create({
      data: {
        companyId,
        productId: input.productId,
        warehouseId: input.warehouseId,
        quantity: input.quantity,
        referenceId: input.referenceId ?? null,
        createdBy: req.user!.userId,
      },
      include: reservationInclude,
    });
    return serializeReservation(created);
  });
  res.status(result.status).json(result.body);
});

/** POST /inventory/reservations/:reservationId/release — cancel the unfulfilled remainder. */
inventoryRouter.post(
  '/reservations/:reservationId/release',
  requirePermission('inventory:write'),
  async (req, res) => {
    const companyId = req.user!.companyId;
    const released = await prisma.$transaction(async (tx) => {
      const row = await tx.inventoryReservation.findFirst({
        where: { reservationId: req.params.reservationId as string, companyId },
      });
      if (!row) throw notFound('Reservation');
      if (row.status !== 'ACTIVE') {
        throw new ApiError(409, 'RESERVATION_NOT_ACTIVE', 'Reservation is no longer active');
      }
      const remaining = row.quantity - row.fulfilledQuantity;
      if (remaining > 0) {
        await applyStockDeltas(tx, {
          companyId,
          productId: row.productId,
          deltas: [{ warehouseId: row.warehouseId, quantityDelta: 0, reservedDelta: -remaining }],
        });
      }
      await tx.inventoryReservation.update({
        where: { reservationId: row.reservationId },
        data: { status: 'RELEASED' },
      });
      return tx.inventoryReservation.findUniqueOrThrow({
        where: { reservationId: row.reservationId },
        include: reservationInclude,
      });
    });
    res.status(200).json(serializeReservation(released));
  },
);

// ------------------------------------------------------------------- returns

const returnInclude = {
  product: { select: { sku: true, name: true } },
  warehouse: { select: { code: true, name: true } },
  creator: { select: { fullName: true } },
} as const;

function serializeReturn(r: {
  returnId: string;
  kind: 'CUSTOMER' | 'SUPPLIER';
  disposition: 'GOOD' | 'QUARANTINE' | null;
  originalTransactionId: string;
  movementId: string | null;
  journalEntryId: string | null;
  productId: string;
  warehouseId: string;
  quantity: number;
  unitCost: { toString(): string };
  createdBy: string;
  createdAt: Date;
  product: { sku: string; name: string };
  warehouse: { code: string; name: string };
  creator: { fullName: string };
}) {
  return {
    returnId: r.returnId,
    kind: r.kind,
    disposition: r.disposition,
    originalTransactionId: r.originalTransactionId,
    transactionId: r.movementId,
    journalEntryId: r.journalEntryId,
    productId: r.productId,
    warehouseId: r.warehouseId,
    sku: r.product.sku,
    productName: r.product.name,
    warehouseCode: r.warehouse.code,
    quantity: r.quantity,
    unitCost: Number(r.unitCost.toString()),
    createdBy: r.createdBy,
    createdByName: r.creator.fullName,
    createdAt: r.createdAt.toISOString(),
  };
}

/** GET /inventory/returns?kind=&productId=&warehouseId= */
inventoryRouter.get('/returns', requirePermission('inventory:read'), async (req, res) => {
  const companyId = req.user!.companyId;
  const kind = req.query.kind === 'CUSTOMER' || req.query.kind === 'SUPPLIER' ? req.query.kind : undefined;
  const productId = typeof req.query.productId === 'string' ? req.query.productId : undefined;
  const warehouseId = typeof req.query.warehouseId === 'string' ? req.query.warehouseId : undefined;
  const rows = await prisma.inventoryReturn.findMany({
    where: {
      companyId,
      ...(kind ? { kind } : {}),
      ...(productId ? { productId } : {}),
      ...(warehouseId ? { warehouseId } : {}),
    },
    include: returnInclude,
    orderBy: { createdAt: 'desc' },
  });
  res.status(200).json(rows.map(serializeReturn));
});

/**
 * POST /inventory/returns — customer return against a SALES_ISSUE (DR Inventory /
 * CR COGS at the original movement cost), supplier return against a GOODS_RECEIPT
 * (DR AP / CR Inventory). The returned quantity can never exceed what the original
 * movement still has unreturned.
 */
inventoryRouter.post('/returns', requirePermission('inventory:write'), async (req, res) => {
  const input = createReturnSchema.parse(req.body);
  const companyId = req.user!.companyId;

  const result = await withInventoryIdempotency(req, 'return', async (tx) => {
    await assertPeriodOpen(tx, companyId, new Date().toISOString().slice(0, 10));
    const original = await tx.inventoryTransaction.findFirst({
      where: { transactionId: input.originalTransactionId, companyId },
    });
    if (!original) throw notFound('Original movement');
    const expectedType = input.kind === 'CUSTOMER' ? 'SALES_ISSUE' : 'GOODS_RECEIPT';
    if (original.movementType !== expectedType) {
      throw new ApiError(
        422,
        'RETURN_ORIGIN_MISMATCH',
        `${input.kind} returns must reference a ${expectedType} movement`,
      );
    }
    const already = await tx.inventoryReturn.aggregate({
      where: { companyId, originalTransactionId: original.transactionId },
      _sum: { quantity: true },
    });
    const remaining = Math.abs(original.quantity) - (already._sum.quantity ?? 0);
    if (input.quantity > remaining) {
      throw new ApiError(
        422,
        'RETURN_QUANTITY_EXCEEDED',
        `Return of ${input.quantity} exceeds the ${remaining} units still returnable on the original movement`,
      );
    }
    const unitCost = Number(original.unitCost);
    const disposition = input.kind === 'CUSTOMER' ? (input.disposition ?? 'GOOD') : null;

    const created = await tx.inventoryReturn.create({
      data: {
        companyId,
        kind: input.kind,
        disposition,
        originalTransactionId: original.transactionId,
        productId: original.productId,
        warehouseId: original.warehouseId,
        quantity: input.quantity,
        unitCost: original.unitCost,
        createdBy: req.user!.userId,
      },
      include: returnInclude,
    });

    const isCustomer = input.kind === 'CUSTOMER';
    await applyStockDeltas(tx, {
      companyId,
      productId: original.productId,
      deltas: [
        {
          warehouseId: original.warehouseId,
          quantityDelta: isCustomer ? input.quantity : -input.quantity,
          quarantinedDelta: disposition === 'QUARANTINE' ? input.quantity : undefined,
        },
      ],
    });
    const movementType = isCustomer ? 'CUSTOMER_RETURN' : 'SUPPLIER_RETURN';
    const movement = await recordMovement(tx, {
      companyId,
      productId: original.productId,
      warehouseId: original.warehouseId,
      movementType,
      quantity: signedMovementQuantity(movementType, input.quantity),
      unitCost,
      referenceId: created.returnId,
      userId: req.user!.userId,
    });

    let journalEntryId: string | null = null;
    const amount = money(input.quantity).times(unitCost);
    if (!amount.isZero()) {
      const accounts = await systemAccountIds(tx, companyId);
      journalEntryId = await postInventoryJournal(tx, {
        companyId,
        userId: req.user!.userId,
        entryDate: new Date(),
        referenceType: movementType,
        referenceId: movement.transactionId,
        debitAccountId: isCustomer ? accounts.inventory : accounts.accountsPayable,
        creditAccountId: isCustomer ? accounts.costOfGoodsSold : accounts.inventory,
        amount,
      });
    }

    const updated = await tx.inventoryReturn.update({
      where: { returnId: created.returnId },
      data: { movementId: movement.transactionId, journalEntryId },
      include: returnInclude,
    });
    return serializeReturn(updated);
  });
  res.status(result.status).json(result.body);
});

// --------------------------------------------------------------- quarantine

function quarantineMovementHandler(
  operation: 'quarantine' | 'release' | 'writeOff',
  delta: { quantityDelta: number; quarantinedDelta: number },
  movementType: MovementType,
) {
  return async (req: Request, res: import('express').Response) => {
    const input = quarantineSchema.parse(req.body);
    const companyId = req.user!.companyId;
    await assertProductInCompany(companyId, input.productId);
    await assertWarehouseInCompany(companyId, input.warehouseId);

    const result = await withInventoryIdempotency(req, operation, async (tx) => {
      if (operation === 'writeOff') {
        await assertPeriodOpen(tx, companyId, new Date().toISOString().slice(0, 10));
      }
      const product = await tx.product.findUniqueOrThrow({
        where: { productId: input.productId },
        select: { averageCost: true },
      });
      const unitCost = Number(product.averageCost);
      await applyStockDeltas(tx, {
        companyId,
        productId: input.productId,
        deltas: [
          {
            warehouseId: input.warehouseId,
            quantityDelta: delta.quantityDelta * input.quantity,
            quarantinedDelta: delta.quarantinedDelta * input.quantity,
          },
        ],
      });
      const created = await recordMovement(tx, {
        companyId,
        productId: input.productId,
        warehouseId: input.warehouseId,
        movementType,
        quantity: signedMovementQuantity(movementType, input.quantity),
        unitCost,
        referenceId: null,
        userId: req.user!.userId,
      });
      if (operation === 'writeOff') {
        const amount = money(input.quantity).times(unitCost);
        if (!amount.isZero()) {
          const accounts = await systemAccountIds(tx, companyId);
          await postInventoryJournal(tx, {
            companyId,
            userId: req.user!.userId,
            entryDate: new Date(),
            referenceType: 'DAMAGE_WRITE_OFF',
            referenceId: created.transactionId,
            debitAccountId: accounts.operatingExpenses,
            creditAccountId: accounts.inventory,
            amount,
          });
        }
      }
      return serializeMovement(created);
    });
    res.status(result.status).json(result.body);
  };
}

inventoryRouter.post(
  '/quarantine',
  requirePermission('inventory:write'),
  quarantineMovementHandler('quarantine', { quantityDelta: 0, quarantinedDelta: 1 }, 'QUARANTINE'),
);
inventoryRouter.post(
  '/quarantine/release',
  requirePermission('inventory:write'),
  quarantineMovementHandler('release', { quantityDelta: 0, quarantinedDelta: -1 }, 'QUARANTINE_RELEASE'),
);
inventoryRouter.post(
  '/quarantine/write-off',
  requirePermission('inventory:write'),
  quarantineMovementHandler('writeOff', { quantityDelta: -1, quarantinedDelta: -1 }, 'DAMAGE_WRITE_OFF'),
);

// ------------------------------------------------------ reorder + requisitions

const ruleInclude = {
  product: { select: { sku: true, name: true } },
  warehouse: { select: { code: true, name: true } },
} as const;

function serializeRule(r: {
  ruleId: string;
  productId: string;
  warehouseId: string;
  reorderPoint: number;
  targetQuantity: number | null;
  leadTimeDays: number;
  product: { sku: string; name: string };
  warehouse: { code: string; name: string };
}) {
  return {
    ruleId: r.ruleId,
    productId: r.productId,
    warehouseId: r.warehouseId,
    sku: r.product.sku,
    productName: r.product.name,
    warehouseCode: r.warehouse.code,
    warehouseName: r.warehouse.name,
    reorderPoint: r.reorderPoint,
    targetQuantity: r.targetQuantity,
    leadTimeDays: r.leadTimeDays,
  };
}

/** GET /inventory/reorder-rules */
inventoryRouter.get('/reorder-rules', requirePermission('inventory:read'), async (req, res) => {
  const rows = await prisma.inventoryReorderRule.findMany({
    where: { companyId: req.user!.companyId },
    include: ruleInclude,
    orderBy: { product: { sku: 'asc' } },
  });
  res.status(200).json(rows.map(serializeRule));
});

/** PUT /inventory/reorder-rules — create or replace the rule for a bucket. */
inventoryRouter.put('/reorder-rules', requirePermission('inventory:write'), async (req, res) => {
  const input = upsertReorderRuleSchema.parse(req.body);
  const companyId = req.user!.companyId;
  await assertProductInCompany(companyId, input.productId);
  await assertWarehouseInCompany(companyId, input.warehouseId);

  const row = await prisma.inventoryReorderRule.upsert({
    where: { productId_warehouseId: { productId: input.productId, warehouseId: input.warehouseId } },
    create: {
      companyId,
      productId: input.productId,
      warehouseId: input.warehouseId,
      reorderPoint: input.reorderPoint,
      targetQuantity: input.targetQuantity ?? null,
      leadTimeDays: input.leadTimeDays ?? 7,
    },
    update: {
      reorderPoint: input.reorderPoint,
      targetQuantity: input.targetQuantity ?? null,
      leadTimeDays: input.leadTimeDays ?? 7,
    },
    include: ruleInclude,
  });
  res.status(200).json(serializeRule(row));
});

/**
 * GET /inventory/reorder-suggestions?warehouseId= — buckets whose available
 * quantity is at/below their reorder point (rule, else product threshold).
 * Suggested quantity tops up to the rule target when set, otherwise covers
 * the shortfall plus lead-time demand at the last-30-days issue rate.
 */
inventoryRouter.get('/reorder-suggestions', requirePermission('inventory:read'), async (req, res) => {
  const companyId = req.user!.companyId;
  const warehouseId = typeof req.query.warehouseId === 'string' ? req.query.warehouseId : undefined;
  const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

  const [stockRows, rules, demand] = await Promise.all([
    prisma.inventoryStock.findMany({
      where: { companyId, ...(warehouseId ? { warehouseId } : {}) },
      include: {
        product: { select: { sku: true, name: true, reorderThreshold: true, averageCost: true } },
        warehouse: { select: { code: true, name: true } },
      },
    }),
    prisma.inventoryReorderRule.findMany({
      where: { companyId, ...(warehouseId ? { warehouseId } : {}) },
      include: ruleInclude,
    }),
    prisma.inventoryTransaction.groupBy({
      by: ['productId', 'warehouseId'],
      where: { companyId, movementType: 'SALES_ISSUE', createdAt: { gte: since } },
      _sum: { quantity: true },
    }),
  ]);
  const demandByKey = new Map(
    demand.map((d) => [`${d.productId}|${d.warehouseId}`, Math.abs(d._sum.quantity ?? 0)]),
  );
  const ruleByKey = new Map(rules.map((r) => [`${r.productId}|${r.warehouseId}`, r]));

  interface Bucket {
    productId: string;
    warehouseId: string;
    sku: string;
    productName: string;
    warehouseCode: string;
    warehouseName: string;
    quantityOnHand: number;
    quantityReserved: number;
    quantityQuarantined: number;
    reorderThreshold: number;
    averageCost: { toString(): string };
  }
  const buckets = new Map<string, Bucket>();
  for (const s of stockRows) {
    buckets.set(`${s.productId}|${s.warehouseId}`, {
      productId: s.productId,
      warehouseId: s.warehouseId,
      sku: s.product.sku,
      productName: s.product.name,
      warehouseCode: s.warehouse.code,
      warehouseName: s.warehouse.name,
      quantityOnHand: s.quantityOnHand,
      quantityReserved: s.quantityReserved,
      quantityQuarantined: s.quantityQuarantined,
      reorderThreshold: s.product.reorderThreshold,
      averageCost: s.product.averageCost,
    });
  }
  // Rules for buckets with no stock row yet still generate suggestions.
  for (const r of rules) {
    const key = `${r.productId}|${r.warehouseId}`;
    if (!buckets.has(key)) {
      const product = await prisma.product.findFirst({
        where: { productId: r.productId, companyId },
        select: { reorderThreshold: true, averageCost: true },
      });
      buckets.set(key, {
        productId: r.productId,
        warehouseId: r.warehouseId,
        sku: r.product.sku,
        productName: r.product.name,
        warehouseCode: r.warehouse.code,
        warehouseName: r.warehouse.name,
        quantityOnHand: 0,
        quantityReserved: 0,
        quantityQuarantined: 0,
        reorderThreshold: product?.reorderThreshold ?? 0,
        averageCost: product?.averageCost ?? { toString: () => '0' },
      });
    }
  }

  const suggestions = [...buckets.values()].flatMap((b) => {
    const rule = ruleByKey.get(`${b.productId}|${b.warehouseId}`);
    const reorderPoint = rule?.reorderPoint ?? b.reorderThreshold;
    const quantityAvailable = availableQuantity(b);
    if (quantityAvailable > reorderPoint) return [];
    const leadTimeDays = rule?.leadTimeDays ?? 7;
    const recentDemandQuantity = demandByKey.get(`${b.productId}|${b.warehouseId}`) ?? 0;
    const leadDemand = Math.ceil((recentDemandQuantity / 30) * leadTimeDays);
    const suggested =
      rule?.targetQuantity != null
        ? rule.targetQuantity - quantityAvailable
        : reorderPoint - quantityAvailable + leadDemand;
    const suggestedQuantity = Math.max(1, suggested);
    return [
      {
        productId: b.productId,
        warehouseId: b.warehouseId,
        sku: b.sku,
        productName: b.productName,
        warehouseCode: b.warehouseCode,
        warehouseName: b.warehouseName,
        quantityOnHand: b.quantityOnHand,
        quantityReserved: b.quantityReserved,
        quantityQuarantined: b.quantityQuarantined,
        quantityAvailable,
        reorderPoint,
        targetQuantity: rule?.targetQuantity ?? null,
        leadTimeDays,
        recentDemandQuantity,
        suggestedQuantity,
        estimatedCost: moneyToNumber(money(suggestedQuantity).times(b.averageCost.toString())),
      },
    ];
  });
  suggestions.sort((a, b2) => a.sku.localeCompare(b2.sku));
  res.status(200).json(suggestions);
});

const requisitionInclude = {
  product: { select: { sku: true, name: true } },
  warehouse: { select: { code: true, name: true } },
  creator: { select: { fullName: true } },
} as const;

function serializeRequisition(r: {
  requisitionId: string;
  productId: string;
  warehouseId: string;
  quantity: number;
  quantityReceived: number;
  status: 'OPEN' | 'FULFILLED' | 'CANCELLED';
  source: 'MANUAL' | 'REORDER_SUGGESTION';
  createdBy: string;
  createdAt: Date;
  product: { sku: string; name: string };
  warehouse: { code: string; name: string };
  creator: { fullName: string };
}) {
  return {
    requisitionId: r.requisitionId,
    productId: r.productId,
    warehouseId: r.warehouseId,
    sku: r.product.sku,
    productName: r.product.name,
    warehouseCode: r.warehouse.code,
    warehouseName: r.warehouse.name,
    quantity: r.quantity,
    quantityReceived: r.quantityReceived,
    status: r.status,
    source: r.source,
    createdBy: r.createdBy,
    createdByName: r.creator.fullName,
    createdAt: r.createdAt.toISOString(),
  };
}

/** GET /inventory/purchase-requisitions?status= */
inventoryRouter.get('/purchase-requisitions', requirePermission('inventory:read'), async (req, res) => {
  const companyId = req.user!.companyId;
  const status = typeof req.query.status === 'string' ? req.query.status : undefined;
  const rows = await prisma.purchaseRequisition.findMany({
    where: {
      companyId,
      ...(status === 'OPEN' || status === 'FULFILLED' || status === 'CANCELLED' ? { status } : {}),
    },
    include: requisitionInclude,
    orderBy: { createdAt: 'desc' },
  });
  res.status(200).json(rows.map(serializeRequisition));
});

/** POST /inventory/purchase-requisitions — raise the purchase document. */
inventoryRouter.post('/purchase-requisitions', requirePermission('inventory:write'), async (req, res) => {
  const input = createPurchaseRequisitionSchema.parse(req.body);
  const companyId = req.user!.companyId;
  await assertProductInCompany(companyId, input.productId);
  await assertWarehouseInCompany(companyId, input.warehouseId);

  const result = await withInventoryIdempotency(req, 'purchase-requisition', async (tx) => {
    const created = await tx.purchaseRequisition.create({
      data: {
        companyId,
        productId: input.productId,
        warehouseId: input.warehouseId,
        quantity: input.quantity,
        source: input.source ?? 'MANUAL',
        createdBy: req.user!.userId,
      },
      include: requisitionInclude,
    });
    return serializeRequisition(created);
  });
  res.status(result.status).json(result.body);
});

/** POST /inventory/purchase-requisitions/:requisitionId/cancel */
inventoryRouter.post(
  '/purchase-requisitions/:requisitionId/cancel',
  requirePermission('inventory:write'),
  async (req, res) => {
    const companyId = req.user!.companyId;
    const row = await prisma.purchaseRequisition.findFirst({
      where: { requisitionId: req.params.requisitionId as string, companyId },
      include: requisitionInclude,
    });
    if (!row) throw notFound('Purchase requisition');
    if (row.status !== 'OPEN') {
      throw new ApiError(409, 'REQUISITION_NOT_OPEN', 'Only open requisitions can be cancelled');
    }
    const updated = await prisma.purchaseRequisition.update({
      where: { requisitionId: row.requisitionId },
      data: { status: 'CANCELLED' },
      include: requisitionInclude,
    });
    res.status(200).json(serializeRequisition(updated));
  },
);

const stocktakeInclude = {
  warehouse: { select: { code: true, name: true } },
  creator: { select: { fullName: true } },
  applier: { select: { fullName: true } },
  lines: {
    include: { product: { select: { sku: true, name: true } } },
    orderBy: { product: { sku: 'asc' as const } },
  },
} as const;

function serializeStocktake(st: {
  stocktakeId: string;
  warehouseId: string;
  status: string;
  notes: string | null;
  createdBy: string;
  appliedBy: string | null;
  appliedAt: Date | null;
  createdAt: Date;
  warehouse: { code: string; name: string };
  creator: { fullName: string };
  applier: { fullName: string } | null;
  lines: Array<{
    lineId: string;
    productId: string;
    systemQuantity: number;
    countedQuantity: number;
    variance: number;
    product: { sku: string; name: string };
  }>;
}) {
  return {
    stocktakeId: st.stocktakeId,
    warehouseId: st.warehouseId,
    warehouseCode: st.warehouse.code,
    warehouseName: st.warehouse.name,
    status: st.status,
    notes: st.notes,
    createdBy: st.createdBy,
    createdByName: st.creator.fullName,
    appliedBy: st.appliedBy,
    appliedByName: st.applier?.fullName ?? null,
    appliedAt: st.appliedAt?.toISOString() ?? null,
    createdAt: st.createdAt.toISOString(),
    lines: st.lines.map((line) => ({
      lineId: line.lineId,
      productId: line.productId,
      sku: line.product.sku,
      productName: line.product.name,
      systemQuantity: line.systemQuantity,
      countedQuantity: line.countedQuantity,
      variance: line.variance,
    })),
  };
}

/** GET /inventory/stocktakes — list count sheets for the company. */
inventoryRouter.get('/stocktakes', requirePermission('inventory:read'), async (req, res) => {
  const companyId = req.user!.companyId;
  const warehouseId = typeof req.query.warehouseId === 'string' ? req.query.warehouseId : undefined;
  const stocktakes = await prisma.stocktake.findMany({
    where: { companyId, ...(warehouseId ? { warehouseId } : {}) },
    include: stocktakeInclude,
    orderBy: { createdAt: 'desc' },
  });
  res.status(200).json(stocktakes.map(serializeStocktake));
});

/** GET /inventory/stocktakes/:stocktakeId */
inventoryRouter.get('/stocktakes/:stocktakeId', requirePermission('inventory:read'), async (req, res) => {
  const stocktake = await prisma.stocktake.findFirst({
    where: { stocktakeId: req.params.stocktakeId as string, companyId: req.user!.companyId },
    include: stocktakeInclude,
  });
  if (!stocktake) throw notFound('Stocktake');
  res.status(200).json(serializeStocktake(stocktake));
});

/** POST /inventory/stocktakes — create a draft count sheet with captured system quantities. */
inventoryRouter.post('/stocktakes', requirePermission('inventory:write'), async (req, res) => {
  const input = createStocktakeSchema.parse(req.body);
  const companyId = req.user!.companyId;
  await assertWarehouseInCompany(companyId, input.warehouseId);

  const productIds = input.lines.map((l) => l.productId);
  if (new Set(productIds).size !== productIds.length) {
    throw new ApiError(422, 'DUPLICATE_PRODUCT', 'Each product can appear once per count sheet');
  }

  const products = await prisma.product.findMany({
    where: { companyId, productId: { in: productIds } },
    select: { productId: true },
  });
  if (products.length !== productIds.length) throw notFound('Product');

  const stockRows = await prisma.inventoryStock.findMany({
    where: { companyId, warehouseId: input.warehouseId, productId: { in: productIds } },
    select: { productId: true, quantityOnHand: true },
  });
  const onHandByProduct = new Map(stockRows.map((s) => [s.productId, s.quantityOnHand]));

  const created = await prisma.stocktake.create({
    data: {
      companyId,
      warehouseId: input.warehouseId,
      notes: input.notes ?? null,
      createdBy: req.user!.userId,
      lines: {
        create: input.lines.map((line) => {
          const systemQuantity = onHandByProduct.get(line.productId) ?? 0;
          return {
            productId: line.productId,
            systemQuantity,
            countedQuantity: line.countedQuantity,
            variance: line.countedQuantity - systemQuantity,
          };
        }),
      },
    },
    include: stocktakeInclude,
  });

  res.status(201).json(serializeStocktake(created));
});

/** POST /inventory/stocktakes/:stocktakeId/apply — approve and post adjustment movements/GL for variances. */
inventoryRouter.post(
  '/stocktakes/:stocktakeId/apply',
  requirePermission('inventory:write'),
  async (req, res) => {
    const companyId = req.user!.companyId;
    const userId = req.user!.userId;
    const stocktakeId = req.params.stocktakeId as string;

    const applied = await prisma.$transaction(async (tx) => {
      await assertPeriodOpen(tx, companyId, new Date().toISOString().slice(0, 10));
      const stocktake = await tx.stocktake.findFirst({
        where: { stocktakeId, companyId },
        include: { lines: true, warehouse: { select: { code: true, name: true } } },
      });
      if (!stocktake) throw notFound('Stocktake');
      if (stocktake.status !== 'DRAFT') {
        throw new ApiError(409, 'STOCKTAKE_NOT_DRAFT', 'Only draft stocktakes can be applied');
      }

      // Apply recorded variances as adjustment movements (auditable, no direct ledger edits).
      for (const line of stocktake.lines) {
        if (line.variance === 0) continue;
        const product = await tx.product.findUniqueOrThrow({
          where: { productId: line.productId },
          select: { averageCost: true },
        });
        const unitCost = Number(product.averageCost);
        await applyStockDeltas(tx, {
          companyId,
          productId: line.productId,
          deltas: [{ warehouseId: stocktake.warehouseId, quantityDelta: line.variance }],
        });
        const created = await recordMovement(tx, {
          companyId,
          productId: line.productId,
          warehouseId: stocktake.warehouseId,
          movementType: 'ADJUSTMENT',
          quantity: line.variance,
          unitCost,
          referenceId: stocktake.stocktakeId,
          userId,
        });
        const amount = money(Math.abs(line.variance)).times(unitCost);
        if (!amount.isZero()) {
          const accounts = await systemAccountIds(tx, companyId);
          const writeOff = line.variance < 0;
          await postInventoryJournal(tx, {
            companyId,
            userId,
            entryDate: new Date(),
            referenceType: 'ADJUSTMENT',
            referenceId: created.transactionId,
            debitAccountId: writeOff ? accounts.operatingExpenses : accounts.inventory,
            creditAccountId: writeOff ? accounts.inventory : accounts.operatingExpenses,
            amount,
          });
        }
      }

      await tx.stocktake.update({
        where: { stocktakeId },
        data: { status: 'APPLIED', appliedBy: userId, appliedAt: new Date() },
      });

      return tx.stocktake.findUniqueOrThrow({
        where: { stocktakeId },
        include: stocktakeInclude,
      });
    });

    res.status(200).json(serializeStocktake(applied));
  },
);
