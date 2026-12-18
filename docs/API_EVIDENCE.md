# API Evidence Register

The capability registry distinguishes documented API contracts, prior live evidence, and current-tenant proof. Documentation does not by itself prove that the connected tenant has permission or compatible data for an operation.

## Current official evidence

Checked 2026-09-21.

### Authentication and Task Search

Source: https://api.striven.com/help

Verified documentation includes:

- OAuth access token from `/accesstoken`
- bearer authorization
- access-token reuse
- refresh-token flow
- `POST /v1/Tasks/Search`
- Task Search request fields including `AccountID`, pagination, and sorting

Important semantic note:

- Striven's Task Search contract calls the customer/account record filter `AccountID`;
- the Operations OS does **not** use that field as tenant identity;
- repo configuration calls the selected record `probeCustomerId`.

### Static Lists

Source: https://api.striven.com/Help/StaticLists

Captured reference lists include:

- Customer/Vendor Status
- Customer Asset Status
- Order Status
- Task Status

### Rate Limits

Source: https://api.striven.com/Help/RateLimits

Captured policy:

- Standard: 100 requests/minute and 5,000/day
- Enterprise: 500/minute and 25,000/day
- allocation is per tenant
- 429 includes `Retry-After`
- daily usage resets at midnight UTC

## Current API contract registry

The Stage 0 capability registry now contains read/search contracts for:

- Customers
- Contacts
- Customer locations
- Sales Orders
- Tasks
- Customer Assets and Asset Types
- Employees
- Items
- entity custom-field definition reads where supported

The registry is intentionally separate from live-tenant proof. A route can be documented yet still fail because of tenant permissions, configuration, or contract differences.

## Previously exercised live read evidence

Source repository:

`consultpramodh/striven-flow`

Evidence commit:

`5d3252b35c463eb54fe4fe80315771eec5983abe`

Previously exercised read-only routes include:

- Customer by ID
- Contact by ID
- Customer assignments
- Task Search using the selected customer/account record ID

## Stage 0C live proof required

The next proof layers are:

### Metadata-only

Verify against the connected tenant:

- Customer custom-field definitions
- Sales Order custom-field definitions
- Customer Asset custom-field definitions
- Item custom-field definitions
- Customer Asset types
- active Employees

### Relationship proof

Using a known customer/account record:

- Customer → Contact
- Customer → Task
- Customer → Sales Order
- Task → Sales Order when Task exposes an order reference

The relationship probe stores counts and boolean/structural evidence, not customer names, order values, addresses, or notes.

## Evidence classes

1. `pending-verification`
2. `verified-existing-live-project`
3. `verified-current-live-tenant`
4. `verified-official-docs`

Documentation and live proof are orthogonal evidence. Production authorization requires the appropriate combination of contract evidence, current-tenant evidence, tests, and write-safety approval.


## Current live tenant verification — 2026-09-21

GitHub Actions run:
`35652778200`

Result:
- authentication: PASS
- static correctness gates: PASS
- live metadata verification: PASS
- API calls: read-only GETs only
- writes enabled: false

The following exact operations were observed successfully against the connected live tenant:

- `GET /v1/customers/0/custom-fields`
- `GET /v1/sales-orders/0/custom-fields`
- `GET /v1/customer-assets/0/custom-fields`
- `GET /v1/items/0/custom-fields`
- `GET /v1/customer-assets/types`
- `GET /v1/employees`

This proves endpoint availability and permission for these specific operations in the current tenant. It does not yet prove Customer → Sales Order → Task record relationships or any write behavior.


## Task detail contract verification — 2026-09-21

Public Striven OpenAPI inspection confirmed:

- `POST /v1/Tasks/Search`
- `GET /v1/Tasks/{TaskID}`
- `GET /v1/Tasks/types`
- `GET /v1/Tasks/types/{id}/custom-fields`

Relevant schema evidence:

- `TaskSearchResult` exposes account/task identity and status fields but does not expose a Sales Order relationship.
- `Task` includes `OrderId`.
- `TaskDetail` includes `SalesOrder`.

Therefore a missing Sales Order reference in Task Search is not treated as a broken relationship. Stage 0D resolves searched Task IDs through the documented Task-detail endpoint before evaluating Customer → Sales Order → Task.


## Relationship search constraints — 2026-09-21

