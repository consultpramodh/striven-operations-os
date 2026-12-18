# Deploying on Render

`render.yaml` describes one web service: the app's Docker image, HTTPS on a `*.onrender.com` address, and a 1 GB disk at `/data` for leads, records, receipt photos and users. Writes to Striven start switched off.

Cost: a paid Starter instance plus the disk; see Render's pricing page for current rates. The free instance cannot hold a disk and loses every file on restart, so it is not usable here. Region is Ohio; change `region` before the first deploy if you prefer another.

## 1. Create the service

1. Sign in to [Render](https://dashboard.render.com) and connect GitHub with access to `consultpramodh/striven-operations-os`.
2. **New > Blueprint**, pick the repository, and Render reads `render.yaml`.
3. Fill in the values it asks for:
   - `STRIVEN_CLIENT_ID`, `STRIVEN_CLIENT_SECRET`: the same Striven API credentials the GitHub Actions secrets use.
   - `ANTHROPIC_API_KEY`: for reading calls and receipt photos.
   - `ALERT_WEBHOOK_URL`: the Google Chat webhook for gas/CO calls and failed Striven changes. How to make one is in `docs/OPERATIONS.md` under "Google Chat". It can be added later; then use **Send test alert** on the People screen.
   `SOS_APP_SECRET` is generated for you.
4. Before the first deploy finishes, open the service's **Environment > Secret Files** and add three files, with these exact names, from the prepared copies (kept out of Git):
   - `ops.config.json`
   - `receipts.config.json`
   - `users.json` (the first owner)
5. Deploy. The service is healthy when `https://<service>.onrender.com/healthz` answers `{"ok":true}`.

## 2. First sign-in

Sign in as the owner with the temporary PIN, open **People**, and set a new PIN straight away. Add the office staff and technicians there; a technician needs their Striven employee ID.

`users.json` is only copied when the disk has no users yet. After that the People screen owns the list, and changing the Secret File does nothing. `ops.config.json` and `receipts.config.json` are copied on every start, so edit those Secret Files and redeploy to change the config.

## 3. Switch on writes, one workflow at a time

In **Environment**, set `SOS_WRITES_ENABLED=true` and `SOS_WRITE_WORKFLOWS=dispatch`, save, and let Render redeploy. Check the first bookings in Striven, then add `leads`, then `field`, `receipts` and `pricelists`.

## Notes

- Keep `numInstances: 1`. The app keeps its records on the disk, which only one instance can use.
- The service deploys from the `claude/relaxed-ptolemy-zqhawe` branch. Once the work is merged, change `branch` to `main`.
- Render snapshots the disk daily. For a copy you hold yourself, run `scripts/backup.sh` against `/data` from the service's shell, or ask for a scheduled off-site backup job.
- Render has no Canadian region, so the app's data (leads, receipt photos, records) is stored in the US. If that matters for your customers' data, use the self-hosted setup in `docs/OPERATIONS.md` on a Canadian server instead.
