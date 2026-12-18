import { beforeEach, describe, expect, it } from 'vitest';
import { REVERSAL_REFERENCE_TYPE, seed } from '@erp/shared';
import { MockStore } from './store';

const byCode = (code: string) => seed.accounts.find((a) => a.accountCode === code)!;
const cash = byCode('1000');
const inventory = byCode('1200');
const accountsPayable = byCode('2000');
const cogs = byCode('5000');
const operatingExpenses = byCode('5100');
const mainWarehouse = seed.warehouses[0].warehouseId;
const secondaryWarehouse = seed.warehouses[1].warehouseId;
const [mouse, , monitor] = seed.products;

/** Every mutation requires a signed-in actor, so tests log in as the admin. */
async function newStore(): Promise<MockStore> {
  const store = new MockStore({ latency: 0 });
  await store.login({ email: 'admin@acme.test', password: 'Passw0rd!' });
  return store;
}

beforeEach(() => {
  localStorage.clear();
});

describe('MockStore journal invariants', () => {
  it('refuses to post an unbalanced entry', async () => {
    const store = await newStore();
    const entry = await store.createJournal({
      entryDate: '2026-02-01',
      lines: [
        { accountId: cogs.accountId, entryType: 'DEBIT', amount: 100 },
        { accountId: cash.accountId, entryType: 'CREDIT', amount: 90 },
      ],
    });

    await expect(store.postJournal(entry.entryId)).rejects.toMatchObject({
      code: 'UNBALANCED_ENTRY',
    });
  });

  it('posts a balanced entry and keeps the trial balance at zero', async () => {
    const store = await newStore();
    const entry = await store.createJournal({
      entryDate: '2026-02-01',
      lines: [
        { accountId: cogs.accountId, entryType: 'DEBIT', amount: 100 },
        { accountId: cash.accountId, entryType: 'CREDIT', amount: 100 },
      ],
    });
    const posted = await store.postJournal(entry.entryId);
    expect(posted.status).toBe('POSTED');

    const rows = await store.trialBalance({ from: '2000-01-01', to: '2100-01-01' });
    const net = rows.reduce((sum, row) => sum + row.net, 0);
    expect(Math.round(net * 10000) / 10000).toBe(0);
  });

  it('will not edit a posted entry', async () => {
    const store = await newStore();
    const [postedEntry] = await store.listJournals({ status: 'POSTED' });
    await expect(
      store.updateJournal(postedEntry.entryId, { entryDate: '2026-03-01' }),
    ).rejects.toMatchObject({ code: 'ENTRY_NOT_EDITABLE' });
  });

  it('refuses lines on an inactive account when creating or posting', async () => {
    const store = await newStore();
    const lines = () => [
      { accountId: cogs.accountId, entryType: 'DEBIT' as const, amount: 10 },
      { accountId: cash.accountId, entryType: 'CREDIT' as const, amount: 10 },
    ];

    const draft = await store.createJournal({ entryDate: '2026-02-01', lines: lines() });
    await store.updateAccount(cogs.accountId, { isActive: false });

    await expect(store.postJournal(draft.entryId)).rejects.toMatchObject({
      code: 'ACCOUNT_INACTIVE',
    });
    await expect(
      store.createJournal({ entryDate: '2026-02-01', lines: lines() }),
    ).rejects.toMatchObject({ code: 'ACCOUNT_INACTIVE' });
  });

  it('voids a draft in place', async () => {
    const store = await newStore();
    const draft = await store.createJournal({
      entryDate: '2026-02-01',
      lines: [
        { accountId: cogs.accountId, entryType: 'DEBIT', amount: 10 },
        { accountId: cash.accountId, entryType: 'CREDIT', amount: 10 },
      ],
    });

    const voided = await store.voidJournal(draft.entryId);
    expect(voided.status).toBe('VOIDED');
    expect(voided.reversedByEntryId).toBeNull();
  });

  it('reverses a posted entry instead of erasing it', async () => {
    const store = await newStore();
    const entry = await store.createJournal({
      entryDate: '2026-02-01',
      lines: [
        { accountId: cogs.accountId, entryType: 'DEBIT', amount: 100 },
        { accountId: cash.accountId, entryType: 'CREDIT', amount: 100 },
      ],
    });
    await store.postJournal(entry.entryId);
    // Reversals are dated today, so the original period must not move.
    const range = { from: '2026-02-01', to: '2026-02-01' };
    const before = await store.trialBalance(range);

    const voided = await store.voidJournal(entry.entryId);
    expect(voided.status).toBe('POSTED');
    expect(voided.reversedByEntryId).toBeTruthy();

    const reversal = await store.getJournal(voided.reversedByEntryId as string);
    expect(reversal.status).toBe('POSTED');
    expect(reversal.referenceType).toBe(REVERSAL_REFERENCE_TYPE);
    expect(reversal.referenceId).toBe(entry.entryId);
    expect(reversal.lines.map((line) => line.entryType)).toEqual(['CREDIT', 'DEBIT']);

    // The pair nets to zero, so balances are unchanged and history survives.
    expect(await store.trialBalance(range)).toEqual(before);

    await expect(store.voidJournal(entry.entryId)).rejects.toMatchObject({
      code: 'ENTRY_ALREADY_VOID',
    });
  });
});

