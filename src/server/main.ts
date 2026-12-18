import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../config/env.js";
import { FieldLedger } from "../field/jobs.js";
import { ClaudeLeadExtractor } from "../leads/extract.js";
import type { LeadRecord } from "../leads/types.js";
import { loadOpsConfig } from "../ops/config.js";
import { notifierFromEnv, openLink } from "../ops/notify.js";
import { explain, ProblemInbox } from "../ops/problems.js";
import { JsonStore } from "../ops/store.js";
import type { PriceRun } from "../pricelists/pricelist.js";
import { loadReceiptsConfig } from "../receipts/config.js";
import { ClaudeReceiptExtractor } from "../receipts/extract.js";
import { ReceiptStore } from "../receipts/store.js";
import { createStrivenRuntime } from "../striven/runtime.js";
import { switchesFromEnv } from "../striven/write-gate.js";
import { createApp } from "./app.js";
import { Sessions, UserDirectory } from "./auth.js";

async function main(): Promise<void> {
  if (existsSync(".env.local")) process.loadEnvFile(".env.local");
  const app = loadConfig();
  const dataDir = resolve(process.env.OPS_DATA_DIR ?? "ops-data");
  const usersPath = process.env.OPS_USERS ?? "tenant-manifest/users.json";
  const secret = process.env.SOS_APP_SECRET ?? "";
  const host = process.env.HOST ?? "127.0.0.1";
  const port = Number(process.env.PORT ?? 8787);

  const users = await UserDirectory.load(usersPath).catch((error: unknown) => {
    throw new Error(`Could not read ${usersPath}: ${error instanceof Error ? error.message : String(error)}. Add users with npm run ops:user.`);
  });
  const runtime = createStrivenRuntime(app, dataDir);
  const notifier = notifierFromEnv();
  runtime.ledger.onProblem((entry) => {
    void notifier.send(`*Striven change needs a look* (${entry.workflow})\n${explain(entry)}\n${openLink("today", "Open Problems")}`);
  });
  const handler = createApp({
    users,
    sessions: new Sessions(secret, join(dataDir, "sign-in-lockouts.json")),
    notifier,
    problems: new ProblemInbox(runtime.ledger.path, join(dataDir, "problems-acknowledged.jsonl")),
    reader: runtime.reader,
    gate: runtime.gate,
    switches: switchesFromEnv(),
    ops: await loadOpsConfig(),
    receiptsConfig: await loadReceiptsConfig(process.env.RECEIPTS_CONFIG ?? "tenant-manifest/receipts.config.json"),
    leads: new JsonStore<LeadRecord>(join(dataDir, "leads"), "L"),
    prices: new JsonStore<PriceRun>(join(dataDir, "price-runs"), "P"),
    receipts: new ReceiptStore(process.env.RECEIPTS_DATA_DIR ?? "receipts-data"),
    fieldLedger: new FieldLedger(join(dataDir, "field-ledger.jsonl")),
    leadExtractor: new ClaudeLeadExtractor(),
    receiptExtractor: new ClaudeReceiptExtractor(process.env.RECEIPTS_MODEL ? { model: process.env.RECEIPTS_MODEL } : {}),
    webDir: fileURLToPath(new URL("../../web/", import.meta.url)),
    secureCookie: process.env.SOS_SECURE_COOKIE !== "false" && host !== "127.0.0.1" && host !== "localhost",
  });
  createServer((req, res) => void handler(req, res)).listen(port, host, () => {
    const s = switchesFromEnv();
    console.log(`Classic Fireplace Operations on http://${host}:${port}`);
    console.log(s.writesEnabled ? `Striven writes ON for: ${[...s.enabledWorkflows].join(", ") || "none"}` : "Striven writes OFF (dry run).");
  });
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
