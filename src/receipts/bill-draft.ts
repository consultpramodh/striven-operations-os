import { createHash } from "node:crypto";
import type { ReceiptsConfig } from "./config.js";
import { effectiveReceipt, toCents } from "./validate.js";
import type { ReceiptRecord } from "./types.js";

/**
 * The body for POST /v1/bills (Striven "Bill" schema, checked against the public
 * OpenAPI document on 2026-12-18). The write gate's allowlist limits the fields sent.
 * `Id` is never sent: that endpoint treats a body with an Id as a full update.
 */
export interface BillCreateBody {
  TxnDate: string;
  DueDate?: string;
  PaymentTerm?: { Id: number };
  Vendor: { Id: number };
  APGLAccount?: { Id: number };
  ReferenceNumber?: string;
  Memo: string;
  LineItems: Array<{
    GLAccount: { Id: number };
    Qty: 1;
    Cost: number;
    Description: string;
  }>;
}

const MARKER_PREFIX = "SOS-RCPT";

/** One key per receipt photo: the same photo can never become two bills. */
export function receiptIdempotencyKey(imageSha256: string): string {
  return createHash("sha256").update(`receipt-bill:v1:${imageSha256}`).digest("hex").slice(0, 20);
}

/** Text placed in the bill memo so a later search can prove the bill already exists. */
export function idempotencyMarker(key: string): string {
  return `[${MARKER_PREFIX} ${key}]`;
}

export class BillDraftError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BillDraftError";
  }
}

export function buildBillBody(record: ReceiptRecord, config: ReceiptsConfig): BillCreateBody {
  const receipt = effectiveReceipt(record.extraction, record.corrections);
  const vendor = record.vendorMatch?.vendor;
  const vendorResolved = record.vendorMatch?.status === "CONFIRMED" || record.vendorMatch?.status === "EXACT";

  if (!vendor || !vendorResolved) throw new BillDraftError("The Striven vendor is not confirmed.");
  if (receipt.receiptDate === null) throw new BillDraftError("The receipt date is missing.");
  if (receipt.total === null || receipt.total <= 0) throw new BillDraftError("The total is missing.");
  if (config.expenseGlAccountId === null) {
    throw new BillDraftError("expenseGlAccountId is not set in the receipts config.");
  }

  const txnDate = `${receipt.receiptDate}T00:00:00`;
  const key = receiptIdempotencyKey(record.image.sha256);
  // The printed store name stays on the bill even when the vendor is a catch-all alias.
  const store = receipt.vendorName?.trim();
  const label = `Receipt ${record.id}${store ? ` ${store}` : ""}${receipt.referenceNumber ? ` (#${receipt.referenceNumber})` : ""}`;
  const totalCents = toCents(receipt.total);

  const lines: BillCreateBody["LineItems"] = [];
  const taxCents = receipt.taxTotal === null ? 0 : toCents(receipt.taxTotal);
  if (config.taxGlAccountId !== null && taxCents > 0) {
    if (receipt.subtotal === null) throw new BillDraftError("The subtotal is needed to book tax separately.");
    const subtotalCents = totalCents - taxCents;
    if (Math.abs(subtotalCents - toCents(receipt.subtotal)) > 2) {
      throw new BillDraftError("Subtotal plus tax does not equal the total; correct the figures first.");
    }
    lines.push({ GLAccount: { Id: config.expenseGlAccountId }, Qty: 1, Cost: subtotalCents / 100, Description: label });
    lines.push({ GLAccount: { Id: config.taxGlAccountId }, Qty: 1, Cost: taxCents / 100, Description: `${label} sales tax` });
  } else {
    lines.push({ GLAccount: { Id: config.expenseGlAccountId }, Qty: 1, Cost: totalCents / 100, Description: label });
  }

  const body: BillCreateBody = {
    TxnDate: txnDate,
    Vendor: { Id: vendor.id },
    Memo: `${label}, submitted by ${record.submittedBy}. ${idempotencyMarker(key)}`,
    LineItems: lines,
  };
  if (config.paymentTermId !== null) body.PaymentTerm = { Id: config.paymentTermId };
  else body.DueDate = txnDate;
  if (config.apGlAccountId !== null) body.APGLAccount = { Id: config.apGlAccountId };
  if (receipt.referenceNumber) body.ReferenceNumber = receipt.referenceNumber;
  return body;
}
