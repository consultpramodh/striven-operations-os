# Striven Operations OS

API-native operations orchestration layer for Striven.

## Stage 0 — Read-only Tenant Discovery

The first milestone is a read-only Tenant Discovery Engine that:

- authenticates safely to Striven
- discovers Phase-1 entity capabilities
- captures configuration IDs and relationships
- discovers custom-field metadata where the API exposes it
- versions the live tenant schema
- produces a Tenant Manifest and readiness report
- performs **no business-record create/update/delete writes**

## Phase-1 entities

- Customers
- Contacts
- Sales Orders
- Tasks
- Customer Assets
- Employees
- Locations
- Items

## Architecture principles

- Striven remains the operational source of truth.
- Runtime uses direct API endpoints, not custom reports.
- Search before create.
- Never guess entity IDs or custom-field IDs.
- Fail closed on ambiguous mappings or breaking schema drift.
- One controlled write gate for all mutations.
- Every mutation will be auditable, idempotent, and verified.
- AI assists reasoning; deterministic code controls execution.
- Tenant-specific manifests and credentials are never committed.

## Current milestone

**Stage 0B:** verify read contracts and relationship evidence using a known customer/account record. In Striven Task Search, the field name `AccountID` refers to the customer/account record used by the query; this repo does not treat it as a tenant identifier.

Current verified surfaces include the officially documented `POST /v1/Tasks/Search` plus read-only Customer/Contact/Assignment endpoints previously exercised in the earlier live prototype. Remaining Phase-1 routes stay blocked until independently verified.

See `docs/V1_SCOPE.md`, `docs/ARCHITECTURE.md`, and `docs/API_EVIDENCE.md`.

## Stage 1 — Receipts to Striven bills

The first controlled write workflow: receipt photo → Claude reads it → checks and
vendor match → manager approval → `POST /v1/bills` through the single write gate.
Writes are off by default; `post` is a dry run until `SOS_WRITES_ENABLED=true` and
`SOS_WRITE_WORKFLOWS=receipts`. See `docs/RECEIPTS.md`.

## Stage 2 — Operations app

One web app for the office, the owner and technicians, on top of Striven:

- **Calls and leads**: paste a voicemail, call note, web form or email. It is read, summarised and matched to a Striven customer by phone, then becomes a service task or a quote opportunity. Gas smell, CO alarms and other safety concerns are never booked as normal visits.
- **Dispatch**: the day's jobs by technician; give a job to a technician and set its start time.
- **Field**: a phone-sized view of each technician's day, checklist and completion, which keeps working offline and sends when back online.
- **Price lists**: upload a supplier CSV, compare costs with Striven items, approve, then apply. Large changes are held for review.
- **Receipts**: the Stage 1 workflow, in the same app.
- **Owner**: receivables aging and technician workload.

Every Striven change goes through the write gate and is off until switched on. Start with `npm run ops:server`; setup, users, roles and switches are in `docs/OPERATIONS.md`.
