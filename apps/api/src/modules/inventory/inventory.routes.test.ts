import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../app';
import { prisma } from '../../db/db';
import { redis, closeRedis } from '../../lib/redis';

const app = createApp();

let admin = '';
let store = '';
let productId = '';
let warehouseId = '';

beforeAll(async () => {
  const keys = await redis.keys('ratelimit:*');
  if (keys.length > 0) await redis.del(...keys);

  const a = await request(app)
    .post('/api/v1/auth/login')
    .send({ email: 'admin@acme.test', password: 'Passw0rd!' });
  admin = a.body.accessToken;
  const b = await request(app)
    .post('/api/v1/auth/login')
    .send({ email: 'store@acme.test', password: 'Passw0rd!' });
  store = b.body.accessToken;

  const products = await request(app).get('/api/v1/products').set('authorization', `Bearer ${admin}`);
  productId = products.body.find((p: { sku: string }) => p.sku.startsWith('TEST'))?.productId ??
    (await request(app).post('/api/v1/products').set('authorization', `Bearer ${admin}`).send({ sku: 'TEST-STOCK-1', name: 'Stock Test Product' })).body.productId;

  const warehouses = await request(app).get('/api/v1/warehouses').set('authorization', `Bearer ${admin}`);
  warehouseId = warehouses.body[0].warehouseId;
});

afterAll(async () => {
  await prisma.$disconnect();
  closeRedis();
});

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

/** Current on-hand for (product, warehouse); 0 when no stock row exists yet. */
async function onHandFor(product: string, warehouse: string): Promise<number> {
  const stock = await request(app)
    .get('/api/v1/inventory/stock')
    .query({ productId: product })
    .set(auth(store));
  return Number(
    stock.body.find((s: { warehouseId: string }) => s.warehouseId === warehouse)?.quantityOnHand ?? 0,
  );
}

async function onHand(warehouseId: string): Promise<number> {
  return onHandFor(productId, warehouseId);
}

describe('inventory movements', () => {
  it('receipt increases stock and records the movement', async () => {
    const before = await onHand(warehouseId);
    const res = await request(app)
      .post('/api/v1/inventory/receipts')
      .set(auth(store))
      .send({ productId, warehouseId, quantity: 100, unitCost: 2.5 });
    expect(res.status).toBe(201);
    expect(res.body.movementType).toBe('GOODS_RECEIPT');
    expect(res.body.quantity).toBe(100);
    expect(await onHand(warehouseId)).toBe(before + 100);
  });

  it('issue beyond on-hand stock fails with INSUFFICIENT_STOCK', async () => {
    const res = await request(app)
      .post('/api/v1/inventory/issues')
      .set(auth(store))
      .send({ productId, warehouseId, quantity: 999 });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('INSUFFICIENT_STOCK');
  });

  it('issue decreases stock', async () => {
    const before = await onHand(warehouseId);
    const res = await request(app)
      .post('/api/v1/inventory/issues')
      .set(auth(store))
      .send({ productId, warehouseId, quantity: 30 });
    expect(res.status).toBe(201);
    expect(res.body.movementType).toBe('SALES_ISSUE');
    expect(res.body.quantity).toBe(-30);
    expect(await onHand(warehouseId)).toBe(before - 30);
  });

  it('transfer moves stock between warehouses as an OUT/IN pair', async () => {
    const warehouses = await request(app).get('/api/v1/warehouses').set('authorization', `Bearer ${admin}`);
    const dest = warehouses.body[1]?.warehouseId;
    expect(dest).toBeTruthy();

    const beforeSrc = await onHand(warehouseId);
    const beforeDest = await onHand(dest);
    const res = await request(app)
      .post('/api/v1/inventory/transfers')
      .set(auth(store))
      .send({ productId, fromWarehouseId: warehouseId, toWarehouseId: dest, quantity: 20 });
    expect(res.status).toBe(201);
    expect(res.body.map((m: { movementType: string }) => m.movementType)).toEqual(['TRANSFER_OUT', 'TRANSFER_IN']);
    expect(res.body.map((m: { quantity: number }) => m.quantity)).toEqual([-20, 20]);
    expect(await onHand(warehouseId)).toBe(beforeSrc - 20);
    expect(await onHand(dest)).toBe(beforeDest + 20);
  });

  it('adjustment applies a signed delta', async () => {
    const before = await onHand(warehouseId);
    const res = await request(app)
      .post('/api/v1/inventory/adjustments')
      .set(auth(store))
      .send({ productId, warehouseId, quantityDelta: -5, reason: 'Damage write-off' });
    expect(res.status).toBe(201);
    expect(res.body.movementType).toBe('ADJUSTMENT');
    expect(res.body.quantity).toBe(-5);
    expect(await onHand(warehouseId)).toBe(before - 5);
  });

  it('movements list is append-only audit order and enriched', async () => {
    const res = await request(app)
      .get('/api/v1/inventory/movements')
      .query({ productId })
      .set(auth(store));
    expect(res.status).toBe(200);
    expect(res.body[0].createdByName).toBeTruthy();
    expect(res.body[0].sku).toBeTruthy();
    expect(res.body.length).toBeGreaterThanOrEqual(5);
  });

  it('accountant cannot move stock (no inventory:write)', async () => {
    const acct = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'accountant@acme.test', password: 'Passw0rd!' });
    const res = await request(app)
      .post('/api/v1/inventory/receipts')
      .set(auth(acct.body.accessToken))
      .send({ productId, warehouseId, quantity: 1, unitCost: 1 });
    expect(res.status).toBe(403);
  });
});

