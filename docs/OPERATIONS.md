# Operations app

A small web app, served by `src/server/main.ts`, that runs calls and leads, dispatch, field work, supplier price lists, receipts and the owner view on top of Striven. It uses no database: Striven is the record, and the app keeps only its own working files (leads, price runs, the field ledger and the audit ledger) in `OPS_DATA_DIR`.

## Set up

1. Copy `.env.example` to `.env.local` and fill in the Striven credentials, `ANTHROPIC_API_KEY` and `SOS_APP_SECRET` (`openssl rand -hex 32`).
2. Run the read-only check for this tenant. It is the push-triggered workflow `.github/workflows/live-ops-readiness.yml`, which encrypts its report because Actions logs in this repo are public. It runs locally too: `npm run ops:readiness`. It lists task types, opportunity types and employees, the task statuses in use, and any task types that need extra fields at completion.
3. Copy `config/ops.config.example.json` to `tenant-manifest/ops.config.json` and fill it from that report. Never guess an ID.

   | Field | What it is |
   | --- | --- |
   | `technicians` | `[{ "employeeId": 123, "name": "Marc" }]`. Striven employee IDs of the people on the dispatch board. |
   | `jobTaskTypeIds` | Task types that count as field jobs (service, install, and so on). |
   | `serviceTaskTypeId` | Task type for a new service call created from a lead. |
   | `quoteOpportunityTypeId` | Opportunity type for a new quote request. |
   | `jobsPerTechPerDay` | Daily capacity shown on the board (default 4). |
   | `pricing.rule` | `keep-margin` keeps each item's current margin, `markup` applies `markupPercent` to cost, `cost-only` changes cost and leaves the sell price. |
   | `priceChangeReviewPercent` | Cost changes bigger than this are held for review (default 15). |

4. Add people. PINs are 6 to 12 digits and are stored hashed in `tenant-manifest/users.json` (mode 0600, never committed):

   ```bash
   npm run ops:user -- add "Owner name" owner --pin 123456
   npm run ops:user -- add "Marc" tech --pin 654321 --employee 123
   npm run ops:user -- list
   ```

5. Start: `npm run ops:server`, then open `http://127.0.0.1:8787`. Set `HOST=0.0.0.0` only behind HTTPS (a reverse proxy or tunnel); the sign-in cookie is marked Secure off localhost.

## Roles

| Role | Sees |
| --- | --- |
| `owner` | Everything, and is the only role that can approve and apply price changes. |
| `office` | Today, calls, dispatch, price lists (compare only), receipts including approval and posting. |
| `tech` | Their own jobs and checklists, and snapping receipts. Requires `--employee`. |

Five wrong PINs lock a name for 15 minutes. Sessions last 12 hours.

## Writes are off until switched on

With the switches off, every action runs its checks and shows what it would send, and nothing reaches Striven (the app shows a "Dry run" banner). Turn writes on per workflow:

```
SOS_WRITES_ENABLED=true
SOS_WRITE_WORKFLOWS=leads,dispatch,field,receipts,pricelists
```

Each workflow writes only these:

| Workflow | Striven calls |
| --- | --- |
| `leads` | `POST /v2/tasks`, `POST /v1/opportunities`, `POST /v1/customers/create`. Each searches first; a customer is created only after a phone search finds none. |
| `dispatch` | `POST`/`DELETE /v2/tasks/{id}/assignments`, `PATCH /v2/tasks/{id}` (start time only). |
| `field` | Checklist-item notes, and `POST /v2/tasks/{id}/mark-done`. Only on jobs assigned to the signed-in technician. |
| `receipts` | `POST /v1/bills` after manager approval (`docs/RECEIPTS.md`). |
| `pricelists` | `POST /v1/items`, owner-approved rows only. The item is re-read just before saving; if it changed since the comparison it is skipped, and after saving the name, item number and type are checked unchanged. |

Writes are never retried. A timeout or server error is recorded as "unclear": check Striven before trying again. Every write and dry run is recorded in `OPS_DATA_DIR/audit-ledger.jsonl`.

Turn workflows on one at a time, starting with `dispatch` and `leads`, and check the first few results in Striven.

## Known limits

- Striven checklist items have no "done" flag over the API. A tick is written as a note on the item and remembered in the app's field ledger.
- If a task type requires custom fields at completion, the readiness report lists them. "Complete job" sends none, so Striven will refuse it for those types until that is added.
- Price list runs are capped at 3,000 lines.
