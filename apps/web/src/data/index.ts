import type {
  Account,
  AccountFilter,
  AccountLedgerFilter,
  AccountLedgerReport,
  AdjustmentInput,
  AdminUser,
  AssignRoleInput,
  AuthUser,
  BalanceSheetFilter,
  BalanceSheetReport,
  CashFlowStatementReport,
  CreateAccountInput,
  CreateFiscalPeriodInput,
  CreateFiscalYearInput,
  CreateJournalInput,
  CreateProductInput,
  CreatePurchaseRequisitionInput,
  CreateReservationInput,
  CreateReturnInput,
  CreateStocktakeInput,
  CreateWarehouseInput,
  DashboardStats,
  FinancialStatementFilter,
  FiscalEvent,
  FiscalYear,
  FiscalPeriod,
  InventoryAgingFilter,
  InventoryAgingReport,
  InventoryMovementSummaryFilter,
  InventoryMovementSummaryReport,
  InventoryReservation,
  InventoryReorderRule,
  InventoryReturn,
  InventoryStock,
  InventoryTransaction,
  InventoryValuationReport,
  IssueInput,
  JournalEntry,
  JournalFilter,
  LoginInput,
  LoginResponse,
  MovementFilter,
  Product,
  ProductFilter,
  ProfitAndLossReport,
  PurchaseRequisition,
  QuarantineInput,
  ReceiptInput,
  ReopenPeriodInput,
  ReorderSuggestion,
  RoleInfo,
  StockFilter,
  Stocktake,
  TransferInput,
  TrialBalanceFilter,
  TrialBalanceRow,
  UpdateAccountInput,
  UpsertReorderRuleInput,
  UpdateJournalInput,
  UpdateProductInput,
  UpdateWarehouseInput,
  Warehouse,
  WarehouseFilter,
} from '@erp/shared';

/**
 * The single data interface the UI is written against. Two implementations exist:
 * `mock` (in-memory, Stage A) and `http` (real API, Stage C). Swapping is a
 * `VITE_DATA_SOURCE` change only — no page imports either implementation directly.
 */

export interface AuthApi {
  login(input: LoginInput): Promise<LoginResponse>;
  logout(): Promise<void>;
  me(): Promise<AuthUser>;
  refresh(): Promise<LoginResponse>;
}

export interface AccountsApi {
  list(filter?: AccountFilter): Promise<Account[]>;
  get(accountId: string): Promise<Account>;
  create(input: CreateAccountInput): Promise<Account>;
  update(accountId: string, input: UpdateAccountInput): Promise<Account>;
  remove(accountId: string): Promise<void>;
}

export interface JournalsApi {
  list(filter?: JournalFilter): Promise<JournalEntry[]>;
  get(entryId: string): Promise<JournalEntry>;
  create(input: CreateJournalInput): Promise<JournalEntry>;
  update(entryId: string, input: UpdateJournalInput): Promise<JournalEntry>;
  post(entryId: string): Promise<JournalEntry>;
  void(entryId: string): Promise<JournalEntry>;
}

export interface ProductsApi {
  list(filter?: ProductFilter): Promise<Product[]>;
  get(productId: string): Promise<Product>;
  create(input: CreateProductInput): Promise<Product>;
  update(productId: string, input: UpdateProductInput): Promise<Product>;
  remove(productId: string): Promise<void>;
}

export interface WarehousesApi {
  list(filter?: WarehouseFilter): Promise<Warehouse[]>;
  get(warehouseId: string): Promise<Warehouse>;
  create(input: CreateWarehouseInput): Promise<Warehouse>;
  update(warehouseId: string, input: UpdateWarehouseInput): Promise<Warehouse>;
  remove(warehouseId: string): Promise<void>;
}