describe('weighted-average inventory valuation', () => {
  it('blends receipts into the average and prices every outflow server-side', async () => {
    const sku = `TEST-AVG-${Date.now()}`;
    const created = await request(app)
      .post('/api/v1/products')
      .set(auth(admin))
      .send({ sku, name: 'Average cost test product' });
    expect(created.status).toBe(201);
    const avgProductId = created.body.productId as string;
    expect(created.body.averageCost).toBe(0);

    const secondWarehouse = (
      await request(app).get('/api/v1/warehouses').set(auth(admin))
    ).body[1].warehouseId as string;

    await request(app)
      .post('/api/v1/inventory/receipts')
      .set(auth(store))
      .send({ productId: avgProductId, warehouseId, quantity: 10, unitCost: 10 })
      .expect(201);
    await request(app)
      .post('/api/v1/inventory/receipts')
      .set(auth(store))
      .send({ productId: avgProductId, warehouseId, quantity: 10, unitCost: 20 })
      .expect(201);

    const product = await request(app).get(`/api/v1/products/${avgProductId}`).set(auth(admin));
    expect(product.body.averageCost).toBe(15);

    // A client-supplied unitCost is not part of the contract and cannot win.
    const issue = await request(app)
      .post('/api/v1/inventory/issues')
      .set(auth(store))
      .send({ productId: avgProductId, warehouseId, quantity: 4, unitCost: 999 });
    expect(issue.status).toBe(201);
    expect(issue.body.unitCost).toBe(15);

    const adjustment = await request(app)
      .post('/api/v1/inventory/adjustments')
      .set(auth(store))
      .send({ productId: avgProductId, warehouseId, quantityDelta: -2, reason: 'Damage' });
    expect(adjustment.status).toBe(201);
    expect(adjustment.body.unitCost).toBe(15);

    const transfer = await request(app)
      .post('/api/v1/inventory/transfers')
      .set(auth(store))
      .send({
        productId: avgProductId,
        fromWarehouseId: warehouseId,
        toWarehouseId: secondWarehouse,
        quantity: 3,
      });
    expect(transfer.status).toBe(201);
    expect(transfer.body.map((m: { unitCost: number }) => m.unitCost)).toEqual([15, 15]);

    const report = await request(app)
      .get('/api/v1/reports/inventory-valuation')
      .set(auth(admin));
    expect(report.status).toBe(200);
    const rows = report.body.rows.filter(
      (r: { productId: string }) => r.productId === avgProductId,
    );
    expect(rows.length).toBe(2); // main + secondary after transfer
    expect(rows.every((r: { averageCost: number }) => r.averageCost === 15)).toBe(true);
    expect(rows.reduce((sum: number, r: { quantityOnHand: number }) => sum + r.quantityOnHand, 0)).toBe(14);
    expect(rows.reduce((sum: number, r: { value: number }) => sum + r.value, 0)).toBeCloseTo(210, 4);
    const summed = report.body.rows.reduce(
      (sum: number, r: { value: number }) => sum + r.value,
      0,
    );
    expect(report.body.totalValue).toBeCloseTo(summed, 4);
    expect(report.body.inventoryAccountBalance).toBeCloseTo(report.body.totalValue, 4);
    expect(report.body.difference).toBeCloseTo(0, 4);
  });

  it('records COGS at valuation cost on the issue journal', async () => {
    const before = await request(app)
      .get('/api/v1/reports/trial-balance')
      .query({ from: '2000-01-01', to: '2100-01-01' })
      .set(auth(admin));
    const cogsBefore = before.body.find((r: { accountCode: string }) => r.accountCode === '5000');
    const inventoryBefore = before.body.find((r: { accountCode: string }) => r.accountCode === '1200');

    const sku = `TEST-COGS-${Date.now()}`;
    const created = await request(app)
      .post('/api/v1/products')
      .set(auth(admin))
      .send({ sku, name: 'COGS test product' });
    const cogsProductId = created.body.productId as string;

    await request(app)
      .post('/api/v1/inventory/receipts')
      .set(auth(store))
      .send({ productId: cogsProductId, warehouseId, quantity: 20, unitCost: 7.25 });
    await request(app)
      .post('/api/v1/inventory/issues')
      .set(auth(store))
      .send({ productId: cogsProductId, warehouseId, quantity: 8 })
      .expect(201);

    const after = await request(app)
      .get('/api/v1/reports/trial-balance')
      .query({ from: '2000-01-01', to: '2100-01-01' })
      .set(auth(admin));
    const cogsAfter = after.body.find((r: { accountCode: string }) => r.accountCode === '5000');
    const inventoryAfter = after.body.find((r: { accountCode: string }) => r.accountCode === '1200');

    expect(cogsAfter.debit - (cogsBefore?.debit ?? 0)).toBeCloseTo(8 * 7.25, 4);
    expect(inventoryAfter.net - (inventoryBefore?.net ?? 0)).toBeCloseTo(20 * 7.25 - 8 * 7.25, 4);
  });
});

