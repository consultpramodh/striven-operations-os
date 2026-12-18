import { parseArgs } from "node:util";
import { loadConfig } from "../config/env.js";
import { StrivenTokenManager } from "../striven/auth.js";
import { PascalCaseReader } from "../striven/casing.js";
import { StrivenReadOnlyClient } from "../striven/client.js";
import { ApiMeter } from "../striven/metrics.js";
import { AuditLedger, StrivenWriteGate, switchesFromEnv } from "../striven/write-gate.js";
import { BillDraftError, buildBillBody } from "./bill-draft.js";
import { loadReceiptsConfig } from "./config.js";
import { ClaudeReceiptExtractor } from "./extract.js";
import { ReceiptStore } from "./store.js";
import type { ManagerCorrections, ReceiptRecord } from "./types.js";
import { effectiveReceipt } from "./validate.js";
import {
  approveReceipt,
  confirmVendor,
  correctReceipt,
  postReceipt,
  rejectReceipt,
  resolveAmbiguous,
  submitReceipt,
  WorkflowError,
} from "./workflow.js";

const USAGE = `Receipts to Striven bills

  npm run receipts -- submit <photo> --by "Name" [--note "text"]
  npm run receipts -- queue
  npm run receipts -- show <id>
  npm run receipts -- vendor <id> <striven-vendor-id> --by "Manager"
  npm run receipts -- correct <id> --by "Manager" --reason "why" [--total N] [--subtotal N] [--tax N] [--date YYYY-MM-DD] [--ref TEXT]
  npm run receipts -- approve <id> --by "Manager"
  npm run receipts -- reject <id> --by "Manager" --reason "why"
  npm run receipts -- post <id> --by "Manager" [--not-duplicate-of 123,456]
  npm run receipts -- resolve <id> --by "Manager" (--bill <striven-bill-id> | --not-created)

Posting is a dry run (prints the bill, writes nothing) unless
SOS_WRITES_ENABLED=true and SOS_WRITE_WORKFLOWS includes "receipts".`;

function money(value: number | null): string {
  return value === null ? "?" : value.toFixed(2);
}

function summary(record: ReceiptRecord): string {
  const receipt = effectiveReceipt(record.extraction, record.corrections);
  const vendor = record.vendorMatch?.vendor?.name ?? receipt.vendorName ?? "?";
  return `${record.id}  ${record.state.padEnd(12)}  ${(receipt.receiptDate ?? "?").padEnd(10)}  ${money(receipt.total).padStart(10)}  ${vendor}`;
}

function details(record: ReceiptRecord): string {
  const receipt = effectiveReceipt(record.extraction, record.corrections);
  const lines = [
    summary(record),
    `  submitted by ${record.submittedBy} at ${record.submittedAt}${record.note ? ` (${record.note})` : ""}`,
    `  photo: ${record.image.storedPath}`,
    `  printed vendor: ${receipt.vendorName ?? "?"}   reference: ${receipt.referenceNumber ?? "-"}   currency: ${receipt.currency ?? "-"}`,
    `  subtotal ${money(receipt.subtotal)}   tax ${money(receipt.taxTotal)}   total ${money(receipt.total)}`,
  ];
  const match = record.vendorMatch;
  if (match) {
    lines.push(`  Striven vendor: ${match.status}${match.vendor ? ` -> ${match.vendor.name} (${match.vendor.id})` : ""}`);
    for (const candidate of match.candidates) lines.push(`    candidate ${candidate.id}: ${candidate.name}`);
  }
  for (const issue of record.issues) lines.push(`  [${issue.severity}] ${issue.code}: ${issue.message}`);
  if (record.approval) lines.push(`  approved by ${record.approval.by} at ${record.approval.at}`);
  if (record.posting) {
    lines.push(
      `  posting: ${record.posting.outcome}${record.posting.billId ? ` bill ${record.posting.billId}` : ""}${record.posting.detail ? ` - ${record.posting.detail}` : ""}`,
    );
  }
  for (const entry of record.history) {
    lines.push(`  ${entry.at}  ${entry.by}: ${entry.from ?? "-"} -> ${entry.to}${entry.note ? ` (${entry.note})` : ""}`);
  }
  return lines.join("\n");
}

function requireText(value: string | undefined, flag: string): string {
  if (!value?.trim()) throw new WorkflowError(`--${flag} is required`);
  return value.trim();
}

function parseAmount(value: string | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined;
  if (!/^\d+(\.\d{1,2})?$/.test(value)) throw new WorkflowError(`--${flag} must be an amount like 123.45`);
  return Number(value);
}

function parsePositiveInt(value: string | undefined, label: string): number {
  if (!value || !/^\d+$/.test(value) || Number(value) <= 0) throw new WorkflowError(`${label} must be a positive whole number`);
  return Number(value);
}

