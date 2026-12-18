# Operations & Workflows (Stage A)

> Documents the workflows a user can actually drive in `apps/web` as built in
> Phase A (mock data source). Every rule shown here is enforced by the mock
> store, so it matches what Stage B's database will enforce.

## 1. Signing in and session handling

```mermaid
flowchart TD
    A["Open the app"] --> B{"Auth context<br/>restores session"}
    B -- "stored session is valid" --> C["Protected UI (AppShell)"]
    B -- "no session / me() fails" --> D["Login page"]
    D --> E["Submit email + password"]
    E --> F{"Credentials valid?"}
    F -- "no: INVALID_CREDENTIALS" --> D
    F -- "yes" --> G["Persist tokens + current user"]
    G --> C
    C --> H["Sign out from the user menu"]
    H --> I["Session cleared,<br/>query cache purged"]
    I --> D
```

- Tokens (`mock-access.*`) are stored in `localStorage` (`src/auth/tokenStorage.ts`) — the same place the Stage C HTTP client will read them from.
- The mock store persists the current user id so a page reload keeps the session.

## 2. Route protection

```mermaid
flowchart TD
    R["Protected route: RequireAuth"] --> S{"Auth status?"}
    S -- "loading" --> T["Full-screen spinner"]
    S -- "anonymous" --> U["Redirect to /login<br/>(remembers the origin path)"]
    S -- "authenticated" --> V["Render AppShell + page"]
    U --> W["After login: return to<br/>the originally requested page"]
```

## 3. Role-based access control (RBAC)

```mermaid
flowchart LR
    U["Signed-in user"] --> R["Role"]
    R --> P["Flattened<br/>permission set"]
    P --> N{"can(permission)?"}
    N -- "yes" --> M["Menu item / action button rendered"]
    N -- "no" --> H["Hidden entirely"]
```

What each seeded role can see (permissions from `packages/shared`):

| Role | Dashboard | Accounting | Inventory | Operations (write) | Settings |
| --- | --- | --- | --- | --- | --- |
| `ADMIN` | ✔ | full + write | full + write | ✔ | users + role assignment |
| `ACCOUNTANT` | ✔ | full + write | read only | ✖ (read-only notice) | ✖ hidden |
| `STOREKEEPER` | ✔ | ✖ hidden | full + write | ✔ | ✖ hidden |
| `VIEWER` | ✔ | read only | read only | ✖ | ✖ hidden |

## 4. Journal entry lifecycle

```mermaid
stateDiagram-v2
    [*] --> DRAFT : create (save draft)
    DRAFT --> DRAFT : edit date / reference / lines
    DRAFT --> POSTED : post — requires Σ debits = Σ credits
    DRAFT --> VOIDED : void draft
    POSTED --> POSTED : immutable; void posts a mirror reversal
    VOIDED --> [*]
```

- Only drafts can be edited (`ENTRY_NOT_EDITABLE`) and only drafts can be posted (`ENTRY_NOT_POSTABLE`).
- Voiding a `DRAFT` flips it to `VOIDED`. Voiding a `POSTED` entry leaves it `POSTED` and posts a linked `REVERSAL` entry (`referenceType: 'REVERSAL'`, `referenceId` → original, mirrored debit/credit lines, dated today), so prior-period reports stay reproducible; the pair nets to zero.
- `reversedByEntryId` on the original points at its reversal; the list shows a `REVERSED` tag.
- `VOIDED` is terminal and a second void — or voiding an already-reversed entry — is rejected (`ENTRY_ALREADY_VOID`).

## 5. Creating and posting a journal entry

