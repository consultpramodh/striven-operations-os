import type { ReceiptsConfig } from "./config.js";
import type { ReceiptExtraction } from "./extraction-schema.js";
import type { EffectiveReceipt, ManagerCorrections, ReceiptIssue, VendorMatch } from "./types.js";

export function toCents(amount: number): number {
  return Math.round(amount * 100);
}

/** Manager corrections win over what the model read. */
export function effectiveReceipt(
  extraction: ReceiptExtraction | undefined,
  corrections: ManagerCorrections,
): EffectiveReceipt {
  return {
    vendorName: extraction?.vendor_name ?? null,
    receiptDate: corrections.receiptDate ?? extraction?.receipt_date ?? null,
    referenceNumber: corrections.referenceNumber ?? extraction?.reference_number ?? null,
    currency: extraction?.currency ?? null,
    subtotal: corrections.subtotal ?? extraction?.subtotal ?? null,
    taxTotal: corrections.taxTotal ?? extraction?.tax_total ?? null,
    total: corrections.total ?? extraction?.total ?? null,
  };
}

function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function daysBetween(fromIso: string, toIso: string): number {
  return Math.round((Date.parse(`${toIso}T00:00:00Z`) - Date.parse(`${fromIso}T00:00:00Z`)) / 86_400_000);
}

/**
 * Deterministic checks. "block" issues stop approval until a manager fixes them;
 * "review" issues are shown to the manager but do not stop approval.
 */
export function checkReceipt(input: {
  extraction: ReceiptExtraction | undefined;
  corrections: ManagerCorrections;
  vendorMatch: VendorMatch | undefined;
  config: ReceiptsConfig;
  today: string;
}): ReceiptIssue[] {
  const { extraction, corrections, vendorMatch, config, today } = input;
  const issues: ReceiptIssue[] = [];
  const add = (code: string, severity: ReceiptIssue["severity"], message: string) =>
    issues.push({ code, severity, message });

  if (!extraction) {
    add("NOT_EXTRACTED", "block", "The receipt has not been read yet.");
    return issues;
  }
  if (!extraction.is_receipt) add("NOT_A_RECEIPT", "block", "The image does not look like a receipt.");
  if (!extraction.legible) add("ILLEGIBLE", "block", "The photo is not readable. Ask for a clearer photo.");

  const receipt = effectiveReceipt(extraction, corrections);

  if (receipt.total === null) {
    add("MISSING_TOTAL", "block", "No total could be read. Enter it by hand.");
  } else if (receipt.total <= 0) {
    add("NON_POSITIVE_TOTAL", "block", "The total is zero or negative (refund?). Handle refunds in Striven.");
  } else if (receipt.total > config.reviewAboveAmount) {
    add("LARGE_AMOUNT", "review", `Total is above the ${config.reviewAboveAmount} review threshold.`);
  }

  if (receipt.receiptDate === null) {
    add("MISSING_DATE", "block", "No receipt date could be read. Enter it by hand.");
  } else if (!isIsoDate(receipt.receiptDate)) {
    add("BAD_DATE", "block", `Receipt date "${receipt.receiptDate}" is not a valid YYYY-MM-DD date.`);
  } else {
    const age = daysBetween(receipt.receiptDate, today);
    if (age < 0) add("FUTURE_DATE", "block", "The receipt date is in the future.");
    else if (age > config.maxReceiptAgeDays) {
      add("OLD_RECEIPT", "review", `The receipt is ${age} days old.`);
    }
  }

  if (receipt.subtotal !== null && receipt.taxTotal !== null && receipt.total !== null) {
    const diff = Math.abs(toCents(receipt.subtotal) + toCents(receipt.taxTotal) - toCents(receipt.total));
    if (diff > 2) {
      add("TOTAL_MISMATCH", "review", "Subtotal plus tax does not equal the total.");
    }
  }
  if (config.taxGlAccountId !== null && receipt.taxTotal !== null && receipt.subtotal === null) {
    add("MISSING_SUBTOTAL", "block", "Tax is booked separately, so the subtotal is needed. Enter it by hand.");
  }

  if (receipt.currency !== null && receipt.currency.toUpperCase() !== config.currency) {
    add("FOREIGN_CURRENCY", "review", `Receipt currency ${receipt.currency} is not ${config.currency}.`);
  }

  if (!vendorMatch || (vendorMatch.status !== "CONFIRMED" && vendorMatch.status !== "EXACT")) {
    add("VENDOR_UNRESOLVED", "block", "The Striven vendor is not confirmed. Pick the vendor.");
  }

  if (extraction.notes) add("EXTRACTION_NOTE", "review", extraction.notes);
  return issues;
}

export function hasBlockingIssue(issues: readonly ReceiptIssue[]): boolean {
  return issues.some((issue) => issue.severity === "block");
}