async function main(): Promise<void> {
  try {
    process.loadEnvFile(".env.local");
  } catch {
    // No local env file: rely on the environment.
  }

  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      by: { type: "string" },
      note: { type: "string" },
      reason: { type: "string" },
      total: { type: "string" },
      subtotal: { type: "string" },
      tax: { type: "string" },
      date: { type: "string" },
      ref: { type: "string" },
      bill: { type: "string" },
      "not-created": { type: "boolean" },
      "not-duplicate-of": { type: "string" },
    },
  });
  const [command, ...args] = positionals;
  if (!command || command === "help") {
    console.log(USAGE);
    return;
  }

  const store = new ReceiptStore(process.env.RECEIPTS_DATA_DIR?.trim() || "receipts-data");
  const config = await loadReceiptsConfig(
    process.env.RECEIPTS_CONFIG?.trim() || "tenant-manifest/receipts.config.json",
  );

  if (command === "queue") {
    const records = await store.list();
    if (records.length === 0) console.log("No receipts yet.");
    for (const record of records) console.log(summary(record));
    return;
  }
  if (command === "show") {
    const record = await store.get(args[0] ?? "");
    console.log(details(record));
    if (record.state === "READY" || record.state === "APPROVED" || record.state === "NEEDS_REVIEW") {
      try {
        console.log(`\nBill that would be sent:\n${JSON.stringify(buildBillBody(record, config), null, 2)}`);
      } catch (error) {
        if (!(error instanceof BillDraftError)) throw error;
        console.log(`\nNo bill yet: ${error.message}`);
      }
    }
    return;
  }
  if (command === "approve" || command === "reject") {
    const record = await store.get(args[0] ?? "");
    const by = requireText(values.by, "by");
    if (command === "approve") await approveReceipt(record, by, { store, config });
    else await rejectReceipt(record, by, requireText(values.reason, "reason"), { store });
    console.log(details(record));
    return;
  }
  if (command === "correct") {
    const record = await store.get(args[0] ?? "");
    const corrections: ManagerCorrections = {};
    const total = parseAmount(values.total, "total");
    const subtotal = parseAmount(values.subtotal, "subtotal");
    const tax = parseAmount(values.tax, "tax");
    if (total !== undefined) corrections.total = total;
    if (subtotal !== undefined) corrections.subtotal = subtotal;
    if (tax !== undefined) corrections.taxTotal = tax;
    if (values.date !== undefined) corrections.receiptDate = values.date;
    if (values.ref !== undefined) corrections.referenceNumber = values.ref;
    if (Object.keys(corrections).length === 0) throw new WorkflowError("Nothing to correct.");
    await correctReceipt(record, corrections, requireText(values.by, "by"), requireText(values.reason, "reason"), {
      store,
      config,
    });
    console.log(details(record));
    return;
  }

  // Everything below talks to Striven.
  const app = loadConfig();
  const meter = new ApiMeter();
  const tokens = new StrivenTokenManager(app.strivenBaseUrl, app.strivenClientId, app.strivenClientSecret);
  const reader = new PascalCaseReader(new StrivenReadOnlyClient(app.strivenBaseUrl, tokens, meter));

  if (command === "submit") {
    const record = await submitReceipt({
      imagePath: args[0] ?? "",
      submittedBy: requireText(values.by, "by"),
      ...(values.note ? { note: values.note } : {}),
      store,
      extractor: new ClaudeReceiptExtractor(process.env.RECEIPTS_MODEL ? { model: process.env.RECEIPTS_MODEL } : {}),
      reader,
      config,
    });
    console.log(details(record));
  } else if (command === "vendor") {
    const record = await store.get(args[0] ?? "");
    await confirmVendor(record, parsePositiveInt(args[1], "Striven vendor ID"), requireText(values.by, "by"), {
      store,
      config,
      reader,
    });
    console.log(details(record));
  } else if (command === "post") {
    const record = await store.get(args[0] ?? "");
    const gate = new StrivenWriteGate(app.strivenBaseUrl, tokens, meter, switchesFromEnv(), new AuditLedger(store.ledgerPath()));
    const notDuplicateOf = (values["not-duplicate-of"] ?? "")
      .split(",")
      .filter(Boolean)
      .map((id) => parsePositiveInt(id.trim(), "--not-duplicate-of"));
    const outcome = await postReceipt(record, requireText(values.by, "by"), {
      store,
      config,
      reader,
      gate,
      confirmNotDuplicateOf: notDuplicateOf,
    });
    if (outcome.kind === "DRY_RUN") {
      console.log(`Dry run (${outcome.reason}). This bill would be created:\n${JSON.stringify(outcome.body, null, 2)}`);
    } else {
      console.log(details(record));
    }
  } else if (command === "resolve") {
    const record = await store.get(args[0] ?? "");
    const finding = values["not-created"]
      ? ({ notCreated: true } as const)
      : { billId: parsePositiveInt(values.bill, "--bill") };
    await resolveAmbiguous(record, requireText(values.by, "by"), finding, { store, reader });
    console.log(details(record));
  } else {
    console.log(USAGE);
    process.exitCode = 1;
  }
  console.error(`Striven API calls this run: ${JSON.stringify(meter.summary())}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