describe('stock concurrency', () => {
  let secondWarehouseId = '';

  beforeAll(async () => {
    const warehouses = await request(app).get('/api/v1/warehouses').set(auth(admin));
    secondWarehouseId = warehouses.body[1].warehouseId;
  });

  async function createProduct(label: string): Promise<string> {
    const sku = `TEST-RACE-${label}-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
    const res = await request(app)
      .post('/api/v1/products')
      .set(auth(admin))
      .send({ sku, name: `Race ${label}` });
    expect(res.status).toBe(201);
    return res.body.productId as string;
  }

  function receipt(product: string, warehouse: string, quantity: number, unitCost: number) {
    return request(app)
      .post('/api/v1/inventory/receipts')
      .set(auth(store))
      .send({ productId: product, warehouseId: warehouse, quantity, unitCost });
  }

  it('serializes parallel first receipts without losing stock or cost', async () => {
    const product = await createProduct('RECEIPT');
    const costs = [1, 2, 3, 4, 5, 6, 7, 8];

    const responses = await Promise.all(costs.map((cost) => receipt(product, warehouseId, 5, cost)));

    expect(responses.map((r) => r.status)).toEqual(costs.map(() => 201));
    expect(await onHandFor(product, warehouseId)).toBe(40);
    // 8 receipts × 5 units at costs 1..8 blend to a weighted average of 4.5.
    const saved = await request(app).get(`/api/v1/products/${product}`).set(auth(admin));
    expect(saved.body.averageCost).toBe(4.5);
  });

  it('serializes parallel issues without losing stock', async () => {
    const product = await createProduct('ISSUE');
    expect((await receipt(product, warehouseId, 40, 3)).status).toBe(201);

    const responses = await Promise.all(
      Array.from({ length: 8 }, () =>
        request(app)
          .post('/api/v1/inventory/issues')
          .set(auth(store))
          .send({ productId: product, warehouseId, quantity: 5 }),
      ),
    );

    expect(responses.map((r) => r.status)).toEqual(Array(8).fill(201));
    expect(await onHandFor(product, warehouseId)).toBe(0);
  });

  it('does not deadlock when transfers cross in opposite directions', async () => {
    const product = await createProduct('TRANSFER');
    expect((await receipt(product, warehouseId, 50, 2)).status).toBe(201);
    expect((await receipt(product, secondWarehouseId, 50, 2)).status).toBe(201);

    for (let round = 0; round < 5; round += 1) {
      const responses = await Promise.all([
        request(app)
          .post('/api/v1/inventory/transfers')
          .set(auth(store))
          .send({
            productId: product,
            fromWarehouseId: warehouseId,
            toWarehouseId: secondWarehouseId,
            quantity: 1,
          }),
        request(app)
          .post('/api/v1/inventory/transfers')
          .set(auth(store))
          .send({
            productId: product,
            fromWarehouseId: secondWarehouseId,
            toWarehouseId: warehouseId,
            quantity: 1,
          }),
      ]);
      expect(responses.map((r) => r.status)).toEqual([201, 201]);
    }

    // Each round moves one unit each way, so both buckets end unchanged.
    expect(await onHandFor(product, warehouseId)).toBe(50);
    expect(await onHandFor(product, secondWarehouseId)).toBe(50);
  });
});

// ------------------------------------------------------- issue #3: P1.6–P1.8

interface StockRow {
  quantityOnHand: number;
  quantityReserved: number;
  quantityQuarantined: number;
  quantityAvailable: number;
}

async function stockRowFor(product: string, warehouse: string): Promise<StockRow> {
  const stock = await request(app)
    .get('/api/v1/inventory/stock')
    .query({ productId: product })
    .set(auth(store));
  return stock.body.find((s: { warehouseId: string }) => s.warehouseId === warehouse);
}

async function createOpsProduct(label: string): Promise<string> {
  const sku = `TEST-OPS-${label}-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const res = await request(app)
    .post('/api/v1/products')
    .set(auth(admin))
    .send({ sku, name: `Ops ${label}` });
  expect(res.status).toBe(201);
  return res.body.productId as string;
}

function receiptFor(product: string, quantity: number, unitCost: number, extra: object = {}) {
  return request(app)
    .post('/api/v1/inventory/receipts')
    .set(auth(store))
    .send({ productId: product, warehouseId, quantity, unitCost, ...extra });
}

describe('reservations / available-to-promise (P1.6)', () => {
  it('reserves available stock, fulfils through the reservation, and releases the rest', async () => {
    const product = await createOpsProduct('RESERVE');
    expect((await receiptFor(product, 20, 10)).status).toBe(201);

    const reserved = await request(app)
      .post('/api/v1/inventory/reservations')
      .set(auth(store))
      .send({ productId: product, warehouseId, quantity: 6 });
    expect(reserved.status).toBe(201);
    expect(reserved.body.status).toBe('ACTIVE');
    expect(reserved.body.remainingQuantity).toBe(6);
    expect(await stockRowFor(product, warehouseId)).toMatchObject({
      quantityOnHand: 20,
      quantityReserved: 6,
      quantityAvailable: 14,
    });

    // Reserved units are not freely issuable, and cannot be over-reserved.
    const plain = await request(app)
      .post('/api/v1/inventory/issues')
      .set(auth(store))
      .send({ productId: product, warehouseId, quantity: 15 });
    expect(plain.status).toBe(422);
    expect(plain.body.error.code).toBe('INSUFFICIENT_STOCK');
    const over = await request(app)
      .post('/api/v1/inventory/reservations')
      .set(auth(store))
      .send({ productId: product, warehouseId, quantity: 15 });
    expect(over.status).toBe(422);
    expect(over.body.error.code).toBe('INSUFFICIENT_STOCK');

    // Fulfilling issues from the reserved pool; exceeding the remainder is rejected.
    const fulfil = await request(app)
      .post('/api/v1/inventory/issues')
      .set(auth(store))
      .send({ productId: product, warehouseId, quantity: 4, reservationId: reserved.body.reservationId });
    expect(fulfil.status).toBe(201);
    expect(await stockRowFor(product, warehouseId)).toMatchObject({
      quantityOnHand: 16,
      quantityReserved: 2,
      quantityAvailable: 14,
    });
    const tooMuch = await request(app)
      .post('/api/v1/inventory/issues')
      .set(auth(store))
      .send({ productId: product, warehouseId, quantity: 3, reservationId: reserved.body.reservationId });
    expect(tooMuch.status).toBe(422);
    expect(tooMuch.body.error.code).toBe('RESERVATION_EXCEEDED');

    // Releasing returns the unfulfilled remainder to the available pool.
    const released = await request(app)
      .post(`/api/v1/inventory/reservations/${reserved.body.reservationId}/release`)
      .set(auth(store))
      .send({});
    expect(released.status).toBe(200);
    expect(released.body.status).toBe('RELEASED');
    expect((await stockRowFor(product, warehouseId)).quantityAvailable).toBe(16);

    const afterRelease = await request(app)
      .post('/api/v1/inventory/issues')
      .set(auth(store))
      .send({ productId: product, warehouseId, quantity: 1, reservationId: reserved.body.reservationId });
    expect(afterRelease.status).toBe(409);
    expect(afterRelease.body.error.code).toBe('RESERVATION_NOT_ACTIVE');
  });
});

describe('returns and quarantine (P1.7)', () => {
  it('posts customer returns against the original issue with COGS reversal', async () => {
    const product = await createOpsProduct('CUSTRET');
    const receipt = await receiptFor(product, 20, 10);
    const issue = await request(app)
      .post('/api/v1/inventory/issues')
      .set(auth(store))
      .send({ productId: product, warehouseId, quantity: 8 });
    expect(issue.status).toBe(201);
    expect(await onHandFor(product, warehouseId)).toBe(12);

    const tb = async () =>
      (await request(app).get('/api/v1/reports/trial-balance').query({ from: '2000-01-01', to: '2100-01-01' }).set(auth(admin))).body;
    const before = await tb();
    const cogs = (rows: { accountCode: string; net: number }[]) =>
      rows.find((r) => r.accountCode === '5000')?.net ?? 0;
    const inv = (rows: { accountCode: string; net: number }[]) =>
      rows.find((r) => r.accountCode === '1200')?.net ?? 0;

    const ret = await request(app)
      .post('/api/v1/inventory/returns')
      .set(auth(store))
      .send({ kind: 'CUSTOMER', originalTransactionId: issue.body.transactionId, quantity: 3 });
    expect(ret.status).toBe(201);
    expect(ret.body.kind).toBe('CUSTOMER');
    expect(ret.body.disposition).toBe('GOOD');
    expect(ret.body.unitCost).toBe(10);
    expect(ret.body.originalTransactionId).toBe(issue.body.transactionId);
    expect(ret.body.transactionId).toBeTruthy();
    expect(ret.body.journalEntryId).toBeTruthy();
    expect(await onHandFor(product, warehouseId)).toBe(15);

    const after = await tb();
    expect(inv(after) - inv(before)).toBeCloseTo(30, 4);
    expect(cogs(after) - cogs(before)).toBeCloseTo(-30, 4);

    // The remaining returnable quantity on the original issue is now 5.
    const tooMuch = await request(app)
      .post('/api/v1/inventory/returns')
      .set(auth(store))
      .send({ kind: 'CUSTOMER', originalTransactionId: issue.body.transactionId, quantity: 6 });
    expect(tooMuch.status).toBe(422);
    expect(tooMuch.body.error.code).toBe('RETURN_QUANTITY_EXCEEDED');

    // A customer return must reference a sales issue, not a receipt.
    const wrongOrigin = await request(app)
      .post('/api/v1/inventory/returns')
      .set(auth(store))
      .send({ kind: 'CUSTOMER', originalTransactionId: receipt.body.transactionId, quantity: 1 });
    expect(wrongOrigin.status).toBe(422);
    expect(wrongOrigin.body.error.code).toBe('RETURN_ORIGIN_MISMATCH');

    // Supplier return against the receipt debits AP and reduces stock.
    const supplier = await request(app)
      .post('/api/v1/inventory/returns')
      .set(auth(store))
      .send({ kind: 'SUPPLIER', originalTransactionId: receipt.body.transactionId, quantity: 4 });
    expect(supplier.status).toBe(201);
    expect(supplier.body.kind).toBe('SUPPLIER');
    expect(supplier.body.journalEntryId).toBeTruthy();
    expect(await onHandFor(product, warehouseId)).toBe(11);
  });

  it('moves returned/damaged stock through quarantine and writes it off with GL', async () => {
    const product = await createOpsProduct('QUARANTINE');
    await receiptFor(product, 10, 10);
    const issue = await request(app)
      .post('/api/v1/inventory/issues')
      .set(auth(store))
      .send({ productId: product, warehouseId, quantity: 4 });
    expect(issue.status).toBe(201);

    const quarantinedReturn = await request(app)
      .post('/api/v1/inventory/returns')
      .set(auth(store))
      .send({
        kind: 'CUSTOMER',
        originalTransactionId: issue.body.transactionId,
        quantity: 2,
        disposition: 'QUARANTINE',
      });
    expect(quarantinedReturn.status).toBe(201);
    expect(await stockRowFor(product, warehouseId)).toMatchObject({
      quantityOnHand: 8,
      quantityQuarantined: 2,
      quantityAvailable: 6,
    });

    const release = await request(app)
      .post('/api/v1/inventory/quarantine/release')
      .set(auth(store))
      .send({ productId: product, warehouseId, quantity: 2 });
    expect(release.status).toBe(201);
    expect(release.body.movementType).toBe('QUARANTINE_RELEASE');
    expect(release.body.quantity).toBe(0);
    expect((await stockRowFor(product, warehouseId)).quantityAvailable).toBe(8);

    await request(app)
      .post('/api/v1/inventory/quarantine')
      .set(auth(store))
      .send({ productId: product, warehouseId, quantity: 3 })
      .expect(201);

    const tb = async () =>
      (await request(app).get('/api/v1/reports/trial-balance').query({ from: '2000-01-01', to: '2100-01-01' }).set(auth(admin))).body;
    const opexBefore = tb();
    const writeOff = await request(app)
      .post('/api/v1/inventory/quarantine/write-off')
      .set(auth(store))
      .send({ productId: product, warehouseId, quantity: 3 });
    expect(writeOff.status).toBe(201);
    expect(writeOff.body.movementType).toBe('DAMAGE_WRITE_OFF');
    expect(writeOff.body.quantity).toBe(-3);
    expect(await stockRowFor(product, warehouseId)).toMatchObject({
      quantityOnHand: 5,
      quantityQuarantined: 0,
    });
    const opex = (rows: { accountCode: string; net: number }[]) =>
      rows.find((r) => r.accountCode === '5100')?.net ?? 0;
    expect(opex(await tb()) - opex(await opexBefore)).toBeCloseTo(30, 4);

    // Nothing left quarantined: releasing more is rejected.
    const badRelease = await request(app)
      .post('/api/v1/inventory/quarantine/release')
      .set(auth(store))
      .send({ productId: product, warehouseId, quantity: 1 });
    expect(badRelease.status).toBe(422);
    expect(badRelease.body.error.code).toBe('INSUFFICIENT_QUARANTINED_STOCK');
  });
});

describe('reorder rules and purchase requisitions (P1.8)', () => {
  it('suggests a top-up quantity, raises a requisition, and fulfils it on receipt', async () => {
    const product = await createOpsProduct('REORDER');
    await receiptFor(product, 10, 5);
    await request(app)
      .post('/api/v1/inventory/issues')
      .set(auth(store))
      .send({ productId: product, warehouseId, quantity: 4 })
      .expect(201);
    expect((await stockRowFor(product, warehouseId)).quantityAvailable).toBe(6);

    const badRule = await request(app)
      .put('/api/v1/inventory/reorder-rules')
      .set(auth(store))
      .send({ productId: product, warehouseId, reorderPoint: 8, targetQuantity: 4 });
    expect(badRule.status).toBe(400);

    const rule = await request(app)
      .put('/api/v1/inventory/reorder-rules')
      .set(auth(store))
      .send({ productId: product, warehouseId, reorderPoint: 8, targetQuantity: 20, leadTimeDays: 7 });
    expect(rule.status).toBe(200);
    expect(rule.body.reorderPoint).toBe(8);

    const suggestions = await request(app)
      .get('/api/v1/inventory/reorder-suggestions')
      .query({ warehouseId })
      .set(auth(store));
    expect(suggestions.status).toBe(200);
    const suggestion = suggestions.body.find((s: { productId: string }) => s.productId === product);
    expect(suggestion).toMatchObject({
      quantityAvailable: 6,
      reorderPoint: 8,
      suggestedQuantity: 14,
      estimatedCost: 70,
    });

    const requisition = await request(app)
      .post('/api/v1/inventory/purchase-requisitions')
      .set(auth(store))
      .send({
        productId: product,
        warehouseId,
        quantity: suggestion.suggestedQuantity,
        source: 'REORDER_SUGGESTION',
      });
    expect(requisition.status).toBe(201);
    expect(requisition.body.status).toBe('OPEN');

    expect((await receiptFor(product, 14, 5, { referenceId: requisition.body.requisitionId })).status).toBe(201);
    const list = await request(app)
      .get('/api/v1/inventory/purchase-requisitions')
      .set(auth(store));
    const saved = list.body.find((r: { requisitionId: string }) => r.requisitionId === requisition.body.requisitionId);
    expect(saved).toMatchObject({ status: 'FULFILLED', quantityReceived: 14 });
    expect(await onHandFor(product, warehouseId)).toBe(20);

    const cancellable = await request(app)
      .post('/api/v1/inventory/purchase-requisitions')
      .set(auth(store))
      .send({ productId: product, warehouseId, quantity: 5 });
    const cancelled = await request(app)
      .post(`/api/v1/inventory/purchase-requisitions/${cancellable.body.requisitionId}/cancel`)
      .set(auth(store))
      .send({});
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.status).toBe('CANCELLED');
    const recancel = await request(app)
      .post(`/api/v1/inventory/purchase-requisitions/${cancellable.body.requisitionId}/cancel`)
      .set(auth(store))
      .send({});
    expect(recancel.status).toBe(409);
    expect(recancel.body.error.code).toBe('REQUISITION_NOT_OPEN');
  });
});