describe('MockStore account guards', () => {
  it('rejects a parent that would create a cycle', async () => {
    const store = await newStore();
    const parent = await store.createAccount({
      accountCode: 'T-9001',
      accountName: 'Cycle parent',
      accountType: 'ASSET',
    });
    const child = await store.createAccount({
      accountCode: 'T-9002',
      accountName: 'Cycle child',
      accountType: 'ASSET',
      parentAccountId: parent.accountId,
    });

    await expect(
      store.updateAccount(parent.accountId, { parentAccountId: child.accountId }),
    ).rejects.toMatchObject({ code: 'INVALID_PARENT', status: 422 });
    await expect(
      store.updateAccount(parent.accountId, { parentAccountId: parent.accountId }),
    ).rejects.toMatchObject({ code: 'INVALID_PARENT' });

    const cleared = await store.updateAccount(parent.accountId, { parentAccountId: null });
    expect(cleared.parentAccountId).toBeNull();
  });

  it('rejects retyping an account that has journal lines', async () => {
    const store = await newStore();
    const account = await store.createAccount({
      accountCode: 'T-9003',
      accountName: 'Used account',
      accountType: 'ASSET',
    });
    await store.createJournal({
      entryDate: '2026-02-01',
      lines: [
        { accountId: account.accountId, entryType: 'DEBIT', amount: 10 },
        { accountId: account.accountId, entryType: 'CREDIT', amount: 10 },
      ],
    });

    await expect(
      store.updateAccount(account.accountId, { accountType: 'EXPENSE' }),
    ).rejects.toMatchObject({ code: 'ACCOUNT_TYPE_IN_USE', status: 409 });

    const retired = await store.updateAccount(account.accountId, { isActive: false });
    expect(retired.isActive).toBe(false);
  });
});