```mermaid
flowchart TD
    A["Journal editor<br/>(/accounting/journals/new)"] --> B["Add lines:<br/>account, debit/credit, amount"]
    B --> C{"Live balance check"}
    C -- "Σ debits = Σ credits" --> D["Indicator green:<br/>Balanced"]
    C -- "difference" --> E["Indicator orange:<br/>Out of balance by X"]
    E --> B
    D --> F["Save as DRAFT"]
    F --> G["Journal list — Post action"]
    G --> H{"Store re-checks balance<br/>and line well-formedness"}
    H -- "≥ 2 lines, amounts > 0,<br/>balanced" --> I["POSTED — postedAt set,<br/>trial balance updated"]
    H -- "unbalanced" --> J["Rejected: UNBALANCED_ENTRY"]
```

- Drafts are allowed to be unbalanced; the guard fires only at `post()`.
- The same editor page handles create (`new`) and edit (`:entryId/edit`, drafts only).

## 6. Chart of accounts maintenance

```mermaid
flowchart TD
    A["Accounts page (tree table)"] --> B["Create / edit in drawer"]
    B --> C{"Code unique?<br/>Parent exists and<br/>is not self/descendant?"}
    C -- "no" --> D["Reject: DUPLICATE_CODE<br/>or INVALID_PARENT"]
    C -- "yes" --> T{"Type changed on an<br/>account with journal lines?"}
    T -- "yes" --> U["Reject: ACCOUNT_TYPE_IN_USE"]
    T -- "no" --> E["Saved — tree re-renders"]
    F["Delete account"] --> G{"Has children<br/>or journal lines?"}
    G -- "yes" --> H["Reject: ACCOUNT_IN_USE"]
    G -- "no" --> I["Removed"]
```

- A parent assignment that would form a cycle (including self-parenting) is rejected (`INVALID_PARENT`).
- Once an account has journal lines its type is fixed (`ACCOUNT_TYPE_IN_USE`); retire it by deactivating it instead of deleting.

## 7. Goods receipt (Inventory → General Ledger integration)

```mermaid
sequenceDiagram
    actor U as User (inventory:write)
    participant P as Receipt form
    participant S as MockStore
    participant ST as InventoryStock
    participant M as Movements ledger
    participant J as JournalEntry

    U->>P: product, warehouse, qty, unit cost
    P->>S: inventory.receipt()
    S->>S: averageCost = (onHand × avg + qty × cost) / (onHand + qty)
    S->>ST: quantityOnHand += qty
    S->>M: append GOODS_RECEIPT (+qty, new valuation cost)
    S->>J: create POSTED entry<br/>DR 1200 Inventory / CR 2000 AP = qty × cost
    S-->>P: movement + updated stock
```

One operation produces **one stock increase, one append-only movement, and one balanced POSTED journal entry**. The receipt cost also blends into the product's company-wide weighted-average cost.

## 8. Sales issue

```mermaid
flowchart TD
    A["Issue form"] --> B{"Stock on hand<br/>≥ quantity?"}
    B -- "no" --> C["Reject: INSUFFICIENT_STOCK<br/>(clear message with available qty)"]
    B -- "yes" --> D["quantityOnHand -= qty"]
    D --> E["Append SALES_ISSUE movement (-qty)<br/>costed at product.averageCost"]
    E --> F["Auto-post DR 5000 COGS / CR 1200 Inventory<br/>= averageCost × qty"]
```

Issue cost is never client-supplied; the form only collects product, warehouse and quantity.

## 9. Warehouse transfer

```mermaid
flowchart TD
    A["Transfer form"] --> B{"Source ≠ destination<br/>and enough stock?"}
    B -- "no" --> C["Reject (form rule or<br/>INSUFFICIENT_STOCK)"]
    B -- "yes" --> D["Source: quantityOnHand -= qty"]
    D --> E["Destination: quantityOnHand += qty<br/>(row created lazily if new)"]
    E --> F["Append paired movements:<br/>TRANSFER_OUT (-qty) + TRANSFER_IN (+qty)<br/>both valued at averageCost"]
    F --> G["No journal entry in v1"]
```

## 10. Stock adjustment

