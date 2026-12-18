import { readFile } from "node:fs/promises";

/**
 * Per-company settings for the receipts workflow. The real file holds Striven
 * IDs for this tenant, so it lives in tenant-manifest/ (git-ignored).
 * config/receipts.config.example.json shows the shape.
 */
export interface ReceiptsConfig {
  /** Currency the company books bills in. Receipts in another currency go to review. */
  currency: string;
  /** Striven GL account (expense) each receipt is booked to. Required to post. */
  expenseGlAccountId: number | null;
  /**
   * Optional Striven GL account for recoverable sales tax (GST/HST input tax credits).
   * When set, tax is booked on its own line; when null, the full total goes to the expense account.
   */
  taxGlAccountId: number | null;
  /** Accounts Payable account; Striven requires it only when there is more than one AP account. */
  apGlAccountId: number | null;
  /** Striven payment term. When null, the bill is due on the receipt date (already paid at the store). */
  paymentTermId: number | null;
  /** Receipts older than this many days are flagged for review. */
  maxReceiptAgeDays: number;
  /** Receipts above this total are flagged for review. */
  reviewAboveAmount: number;
  /** Allow the person who submitted a receipt to approve it. Off by default (separation of duties). */
  allowSelfApproval: boolean;
  /** Printed store name (any case) -> Striven vendor ID, confirmed by a person. */
  vendorAliases: Record<string, number>;
}

export const DEFAULT_RECEIPTS_CONFIG: ReceiptsConfig = {
  currency: "CAD",
  expenseGlAccountId: null,
  taxGlAccountId: null,
  apGlAccountId: null,
  paymentTermId: null,
  maxReceiptAgeDays: 90,
  reviewAboveAmount: 1000,
  allowSelfApproval: false,
  vendorAliases: {},
};

function optionalId(value: unknown, name: string): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new Error(`receipts config: ${name} must be a positive integer Striven ID or null`);
  }
  return value;
}

export function parseReceiptsConfig(raw: unknown): ReceiptsConfig {
  if (typeof raw !== "object" || raw === null) throw new Error("receipts config must be a JSON object");
  const input = raw as Record<string, unknown>;
  const merged = { ...DEFAULT_RECEIPTS_CONFIG };

  if (input.currency !== undefined) {
    if (typeof input.currency !== "string" || !/^[A-Z]{3}$/.test(input.currency)) {
      throw new Error("receipts config: currency must be a 3-letter ISO code");
    }
    merged.currency = input.currency;
  }
  merged.expenseGlAccountId = optionalId(input.expenseGlAccountId, "expenseGlAccountId");
  merged.taxGlAccountId = optionalId(input.taxGlAccountId, "taxGlAccountId");
  merged.apGlAccountId = optionalId(input.apGlAccountId, "apGlAccountId");
  merged.paymentTermId = optionalId(input.paymentTermId, "paymentTermId");

  for (const key of ["maxReceiptAgeDays", "reviewAboveAmount"] as const) {
    const value = input[key];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
      throw new Error(`receipts config: ${key} must be a positive number`);
    }
    merged[key] = value;
  }
  if (input.allowSelfApproval !== undefined) {
    if (typeof input.allowSelfApproval !== "boolean") {
      throw new Error("receipts config: allowSelfApproval must be true or false");
    }
    merged.allowSelfApproval = input.allowSelfApproval;
  }
  if (input.vendorAliases !== undefined) {
    if (typeof input.vendorAliases !== "object" || input.vendorAliases === null) {
      throw new Error("receipts config: vendorAliases must be an object");
    }
    const aliases: Record<string, number> = {};
    for (const [alias, id] of Object.entries(input.vendorAliases)) {
      const vendorId = optionalId(id, `vendorAliases["${alias}"]`);
      if (vendorId === null) throw new Error(`receipts config: vendorAliases["${alias}"] needs a vendor ID`);
      aliases[alias] = vendorId;
    }
    merged.vendorAliases = aliases;
  }
  return merged;
}

export async function loadReceiptsConfig(path: string): Promise<ReceiptsConfig> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return { ...DEFAULT_RECEIPTS_CONFIG };
  }
  return parseReceiptsConfig(JSON.parse(text));
}