describe('MockStore inventory invariants', () => {
  it('blocks an issue larger than the stock on hand', async () => {
    const store = await newStore();
    await expect(
      store.issue({ productId: monitor.productId, warehouseId: mainWarehouse, quantity: 5 }),
    ).rejects.toMatchObject({ code: 'INSUFFICIENT_STOCK' });
  });

  it('receives stock and records a balanced journal entry', async () => {
    const store = await newStore();
    const before = (await store.listStock({ productId: mouse.productId, warehouseId: mainWarehouse }))[0];

    const movement = await store.receipt({
      productId: mouse.productId,
      warehouseId: mainWarehouse,
      quantity: 10,
      unitCost: 5,
    });
    expect(movement.movementType).toBe('GOODS_RECEIPT');
    expect(movement.quantity).toBe(10);

    const after = (await store.listStock({ productId: mouse.productId, warehouseId: mainWarehouse }))[0];
    expect(after.quantityOnHand).toBe(before.quantityOnHand + 10);

    const entry = await store.getJournal(
      (await store.listJournals({ referenceType: 'INVENTORY_RECEIPT' }))[0].entryId,
    );
    expect(entry.status).toBe('POSTED');
    expect(entry.totalDebit).toBe(entry.totalCredit);
  });

  it('transfers stock between warehouses', async () => {
    const store = await newStore();
    const [out, into] = await store.transfer({
      productId: mouse.productId,
      fromWarehouseId: mainWarehouse,
      toWarehouseId: secondaryWarehouse,
      quantity: 15,
    });
    expect(out.movementType).toBe('TRANSFER_OUT');
    expect(out.quantity).toBe(-15);
    expect(into.movementType).toBe('TRANSFER_IN');
    expect(into.quantity).toBe(15);
  });

  it('exposes the integration accounts used by inventory postings', () => {
    expect(inventory.accountCode).toBe('1200');
    expect(accountsPayable.accountCode).toBe('2000');
    expect(cogs.accountCode).toBe('5000');
  });

  it('blends receipts into the average and prices every outflow server-side', async () => {
    const store = await newStore();
    const product = await store.createProduct({ sku: 'AVG-TEST-1', name: 'Average test product' });
    expect(product.averageCost).toBe(0);

    await store.receipt({
      productId: product.productId,
      warehouseId: mainWarehouse,
      quantity: 10,
      unitCost: 10,
    });
    await store.receipt({
      productId: product.productId,
      warehouseId: mainWarehouse,
      quantity: 10,
      unitCost: 20,
    });
    expect((await store.getProduct(product.productId)).averageCost).toBe(15);

    const issue = await store.issue({
      productId: product.productId,
      warehouseId: mainWarehouse,
      quantity: 4,
    });
    expect(issue.unitCost).toBe(15);
    expect(issue.movementType).toBe('SALES_ISSUE');
    expect(issue.quantity).toBe(-4);

    const adjustment = await store.adjust({
      productId: product.productId,
      warehouseId: mainWarehouse,
      quantityDelta: -2,
      reason: 'Damage',
    });
    expect(adjustment.unitCost).toBe(15);
    expect(adjustment.quantity).toBe(-2);

    const [out, into] = await store.transfer({
      productId: product.productId,
      fromWarehouseId: mainWarehouse,
      toWarehouseId: secondaryWarehouse,
      quantity: 3,
    });
    expect(out.unitCost).toBe(15);
    expect(into.unitCost).toBe(15);

    const report = await store.inventoryValuation();
    const rows = report.rows.filter((row) => row.productId === product.productId);
    expect(rows).toHaveLength(2); // main + secondary after transfer
    expect(rows.every((row) => row.averageCost === 15)).toBe(true);
    expect(rows.reduce((sum, row) => sum + row.quantityOnHand, 0)).toBe(14);
    expect(rows.reduce((sum, row) => sum + row.value, 0)).toBeCloseTo(210, 4);
    const summed = report.rows.reduce((sum, row) => sum + row.value, 0);
    expect(report.totalValue).toBeCloseTo(summed, 4);
    expect(report.inventoryAccountBalance).toBeCloseTo(report.totalValue, 4);
    expect(report.difference).toBeCloseTo(0, 4);
  });

  it('posts adjustment write-offs and gains against operating expenses', async () => {
    const store = await newStore();
    const product = await store.createProduct({ sku: 'ADJ-TEST-1', name: 'Adjustment product' });
    await store.receipt({
      productId: product.productId,
      warehouseId: mainWarehouse,
      quantity: 10,
      unitCost: 10,
    });

    const writeOff = await store.adjust({
      productId: product.productId,
      warehouseId: mainWarehouse,
      quantityDelta: -2,
      reason: 'Damaged',
    });
    const loss = (await store.listJournals({})).find(
      (entry) => entry.referenceId === writeOff.transactionId,
    );
    expect(loss?.status).toBe('POSTED');
    expect(loss?.lines.find((line) => line.entryType === 'DEBIT')?.accountId).toBe(
      operatingExpenses.accountId,
    );
    expect(loss?.lines.find((line) => line.entryType === 'CREDIT')?.accountId).toBe(
      inventory.accountId,
    );
    expect(loss?.totalDebit).toBe(20);

    const gain = await store.adjust({
      productId: product.productId,
      warehouseId: mainWarehouse,
      quantityDelta: 2,
      reason: 'Found stock',
    });
    const found = (await store.listJournals({})).find(
      (entry) => entry.referenceId === gain.transactionId,
    );
    expect(found?.lines.find((line) => line.entryType === 'DEBIT')?.accountId).toBe(
      inventory.accountId,
    );
    expect(found?.lines.find((line) => line.entryType === 'CREDIT')?.accountId).toBe(
      operatingExpenses.accountId,
    );
  });

  it('keeps inventory GL equal to the valuation report for fully posted activity', async () => {
    const store = await newStore();
    const inventoryNet = async (): Promise<number> => {
      const row = (await store.trialBalance({ from: '2000-01-01', to: '2100-01-01' })).find(
        (r) => r.accountId === inventory.accountId,
      );
      return row?.net ?? 0;
    };
    const before = await inventoryNet();

    const product = await store.createProduct({ sku: 'RECON-TEST-1', name: 'Reconciliation product' });
    await store.receipt({
      productId: product.productId,
      warehouseId: mainWarehouse,
      quantity: 10,
      unitCost: 10,
    });
    await store.issue({ productId: product.productId, warehouseId: mainWarehouse, quantity: 2 });
    await store.adjust({
      productId: product.productId,
      warehouseId: mainWarehouse,
      quantityDelta: -3,
      reason: 'Shrinkage',
    });
    await store.adjust({
      productId: product.productId,
      warehouseId: mainWarehouse,
      quantityDelta: 1,
      reason: 'Count gain',
    });
    await store.transfer({
      productId: product.productId,
      fromWarehouseId: mainWarehouse,
      toWarehouseId: secondaryWarehouse,
      quantity: 2,
    });

    const report = await store.inventoryValuation();
    const rows = report.rows.filter((r) => r.productId === product.productId);
    const productValue = rows.reduce((sum, r) => sum + r.value, 0);
    expect(rows.reduce((sum, r) => sum + r.quantityOnHand, 0)).toBe(6);
    expect(rows.every((r) => r.averageCost === 10)).toBe(true);
    expect(productValue).toBeCloseTo(60, 4);
    expect((await inventoryNet()) - before).toBeCloseTo(productValue, 4);
    expect(report.inventoryAccountBalance).toBeCloseTo(report.totalValue, 4);
    expect(report.difference).toBeCloseTo(0, 4);
  });

  it('posts nothing for zero-value movements', async () => {
    const store = await newStore();
    const product = await store.createProduct({ sku: 'ZERO-TEST-1', name: 'Zero value product' });

    const receipt = await store.receipt({
      productId: product.productId,
      warehouseId: mainWarehouse,
      quantity: 5,
      unitCost: 0,
    });
    const issue = await store.issue({
      productId: product.productId,
      warehouseId: mainWarehouse,
      quantity: 1,
    });
    const adjustment = await store.adjust({
      productId: product.productId,
      warehouseId: mainWarehouse,
      quantityDelta: 2,
      reason: 'Count gain',
    });

    const movements = new Set([
      receipt.transactionId,
      issue.transactionId,
      adjustment.transactionId,
    ]);
    const entries = (await store.listJournals({})).filter(
      (entry) => entry.referenceId !== null && movements.has(entry.referenceId),
    );
    expect(entries).toHaveLength(0);
  });
});

