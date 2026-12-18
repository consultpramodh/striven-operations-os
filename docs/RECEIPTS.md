# Receipts to Striven bills (Stage 1, first controlled write)

Staff photograph a purchase receipt. Claude reads the photo, code checks the
figures and finds the Striven vendor, a manager approves, and the bill is created
in Striven through the one write gate. Nothing reaches Striven without a named
manager's approval, and writes are off until two switches are turned on.

## Flow

```
submit photo -> read with Claude -> checks + vendor match -> NEEDS_REVIEW or READY
  -> manager fixes (vendor / corrections) -> approve (not the submitter)
  -> post: duplicate search -> write gate -> read the bill back -> POSTED
                                         \-> no clear answer -> AMBIGUOUS (check Striven by hand)
```

| State | Meaning | Next step |
| --- | --- | --- |
| NEEDS_REVIEW | Something needs a person: see the issues list | `vendor`, `correct`, or `reject` |
| READY | All checks pass | `approve` |
| APPROVED | Approved; not yet in Striven | `post` |
| POSTED | Bill created and verified, or already existed | Done |
| AMBIGUOUS | Striven gave no clear answer during the write | Check Striven, then `resolve` |
| REJECTED | Will not be posted | Done |

## Safety rules (from `.agents/skills/striven-write-safety`)

- **Risk class R4** (financial): every bill needs a manager's approval. By default the
  submitter cannot approve their own receipt (`allowSelfApproval`).
- **One write gate** (`src/striven/write-gate.ts`): only `POST /v1/bills`, only the
  allowlisted fields, never an `Id` (that endpoint treats a body with an Id as an
  update of an existing bill).
- **Kill switches:** writes run only when `SOS_WRITES_ENABLED=true` and
  `SOS_WRITE_WORKFLOWS` contains `receipts`. Otherwise `post` is a dry run that prints the bill.
- **Idempotency:** each photo gets a key from its SHA-256. The key goes in the bill
  memo as `[SOS-RCPT <key>]`. Before every write, the gate searches the vendor's
  bills for that marker and returns the existing bill instead of creating another.
- **Duplicate checks:** the same photo cannot be submitted twice; two receipts with
  the same vendor, date and total block each other; a Striven bill with the same
  vendor and total (created on or after the receipt date) stops posting until a
  manager confirms it is a different purchase (`--not-duplicate-of`).
- **No retries on writes.** A timeout, network error, 5xx, or a bill that does not
  read back correctly becomes AMBIGUOUS. `resolve --bill <id>` accepts only a bill
  carrying this receipt's marker; `resolve --not-created` is refused if one exists.
- **Verification:** after creating, the bill is read back with `GET /v1/bills/{id}`
  and vendor, memo marker, total and date are compared.
- **Audit:** every write attempt is appended to `receipts-data/audit-ledger.jsonl`;
  every state change is in the receipt's history.
- **The model reports, code decides.** Claude returns schema-checked fields and
  `null` for anything it cannot read. Totals, dates, tax and vendor identity are
  checked by deterministic code. A vendor is never created automatically.

## Setup

1. Copy `config/receipts.config.example.json` to `tenant-manifest/receipts.config.json`
   (git-ignored) and fill in Striven IDs:
   - `expenseGlAccountId` (required to post): the expense account receipts are booked to.
   - `taxGlAccountId` (optional): book GST/HST on its own line, for input tax credits.
     Confirm with your accountant before turning this on. If the chart of accounts has
     no separate HST-paid (ITC) account, point it at the HST collected liability
     account: the tax line is then a debit that reduces the HST owing.
   - `apGlAccountId`: only if Striven has more than one Accounts Payable account.
   - `paymentTermId`: leave null to make the bill due on the receipt date.
   - `vendorAliases`: printed store name to Striven vendor ID, for stores whose
     receipts never match their Striven name.
2. Put Striven credentials and `ANTHROPIC_API_KEY` in `.env.local` (see `.env.example`).
   The Striven API user needs **Bills - Read & Write**, **Vendors - Read**, and,
   to look up GL accounts, **Chart Of Accounts - Read**.
3. Run the dry run end to end on a few real receipts before turning writes on.

## Live readiness check (read-only)

`npm run receipts:readiness` checks, against live Striven and without writing anything, that the
credentials can read vendors, bill search, bill detail, active GL accounts and payment terms, and
that the responses carry the fields the workflow uses (`Memo`, `TotalAmount`, `BillTotal`,
`TxnDate`, `Vendor.Id`). If `tenant-manifest/receipts.config.json` exists, it also confirms each
configured GL account and vendor alias is real. stdout shows only pass/fail per check; vendor
names and GL accounts (grouped as expense, COGS, payable, tax) go to `out/receipts-readiness.json`.

Live Striven answers in camelCase although the published spec shows PascalCase. All receipts reads
go through `PascalCaseReader` (`src/striven/casing.ts`), and a search response without a `Data`
array stops the workflow instead of reading as "no results".

Because this repo is public, the one-time workflow that ran this check encrypted the report with
`ops/receipts-readiness/report-key.pub.pem` (AES-256 plus RSA-OAEP) and committed only the ciphertext
to `out/receipts-readiness/`. The private key is never in Git. The workflow was removed once the
receipts config was filled in; restore it from Git history to run the check again in CI.

## Commands

```bash
npm run receipts -- submit ./photo.jpg --by "Tech Name" --note "Job 1234 parts"
npm run receipts -- queue
npm run receipts -- show <id>          # details, issues and the bill that would be sent
npm run receipts -- vendor <id> <striven-vendor-id> --by "Manager"
npm run receipts -- correct <id> --total 113.00 --date 2026-12-01 --by "Manager" --reason "Total was smudged"
npm run receipts -- approve <id> --by "Manager"
npm run receipts -- post <id> --by "Manager"          # dry run unless writes are enabled
npm run receipts -- resolve <id> --bill 12345 --by "Manager"
```

## Not in this MVP

- **Attaching the photo to the Striven bill.** `POST /v1/bills/{id}/attachments` is
  documented as multipart, but the form field name is not in the OpenAPI document,
  so the contract is *Not verified*. The photo stays in `receipts-data/images/`.
- **Line-level coding** (job, customer, billable items). Each receipt is one expense
  line, or two with tax split out.
- **Credit-card payment** records (`/v2/bill-payment-cc-charges`): the bill is created; paying it is not.
- **A web or phone screen.** The CLI is the first interface; the workflow module is
  written so a web app can call the same functions.
- **Live verification against the tenant.** All tests use a fake Striven. The first
  live run should be one receipt, watched, against a test vendor.