export interface InventoryApi {
  stock(filter?: StockFilter): Promise<InventoryStock[]>;
  movements(filter?: MovementFilter): Promise<InventoryTransaction[]>;
  receipt(input: ReceiptInput): Promise<InventoryTransaction>;
  issue(input: IssueInput): Promise<InventoryTransaction>;
  transfer(input: TransferInput): Promise<InventoryTransaction[]>;
  adjust(input: AdjustmentInput): Promise<InventoryTransaction>;
  reservations(filter?: {
    status?: InventoryReservation['status'];
    productId?: string;
    warehouseId?: string;
  }): Promise<InventoryReservation[]>;
  reservation(reservationId: string): Promise<InventoryReservation>;
  createReservation(input: CreateReservationInput): Promise<InventoryReservation>;
  releaseReservation(reservationId: string): Promise<InventoryReservation>;
  returns(filter?: {
    kind?: InventoryReturn['kind'];
    productId?: string;
    warehouseId?: string;
  }): Promise<InventoryReturn[]>;
  createReturn(input: CreateReturnInput): Promise<InventoryReturn>;
  quarantine(input: QuarantineInput): Promise<InventoryTransaction>;
  releaseQuarantine(input: QuarantineInput): Promise<InventoryTransaction>;
  writeOffQuarantine(input: QuarantineInput): Promise<InventoryTransaction>;
  reorderRules(): Promise<InventoryReorderRule[]>;
  upsertReorderRule(input: UpsertReorderRuleInput): Promise<InventoryReorderRule>;
  reorderSuggestions(warehouseId?: string): Promise<ReorderSuggestion[]>;
  purchaseRequisitions(status?: PurchaseRequisition['status']): Promise<PurchaseRequisition[]>;
  createPurchaseRequisition(input: CreatePurchaseRequisitionInput): Promise<PurchaseRequisition>;
  cancelPurchaseRequisition(requisitionId: string): Promise<PurchaseRequisition>;
  stocktakes(warehouseId?: string): Promise<Stocktake[]>;
  stocktake(stocktakeId: string): Promise<Stocktake>;
  createStocktake(input: CreateStocktakeInput): Promise<Stocktake>;
  applyStocktake(stocktakeId: string): Promise<Stocktake>;
}

export interface ReportsApi {
  trialBalance(filter: TrialBalanceFilter): Promise<TrialBalanceRow[]>;
  accountLedger(accountId: string, filter: AccountLedgerFilter): Promise<AccountLedgerReport>;
  profitAndLoss(filter: FinancialStatementFilter): Promise<ProfitAndLossReport>;
  balanceSheet(filter: BalanceSheetFilter): Promise<BalanceSheetReport>;
  cashFlow(filter: FinancialStatementFilter): Promise<CashFlowStatementReport>;
  inventoryValuation(): Promise<InventoryValuationReport>;
  inventoryMovementSummary(
    filter: InventoryMovementSummaryFilter,
  ): Promise<InventoryMovementSummaryReport>;
  inventoryAging(filter?: InventoryAgingFilter): Promise<InventoryAgingReport>;
  dashboard(): Promise<DashboardStats>;
}

export interface FiscalApi {
  listYears(): Promise<FiscalYear[]>;
  createYear(input: CreateFiscalYearInput): Promise<FiscalYear>;
  createPeriod(fiscalYearId: string, input: CreateFiscalPeriodInput): Promise<FiscalPeriod>;
  closePeriod(periodId: string): Promise<FiscalPeriod>;
  reopenPeriod(periodId: string, input?: ReopenPeriodInput): Promise<FiscalPeriod>;
  yearEndClose(fiscalYearId: string): Promise<FiscalYear>;
  events(): Promise<FiscalEvent[]>;
}

export interface UsersApi {
  list(): Promise<AdminUser[]>;
  listRoles(): Promise<RoleInfo[]>;
  assignRole(userId: string, input: AssignRoleInput): Promise<AdminUser>;
}

export interface DataSource {
  auth: AuthApi;
  accounts: AccountsApi;
  journals: JournalsApi;
  products: ProductsApi;
  warehouses: WarehousesApi;
  inventory: InventoryApi;
  reports: ReportsApi;
  fiscal: FiscalApi;
  users: UsersApi;
}