describe('MockStore stocktakes', () => {
  it('captures auditable variances and applies them via adjustment movements and GL postings', async () => {
    const store = await newStore();
    const product = await store.createProduct({ sku: 'STK-TEST-1', name: 'Stocktake product' });
    await store.receipt({
      productId: product.productId,
      warehouseId: mainWarehouse,
      quantity: 10,
      unitCost: 5,
    });

    const draft = await store.createStocktake({
      warehouseId: mainWarehouse,
      notes: 'Cycle count',
      lines: [{ productId: product.productId, countedQuantity: 7 }],
    });
    expect(draft.status).toBe('DRAFT');
    expect(draft.lines[0]).toMatchObject({
      productId: product.productId,
      systemQuantity: 10,
      countedQuantity: 7,
      variance: -3,
    });

    const applied = await store.applyStocktake(draft.stocktakeId);
    expect(applied.status).toBe('APPLIED');
    expect(applied.appliedByName).toBeTruthy();
    expect(applied.appliedAt).toBeTruthy();
    expect(applied.lines[0]).toMatchObject({ systemQuantity: 10, countedQuantity: 7, variance: -3 });

    const stock = (await store.listStock({ productId: product.productId, warehouseId: mainWarehouse }))[0];
    expect(stock.quantityOnHand).toBe(7);

    const movements = await store.listMovements({ productId: product.productId, movementType: 'ADJUSTMENT' });
    const stMovement = movements.find((m) => m.referenceId === draft.stocktakeId);
    expect(stMovement).toBeTruthy();
    expect(stMovement?.quantity).toBe(-3);
    expect(stMovement?.unitCost).toBe(5);

    const entry = (await store.listJournals({})).find(
      (j) => j.referenceId === stMovement?.transactionId && j.referenceType === 'ADJUSTMENT',
    );
    expect(entry?.status).toBe('POSTED');
    expect(entry?.totalDebit).toBe(15);
  });
});