A second public OpenAPI inspection confirmed:

- Task Search supports customer/account, assignee, project, status, type, title and date-oriented filters.
- Task Search does **not** expose an Order/Sales Order filter.
- Sales Order schemas do not expose a Task collection.
- Task Search result rows do not expose Sales Order linkage.
- Task Detail remains the authoritative read surface for Task → Sales Order.

Stage 0D therefore proves **relationship existence** by finding at least one exact Task Detail Sales Order ID that belongs to the selected customer's Sales Order set. This is distinct from an exhaustive audit of every Task for that customer.

The verifier stops after an exact relationship is proven to conserve API budget. If no exact match is found before the bounded Task-detail cap, the result remains `INCONCLUSIVE`.


## Live relationship proof — 2026-09-21

GitHub Actions workflow run:
`35653826114`, attempt 3.

Result:

- authentication: PASS
- Customer graph: PASS
- Customer has Sales Orders: PASS
- returned Sales Orders belong to selected Customer: PASS
- Task Detail exposed a Sales Order relationship: PASS
- exact Task Sales Order reference matched the selected Customer's Sales Order set: PASS
- no foreign Sales Order reference was observed before proof: PASS
- exhaustive audit of every Task: NOT PERFORMED
- writes enabled: false
- HTTP results: all observed API calls returned 200

This is an **existence proof**, not an exhaustive integrity audit. It establishes that the Operations OS can resolve at least one exact live path:

`Customer → Sales Order → Task`

using verified identifiers and documented read endpoints.

The successful run used 37 API calls: 29 GET and 8 POST Search calls.


## Task Type zero-ID sentinel — 2026-09-21

Live Task Type discovery showed two ID classes:

- positive integer Task Type IDs
- a zero ID row with the same Task Type row shape

A direct read of:

`GET /v1/Tasks/types/0/custom-fields`

returned HTTP 404, while `GET /v1/Tasks/types` returned HTTP 200.

Stage 0E therefore treats Task Type ID `0` as a non-addressable sentinel for type-specific custom-field enumeration. It is preserved as schema evidence but excluded from calls to `/v1/Tasks/types/{id}/custom-fields`.


## Bills, vendors and GL accounts contract — 2026-12-18

Source: public Striven OpenAPI document `https://api.striven.com/swagger/v1/swagger.json`.
Evidence class: `verified-official-docs`. Not yet exercised against the live tenant.

| Operation | Use | Notes |
| --- | --- | --- |
| `POST /v1/vendors/search` | Vendor match (read) | Filters include `Name`, `Number`, `Status`; result has `Id`, `Name`, `Status`. |
| `GET /v1/vendors/{id}` | Confirm a manager-picked vendor (read) | |
| `POST /v1/bills/search` | Duplicate and idempotency check (read) | Filters: `VendorId`, `Number`, `DueDateRange`, `DateCreatedRange` (`DateFrom`/`DateTo`), `LastUpdatedDateRange`, `WithOpenBalanceOnly`. Result: `Id`, `Number`, `DueDate`, `Vendor`, `Status`, `Memo`, `TotalAmount`, `OpenBalance`, `DateCreated`. **No `ReferenceNumber` filter or field**, so idempotency uses a marker in `Memo`. |
| `GET /v1/bills/{id}` | Post-write verification (read) | Returns `Vendor`, `Memo`, `BillTotal`, `TxnDate`. |
| `POST /v1/bills` | Create bill (write, R4) | **"Creates new or updates existing bill"**: a body with `Id` is a full update, so the write gate refuses any body with `Id`. Required: `TxnDate`, `Vendor`, `LineItems`, plus `DueDate` or `PaymentTerm`. Expense lines need `GLAccount`, `Qty`, `Cost`. `APGLAccount` is required only with more than one AP account. Permission: Bills - Read & Write. |
| `POST /v1/bills/{id}/attachments` | Attach receipt photo | multipart/form-data; **field name not documented: Not verified**, so not used. |
| `POST /v1/gl-accounts/search` | Look up GL account IDs for config | Filters `AccountTypeId`, `AccountName`, `Active`. |

Writes through `POST /v1/bills` are behind the write gate (`src/striven/write-gate.ts`),
off by default (`SOS_WRITES_ENABLED`, `SOS_WRITE_WORKFLOWS`). See `docs/RECEIPTS.md`.
