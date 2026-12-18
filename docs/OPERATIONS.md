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
   | `openTaskStatusIds` | Task statuses that count as open, such as Open and On Hold. Striven then filters the board's search, so no open job is missed however many finished tasks there are. Without it, the board reads newest first and warns if the list is cut short. |
   | `serviceTaskTypeId` | Task type for a new service call created from a lead. |
   | `quoteOpportunityTypeId` | Opportunity type for a new quote request. |
   | `jobsPerTechPerDay` | Daily capacity shown on the board (default 4). |
   | `pricing.rule` | `keep-margin` keeps each item's current margin, `markup` applies `markupPercent` to cost, `cost-only` changes cost and leaves the sell price. |
   | `priceChangeReviewPercent` | Cost changes bigger than this are held for review (default 15). |

4. Add the first owner from the command line. After that, the owner manages everyone on the **People** screen. PINs are 6 to 12 digits and are stored hashed in `tenant-manifest/users.json` (mode 0600, never committed):

   ```bash
   npm run ops:user -- add "Owner name" owner --pin 123456
   npm run ops:user -- add "Marc" tech --pin 654321 --employee 123
   npm run ops:user -- list
   ```

   The command line and the People screen both edit the same file. If you use the command line while the server is running, restart the server.

5. Try it on one computer: `npm run ops:server`, then open `http://127.0.0.1:8787`.

## Host it for the team

Technicians' phones need an HTTPS address. `deploy/` runs the app and [Caddy](https://caddyserver.com), which gets and renews the certificate automatically.

1. On a small Linux server with Docker, point a DNS name (for example `ops.yourdomain.ca`) at it and open ports 80 and 443.
2. Copy `.env.example` to `deploy/.env`, fill it in, and set `OPS_DOMAIN` to that name.
3. Put the private files in `deploy/data/tenant-manifest/`: `users.json`, `ops.config.json` and `receipts.config.json`.
4. `cd deploy && docker compose up -d`. The app keeps its data in `deploy/data/`. `/healthz` answers `{"ok":true}` for uptime monitoring.

The sign-in cookie is marked Secure whenever the app is not on localhost, so it only works over HTTPS.

### On Render instead

`render.yaml` deploys the same image to Render with HTTPS and a persistent disk. The steps are in `docs/RENDER.md`.

## Backups

`scripts/backup.sh` makes an encrypted copy of `deploy/data/`: leads, price runs, the field and audit records, receipt photos, users and config. Striven is the system of record and is not copied.

1. Make a backup key pair on a computer you trust, and keep the private key off the server:
   ```bash
   openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -out backup-key.pem
   openssl pkey -in backup-key.pem -pubout -out backup-key.pub.pem
   ```
2. Copy only `backup-key.pub.pem` to the server, and run the backup daily from cron:
   ```
   15 2 * * * cd /srv/cf-ops && BACKUP_PUBLIC_KEY=/srv/cf-ops/backup-key.pub.pem BACKUP_DIR=/srv/backups scripts/backup.sh
   ```
3. Copy `/srv/backups` somewhere off the server as well. Backups older than 30 days are removed (`KEEP_DAYS`).
4. To restore: `scripts/restore.sh cf-ops-<date>.tar backup-key.pem restored-data`. It always writes to a new folder, never over live data.

## Alerts and problems

Set `ALERT_WEBHOOK_URL` to an incoming-webhook URL. Google Chat is the expected choice; Slack and Microsoft Teams workflows accept the same message.

### Google Chat

1. In Google Chat on the web, create a space for alerts, for example "CF Ops Alerts", and add the people who should be told: the owner, the office, and whoever is on call.
2. Open the space's name at the top, choose **Apps & integrations**, then **Webhooks** (on some accounts: **Add webhooks**).
3. Name it "Operations app", save, and copy the URL. It starts with `https://chat.googleapis.com/v1/spaces/`.
4. Put that URL in `ALERT_WEBHOOK_URL` (on Render: **Environment**, then save to redeploy).
5. Sign in as the owner, open **People**, and press **Send test alert**. The message should appear in the space within seconds.
6. Each member should set the space's notifications to **All messages** on their phone, so a gas or CO call is not missed.

If there is no Webhooks option, a Google Workspace administrator has to allow incoming webhooks for Google Chat in the Admin console. Treat the URL like a password: anyone who has it can post into the space. If it leaks, delete the webhook in the space and make a new one.

Links in alerts point to the app's address: `APP_URL`, or on Render the address Render provides.

The app posts:

- as soon as a call is read as a gas smell, CO alarm or fire risk, with the caller's name and number;
- whenever a Striven change is refused, unclear or blocked.

The same Striven problems show under **Needs you** on the Today screen until someone marks each one dealt with and says what they did. An unclear result means: check Striven before trying again.

## Roles

| Role | Sees |
| --- | --- |
| `owner` | Everything, and is the only role that can approve and apply price changes. |
| `office` | Today, calls, dispatch, price lists (compare only), receipts including approval and posting. |
| `tech` | Their own jobs and checklists, and snapping receipts. Requires `--employee`. |

Five wrong PINs lock a name for 15 minutes, and a restart does not clear the lockout. Sessions last 12 hours. Removing someone, or changing their PIN or role, signs them out straight away. The app always keeps at least one owner.

A technician cannot sign out while the phone still holds changes that have not been sent.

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