describe('MockStore inventory operations (issue #3)', () => {
  async function stockedProduct(store: MockStore, sku: string, quantity = 20, unitCost = 10) {
    const product = await store.createProduct({ sku, name: `Ops ${sku}` });
    await store.receipt({
      productId: product.productId,
      warehouseId: mainWarehouse,
      quantity,
      unitCost,
    });
    return product;
  }

  const stockOf = async (store: MockStore, productId: string) =>
    (await store.listStock({ productId, warehouseId: mainWarehouse }))[0];

  it('reserves available stock, fulfils through the reservation, and releases the rest', async () => {
    const store = await newStore();
    const product = await stockedProduct(store, 'OPS-RES-1');

    const reservation = await store.createReservation({
      productId: product.productId,
      warehouseId: mainWarehouse,
      quantity: 6,
    });
    expect(reservation.remainingQuantity).toBe(6);
    expect(await stockOf(store, product.productId)).toMatchObject({
      quantityReserved: 6,
      quantityAvailable: 14,
    });

    await expect(
      store.issue({ productId: product.productId, warehouseId: mainWarehouse, quantity: 15 }),
    ).rejects.toMatchObject({ code: 'INSUFFICIENT_STOCK' });
    await expect(
      store.createReservation({
        productId: product.productId,
        warehouseId: mainWarehouse,
        quantity: 15,
      }),
    ).rejects.toMatchObject({ code: 'INSUFFICIENT_STOCK' });

    await store.issue({
      productId: product.productId,
      warehouseId: mainWarehouse,
      quantity: 4,
      reservationId: reservation.reservationId,
    });
    expect(await stockOf(store, product.productId)).toMatchObject({
      quantityOnHand: 16,
      quantityReserved: 2,
      quantityAvailable: 14,
    });
    await expect(
      store.issue({
        productId: product.productId,
        warehouseId: mainWarehouse,
        quantity: 3,
        reservationId: reservation.reservationId,
      }),
    ).rejects.toMatchObject({ code: 'RESERVATION_EXCEEDED' });

    const released = await store.releaseReservation(reservation.reservationId);
    expect(released.status).toBe('RELEASED');
    expect((await stockOf(store, product.productId)).quantityAvailable).toBe(16);
    await expect(
      store.issue({
        productId: product.productId,
        warehouseId: mainWarehouse,
        quantity: 1,
        reservationId: reservation.reservationId,
      }),
    ).rejects.toMatchObject({ code: 'RESERVATION_NOT_ACTIVE' });
  });

  it('posts customer/supplier returns traced to the original movement, with GL', async () => {
    const store = await newStore();
    const product = await stockedProduct(store, 'OPS-RET-1');
    const receipt = (await store.listMovements({ productId: product.productId }))[0];
    const issue = await store.issue({
      productId: product.productId,
      warehouseId: mainWarehouse,
      quantity: 8,
    });

    const ret = await store.createReturn({
      kind: 'CUSTOMER',
      originalTransactionId: issue.transactionId,
      quantity: 3,
    });
    expect(ret).toMatchObject({
      kind: 'CUSTOMER',
      disposition: 'GOOD',
      unitCost: 10,
      originalTransactionId: issue.transactionId,
    });
    expect(ret.transactionId).toBeTruthy();
    expect(ret.journalEntryId).toBeTruthy();
    expect((await stockOf(store, product.productId)).quantityOnHand).toBe(15);

    const entry = await store.getJournal(ret.journalEntryId as string);
    expect(entry.status).toBe('POSTED');
    expect(entry.lines.find((l) => l.entryType === 'DEBIT')?.accountId).toBe(inventory.accountId);
    expect(entry.lines.find((l) => l.entryType === 'CREDIT')?.accountId).toBe(cogs.accountId);
    expect(entry.totalDebit).toBe(30);

    await expect(
      store.createReturn({
        kind: 'CUSTOMER',
        originalTransactionId: issue.transactionId,
        quantity: 6,
      }),
    ).rejects.toMatchObject({ code: 'RETURN_QUANTITY_EXCEEDED' });
    await expect(
      store.createReturn({
        kind: 'CUSTOMER',
        originalTransactionId: receipt.transactionId,
        quantity: 1,
      }),
    ).rejects.toMatchObject({ code: 'RETURN_ORIGIN_MISMATCH' });

    const supplier = await store.createReturn({
      kind: 'SUPPLIER',
      originalTransactionId: receipt.transactionId,
      quantity: 4,
    });
    expect(supplier.kind).toBe('SUPPLIER');
    expect((await stockOf(store, product.productId)).quantityOnHand).toBe(11);
  });

  it('quarantines returned stock, releases it, and writes off damage with GL', async () => {
    const store = await newStore();
    const product = await stockedProduct(store, 'OPS-QTN-1', 10);
    const issue = await store.issue({
      productId: product.productId,
      warehouseId: mainWarehouse,
      quantity: 4,
    });

    const ret = await store.createReturn({
      kind: 'CUSTOMER',
      originalTransactionId: issue.transactionId,
      quantity: 2,
      disposition: 'QUARANTINE',
    });
    expect(ret.disposition).toBe('QUARANTINE');
    expect(await stockOf(store, product.productId)).toMatchObject({
      quantityOnHand: 8,
      quantityQuarantined: 2,
      quantityAvailable: 6,
    });

    const released = await store.releaseQuarantine({
      productId: product.productId,
      warehouseId: mainWarehouse,
      quantity: 2,
    });
    expect(released.movementType).toBe('QUARANTINE_RELEASE');
    expect((await stockOf(store, product.productId)).quantityAvailable).toBe(8);

    await store.quarantine({ productId: product.productId, warehouseId: mainWarehouse, quantity: 3 });
    const writeOff = await store.writeOffQuarantine({
      productId: product.productId,
      warehouseId: mainWarehouse,
      quantity: 3,
    });
    expect(writeOff.movementType).toBe('DAMAGE_WRITE_OFF');
    expect(writeOff.quantity).toBe(-3);
    expect(await stockOf(store, product.productId)).toMatchObject({
      quantityOnHand: 5,
      quantityQuarantined: 0,
    });

    const entry = (await store.listJournals({})).find(
      (j) => j.referenceId === writeOff.transactionId && j.referenceType === 'DAMAGE_WRITE_OFF',
    );
    expect(entry?.lines.find((l) => l.entryType === 'DEBIT')?.accountId).toBe(
      operatingExpenses.accountId,
    );
    expect(entry?.totalDebit).toBe(30);

    await expect(
      store.releaseQuarantine({
        productId: product.productId,
        warehouseId: mainWarehouse,
        quantity: 1,
      }),
    ).rejects.toMatchObject({ code: 'INSUFFICIENT_QUARANTINED_STOCK' });
  });

  it('suggests a top-up from reorder rules, raises a requisition, and fulfils it on receipt', async () => {
    const store = await newStore();
    const product = await stockedProduct(store, 'OPS-ORD-1', 10, 5);
    await store.issue({ productId: product.productId, warehouseId: mainWarehouse, quantity: 4 });

    await expect(
      store.upsertReorderRule({
        productId: product.productId,
        warehouseId: mainWarehouse,
        reorderPoint: 8,
        targetQuantity: 4,
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    await store.upsertReorderRule({
      productId: product.productId,
      warehouseId: mainWarehouse,
      reorderPoint: 8,
      targetQuantity: 20,
      leadTimeDays: 7,
    });

    const suggestion = (await store.reorderSuggestions(mainWarehouse)).find(
      (s) => s.productId === product.productId,
    );
    expect(suggestion).toMatchObject({
      quantityAvailable: 6,
      reorderPoint: 8,
      suggestedQuantity: 14,
      estimatedCost: 70,
    });

    const requisition = await store.createPurchaseRequisition({
      productId: product.productId,
      warehouseId: mainWarehouse,
      quantity: suggestion?.suggestedQuantity ?? 0,
      source: 'REORDER_SUGGESTION',
    });
    expect(requisition.status).toBe('OPEN');

    await store.receipt({
      productId: product.productId,
      warehouseId: mainWarehouse,
      quantity: 14,
      unitCost: 5,
      referenceId: requisition.requisitionId,
    });
    const saved = (await store.listPurchaseRequisitions()).find(
      (r) => r.requisitionId === requisition.requisitionId,
    );
    expect(saved).toMatchObject({ status: 'FULFILLED', quantityReceived: 14 });
    expect((await stockOf(store, product.productId)).quantityOnHand).toBe(20);

    const extra = await store.createPurchaseRequisition({
      productId: product.productId,
      warehouseId: mainWarehouse,
      quantity: 5,
    });
    expect((await store.cancelPurchaseRequisition(extra.requisitionId)).status).toBe('CANCELLED');
    await expect(store.cancelPurchaseRequisition(extra.requisitionId)).rejects.toMatchObject({
      code: 'REQUISITION_NOT_OPEN',
    });
  });
});