```mermaid
flowchart TD
    A["Adjustment form<br/>(reason required)"] --> B{"Delta ≠ 0 and<br/>result ≥ 0?"}
    B -- "no" --> C["Reject: INSUFFICIENT_STOCK"]
    B -- "yes" --> D["Apply delta to stock"]
    D --> E["Append ADJUSTMENT movement<br/>valued at averageCost"]
    E --> F{"Value = |delta| × averageCost"}
    F -- "zero" --> G["No journal entry<br/>(zero-value movement)"]
    F -- "loss (delta < 0)" --> H["DR 5100 Operating Expenses /<br/>CR 1200 Inventory"]
    F -- "gain (delta > 0)" --> I["DR 1200 Inventory /<br/>CR 5100 Operating Expenses"]
```

Every stock-affecting operation either posts a balanced entry or is explicitly
non-posting:

| Operation | GL behaviour |
| --- | --- |
| Goods receipt | DR `1200` / CR `2000`; zero-cost receipts post nothing. |
| Sales issue | DR `5000` / CR `1200` at valuation cost; zero-value issues post nothing. |
| Warehouse transfer | No GL entry — both warehouses belong to the same inventory account. |
| Stock adjustment | Gain/loss against `5100`; zero-value adjustments post nothing. |
| Customer return | DR `1200` / CR `5000` at the original issue's unit cost (COGS reversal); zero-value returns post nothing. See §10c. |
| Supplier return | DR `2000` / CR `1200` at the original receipt's unit cost; zero-value returns post nothing. See §10c. |
| Damage write-off (from quarantine) | DR `5100` / CR `1200` at `averageCost`; zero-value write-offs post nothing. See §10c. |
| Reserve / release, quarantine / release | No GL entry — bucket reclassification only (`QUARANTINE` / `QUARANTINE_RELEASE` movements carry quantity 0). |

Because every value-changing movement posts, the `1200` Inventory balance
reconciles to the valuation report total. The integration test asserts this on a
fresh company/product; seeded data is posted the same way.

## 10a. Inventory reports (valuation, movement summary, aging)

**Valuation** values stock per **(product, warehouse)** at the product's company-wide running `averageCost` and reconciles it to the posted inventory account (`1200`):

```
value(row) = stock.quantityOnHand × product.averageCost
report.totalValue = Σ value(rows with quantityOnHand ≠ 0)
report.difference = totalValue - inventoryAccountBalance
```

`GET /reports/inventory-valuation` returns `{ rows, totalValue, inventoryAccountBalance, difference }` for the Inventory → Valuation page. Because receipts, issues and adjustments all carry the same valuation cost, `difference` is zero once every stock movement has posted its GL entry.

**Movement summary** (`GET /reports/inventory-movement-summary?from=&to=`) aggregates movements by month (`YYYY-MM`) and `movementType`, reporting movement count, quantity in/out, and total movement value for the selected period.

**Slow-moving / aging** (`GET /reports/inventory-aging?asOf=`) lists on-hand stock per (product, warehouse) with `lastMovementAt` and `daysSinceLastMovement` relative to the `asOf` date (defaults to today), ordered from slowest-moving.

## 10b. Stocktake / cycle count

```mermaid
flowchart TD
    A["Create stocktake (warehouse + counted lines)"] --> B["Draft captures system quantities<br/>and variances per product"]
    B --> C{"Apply draft?"}
    C -- "yes" --> D["For each line with variance ≠ 0:<br/>post ADJUSTMENT movement + GL<br/>(same gain/loss rules as §10)"]
    D --> E["Stocktake becomes APPLIED<br/>(appliedBy/appliedAt recorded)"]
    C -- "no" --> F["Remains DRAFT"]
```

- Creating a count sheet records `systemQuantity` at capture time, the counted quantity, and the variance (`counted - system`) for each product in the selected warehouse.
- Only `DRAFT` stocktakes can be applied (`409 STOCKTAKE_NOT_DRAFT` otherwise). Applying posts variances as `ADJUSTMENT` movements and balanced GL entries (write-off: DR `5100` / CR `1200`; gain: DR `1200` / CR `5100`; zero-value variances post no journal), with the stocktake as the adjustment reference — no direct ledger or stock edits.
- Stocktakes are managed from Inventory → Stocktakes (`GET/POST /inventory/stocktakes`, `POST /inventory/stocktakes/:id/apply`).

## 10c. Inventory operations: reservations, returns/quarantine, reorder

Stock now has three buckets per (product, warehouse): **on hand** (physical),
**reserved** (allocated to a fulfilment promise) and **quarantined** (held for
inspection). The freely issuable pool is
`available = onHand − reserved − quarantined`; this invariant
(`reserved + quarantined ≤ onHand`) is enforced in `applyStockDeltas()` (API)
and the mock store, with DB CHECKs as last defence. Plain issues, transfers and
negative adjustments can only draw on available stock; low-stock checks
(dashboard, stock list, reorder) also use available.

- **Reservations (P1.6)** — `POST /inventory/reservations` allocates available
  stock (`ACTIVE`, quantity + optional `referenceId`); the aggregate
  `quantityReserved` moves in the same transaction. An issue with
  `reservationId` fulfils from the reserved pool only (never more than the
  reservation's remaining quantity, `422 RESERVATION_EXCEEDED` / `409
  RESERVATION_NOT_ACTIVE` / `422 RESERVATION_MISMATCH`) and advances
  `fulfilledQuantity` to `FULFILLED` when complete. `…/:id/release` returns the
  unfulfilled remainder to available (`RELEASED`). Managed from Inventory →
  Operations → Reservations; stock screens show on-hand/reserved/quarantined/
  available.
- **Returns (P1.7)** — `POST /inventory/returns` records a return against one
  original movement (`CUSTOMER` → a `SALES_ISSUE`, `SUPPLIER` → a
  `GOODS_RECEIPT`; `422 RETURN_ORIGIN_MISMATCH` otherwise). The unit cost is
  copied server-side from the original movement and the total returned can
  never exceed it (`422 RETURN_QUANTITY_EXCEEDED`), so a return is traceable to
  its origin via `originalTransactionId`, its own `CUSTOMER_RETURN` /
  `SUPPLIER_RETURN` movement, and its journal entry. Customer returns carry a
  disposition: `GOOD` (back to available) or `QUARANTINE` (into the quarantine
  bucket). GL per §10's table.
- **Quarantine** — `POST /inventory/quarantine` moves available → quarantined,
  `…/quarantine/release` returns it to available, and
  `…/quarantine/write-off` removes it from on-hand against `5100` (damage).
  Reclassification movements are logged with signed quantity 0; write-offs are
  negative `DAMAGE_WRITE_OFF` movements.
- **Reorder (P1.8)** — per-(product, warehouse) rules
  (`PUT/GET /inventory/reorder-rules`: reorder point, optional order-up-to
  target, lead time) override the product's `reorderThreshold`.
  `GET /inventory/reorder-suggestions` lists buckets whose available quantity
  is at/below their reorder point, suggesting a top-up to the rule target or,
  without one, the shortfall plus lead-time demand at the last-30-days issue
  rate, with an estimated cost at `averageCost`. A suggestion (or a manual
  entry) becomes a purchase document via `POST /inventory/purchase-requisitions`
  (`OPEN`, source `MANUAL` | `REORDER_SUGGESTION`; `…/:id/cancel` cancels an open
  one). A goods receipt whose `referenceId` points at an open requisition for
  the same product/warehouse books against it and fulfils it when the ordered
  quantity is reached. All of the above are in Inventory → Operations
  (Reservations / Returns / Quarantine / Reorder tabs) in both data sources.

## 11. Assigning a role (Settings)

```mermaid
flowchart TD
    A["Users & Roles page"] --> B["Pick user → Manage access"]
    B --> C["Choose role in drawer"]
    C --> D["users.assignRole()"]
    D --> E["Role + permission set updated<br/>(menus re-filter on next sign-in)"]
```

## 11a. Fiscal periods and year-end close

- **Fiscal calendar** — define fiscal years and periods with open/closed status (`/accounting/fiscal-periods`, `GET/POST /fiscal/years`, `POST /fiscal/years/:id/periods`).
- **Period lock** — journal create/edit/post/void and inventory operations that post value-dated effects are blocked when the relevant date falls in a closed period (`422 PERIOD_LOCKED`). Posting into a locked period is rejected; reports read posted data and remain consistent with period controls.
- **Reopen with audit** — closed periods can be reopened while the fiscal year is open (`POST /fiscal/periods/:id/reopen`), recording a reason in the fiscal audit trail (`GET /fiscal/events`).
- **Year-end close** — after all periods in a fiscal year are closed, year-end close (`POST /fiscal/years/:id/year-end-close`) posts a balanced closing entry (`referenceType YEAR_END_CLOSE`) that transfers revenue and expense balances to retained earnings (`3100`) and marks the year closed. The closing entry is a controlled final posting for that fiscal year.

## 12. Reports

- **Trial balance** — aggregates lines of `POSTED` entries in a date range, grouped by account; the net column sums to zero across all accounts; exportable as CSV. Each account drills into the account ledger.
- **Account ledger / general ledger detail** — per-account posted lines for a date range with opening balance, running balance, and closing balance (`GET /reports/account-ledger/:accountId`). From a ledger line you can open the journal and follow its source document reference (e.g. reversal, inventory movement, fiscal close) in ≤ 3 clicks from the trial balance.
- **Profit & Loss** — revenue and expense performance for a date range derived from posted journals (excluding year-end closing entries). Net income = total revenue − total expenses (`GET /reports/profit-and-loss`).
- **Balance Sheet** — assets, liabilities, equity and current year earnings as of a date derived from posted journals, including closing-entry effects so retained earnings reflects closed periods (`GET /reports/balance-sheet`).
- **Cash Flow Statement** — cash and cash equivalents movement for a date range derived from posted journal activity, summarized by operating/investing/financing buckets with opening/closing cash (`GET /reports/cash-flow`).
- **Inventory valuation** — per-(product, warehouse) on-hand value at running `averageCost`, reconciled to the posted `1200` Inventory account balance (`difference`).
- **Inventory movement summary** — movement counts and in/out/value totals by month and movement type for a selected date range.
- **Inventory aging / slow-moving** — on-hand stock with last movement time and days since last movement as of a reference date.
- **Dashboard** — counts (accounts, products, journals, stock units), draft/posted split, low-stock items (`quantityAvailable ≤ reorderThreshold`) and the five most recent journals.

## Invariants enforced by the mock store (summary)

| # | Rule | Error surfaced |
| --- | --- | --- |
| 1 | Journal needs ≥ 2 lines with positive amounts | `INVALID_ENTRY` |
| 2 | Posting requires Σ debits = Σ credits | `UNBALANCED_ENTRY` |
| 3 | Posted entries are immutable; only drafts are editable/postable | `ENTRY_NOT_EDITABLE` / `ENTRY_NOT_POSTABLE` |
| 4 | Available stock never goes negative: `onHand − reserved − quarantined ≥ 0` for issues, transfers, adjustments, reservations, returns (§10c) | `INSUFFICIENT_STOCK` |
| 5 | Movement ledger and posted entries are append-only | — (no edit/delete paths exist) |
| 6 | Account codes, SKUs and warehouse codes are unique | `DUPLICATE_CODE` / `DUPLICATE_SKU` |
| 7 | Referential guards: accounts with children/lines, products with stock/history, warehouses with stock/history cannot be deleted | `ACCOUNT_IN_USE` / `PRODUCT_IN_USE` / `WAREHOUSE_IN_USE` |
| 8 | Every mutation requires a signed-in user | `UNAUTHENTICATED` |
| 9 | Posting and value-dated inventory operations are blocked in closed fiscal periods | `PERIOD_LOCKED` |
