/**
 * Live, read-only readiness check for the receipts workflow.
 *
 * Answers: can these credentials read everything the receipts workflow reads, do the
 * responses carry the fields the workflow depends on, and which GL accounts and vendors
 * exist to fill in tenant-manifest/receipts.config.json?
 *
 * It never writes to Striven: it uses StrivenReadOnlyClient, which only allows GET and
 * POST to .../search. The full findings (names, IDs) go to a JSON file; stdout gets only
 * check names, pass/fail and HTTP status, because CI logs for this repo are public.
 */
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { loadConfig } from "../config/env.js";
import { StrivenTokenManager } from "../striven/auth.js";
import { PascalCaseReader, searchRows, type StrivenReadApi } from "../striven/casing.js";
import { StrivenReadOnlyClient } from "../striven/client.js";
import { StrivenHttpError } from "../striven/errors.js";
import { ApiMeter } from "../striven/metrics.js";
import { loadReceiptsConfig } from "./config.js";

interface Check {
  name: string;
  ok: boolean;
  critical: boolean;
  status?: number;
  note?: string;
}

interface GlAccount {
  id: number;
  name: string;
  extendedName?: string;
  number?: string;
  typeId?: number;
  typeName?: string;
  active?: boolean;
}

interface Named {
  id: number;
  name: string;
}

const PAGE_SIZE = 100;
const MAX_PAGES = 20;

export function errorStatus(error: unknown): number | undefined {
  return error instanceof StrivenHttpError ? error.status : undefined;
}

export async function allPages<T>(reader: StrivenReadApi, path: string, filter: Record<string, unknown>, what: string): Promise<{ rows: T[]; truncated: boolean }> {
  const rows: T[] = [];
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const result = await reader.search<unknown>(path, { ...filter, PageIndex: page, PageSize: PAGE_SIZE });
    const { rows: data, totalCount } = searchRows<T>(result, what);
    rows.push(...data);
    if (data.length < PAGE_SIZE || rows.length >= (totalCount ?? Number.POSITIVE_INFINITY)) {
      return { rows, truncated: false };
    }
  }
  return { rows, truncated: true };
}

export function hasKeys(row: unknown, keys: string[]): string[] {
  const object = (row ?? {}) as Record<string, unknown>;
  return keys.filter((key) => !(key in object));
}

function classify(account: GlAccount): "expense" | "cogs" | "payable" | "tax" | "other" {
  const type = (account.typeName ?? "").toLowerCase();
  const name = `${account.name} ${account.extendedName ?? ""}`.toLowerCase();
  if (type.includes("payable")) return "payable";
  if (/\b(gst|hst|pst|qst|itc|sales tax|input tax)\b/.test(name)) return "tax";
  if (type.includes("cost of")) return "cogs";
  if (type.includes("expense")) return "expense";
  return "other";
}

export async function runReadiness(reader: StrivenReadApi): Promise<{ checks: Check[]; report: Record<string, unknown> }> {
  const checks: Check[] = [];
  const report: Record<string, unknown> = { generatedAt: new Date().toISOString() };

  async function check<T>(name: string, critical: boolean, fn: () => Promise<{ value: T; note?: string | undefined; ok?: boolean }>): Promise<T | undefined> {
    try {
      const { value, note, ok } = await fn();
      checks.push({ name, ok: ok ?? true, critical, ...(note ? { note } : {}) });
      return value;
    } catch (error) {
      const status = errorStatus(error);
      checks.push({
        name,
        ok: false,
        critical,
        ...(status === undefined ? {} : { status }),
        note: status === undefined ? "request failed (shape or network)" : "Striven refused",
      });
      report[`error:${name}`] = error instanceof Error ? error.message : String(error);
      return undefined;
    }
  }

  // Vendors: the matcher searches by name and reads Id/Name.
  const vendors = await check("vendors/search readable", true, async () => {
    const { rows, truncated } = await allPages<{ Id?: number; Name?: string; Status?: unknown }>(reader, "/v1/vendors/search", {}, "vendor search");
    const missing = rows[0] ? hasKeys(rows[0], ["Id", "Name"]) : [];
    const list: Named[] = rows
      .filter((row): row is { Id: number; Name: string } => typeof row.Id === "number" && typeof row.Name === "string")
      .map((row) => ({ id: row.Id, name: row.Name }));
    report.vendorsTruncated = truncated;
    return { value: list, ok: missing.length === 0, note: missing.length ? `missing fields: ${missing.join(", ")}` : undefined };
  });
  if (vendors) report.vendors = vendors.sort((a, b) => a.name.localeCompare(b.name));

  // Bills search: the duplicate check filters by vendor and date and reads Memo/TotalAmount.
  const firstBill = await check("bills/search readable with Memo and TotalAmount", true, async () => {
    const result = await reader.search<unknown>("/v1/bills/search", { PageIndex: 0, PageSize: 1 });
    const { rows } = searchRows<Record<string, unknown>>(result, "bill search");
    const row = rows[0];
    if (!row) return { value: undefined, note: "no bills to inspect; fields unconfirmed" };
    const missing = hasKeys(row, ["Id", "Memo", "TotalAmount", "Vendor", "DateCreated"]);
    return { value: row, ok: missing.length === 0, note: missing.length ? `missing fields: ${missing.join(", ")}` : undefined };
  });

  // Bill detail: post-write verification reads BillTotal, Memo, TxnDate, Vendor.Id.
  const billId = typeof firstBill?.Id === "number" ? firstBill.Id : undefined;
  if (billId !== undefined) {
    await check("bills/{id} readable with verification fields", true, async () => {
      const bill = await reader.get<Record<string, unknown>>(`/v1/bills/${billId}`);
      const missing = hasKeys(bill, ["BillTotal", "Memo", "TxnDate", "Vendor"]);
      const vendorId = (bill.Vendor as { Id?: unknown } | undefined)?.Id;
      if (typeof vendorId !== "number") missing.push("Vendor.Id");
      return { value: undefined, ok: missing.length === 0, note: missing.length ? `missing fields: ${missing.join(", ")}` : undefined };
    });
  } else {
    checks.push({ name: "bills/{id} readable with verification fields", ok: false, critical: true, note: "skipped: no bill ID to read" });
  }

  // GL accounts: needed for expenseGlAccountId, taxGlAccountId, apGlAccountId.
  const gl = await check("gl-accounts/search readable", true, async () => {
    const { rows, truncated } = await allPages<Record<string, unknown>>(reader, "/v1/gl-accounts/search", { Active: true }, "GL account search");
    report.glAccountsTruncated = truncated;
    const accounts: GlAccount[] = rows
      .filter((row) => typeof row.Id === "number")
      .map((row) => {
        const type = row.AccountType as { Id?: number; Name?: string } | undefined;
        return {
          id: row.Id as number,
          name: String(row.AccountName ?? ""),
          ...(row.AccountExtendedName ? { extendedName: String(row.AccountExtendedName) } : {}),
          ...(row.AccountNumber ? { number: String(row.AccountNumber) } : {}),
          ...(typeof type?.Id === "number" ? { typeId: type.Id } : {}),
          ...(type?.Name ? { typeName: type.Name } : {}),
          ...(typeof row.Active === "boolean" ? { active: row.Active } : {}),
        };
      });
    return { value: accounts };
  });
  if (gl) {
    const grouped: Record<string, GlAccount[]> = { expense: [], cogs: [], payable: [], tax: [], other: [] };
    for (const account of gl) grouped[classify(account)]?.push(account);
    report.glAccounts = grouped;
    checks.push({ name: "an expense or COGS account exists", ok: (grouped.expense?.length ?? 0) + (grouped.cogs?.length ?? 0) > 0, critical: true });
    checks.push({ name: "a tax-named account exists (optional)", ok: (grouped.tax?.length ?? 0) > 0, critical: false });
  }

  // Payment terms: optional, used when paymentTermId is configured.
  const terms = await check("payment-terms readable", false, async () => {
    const result = await reader.get<unknown>("/v1/payment-terms");
    const rows = Array.isArray(result) ? result : searchRows<unknown>(result, "payment terms").rows;
    return {
      value: (rows as Array<Record<string, unknown>>)
        .filter((row) => typeof row.Id === "number")
        .map((row) => ({ id: row.Id as number, name: String(row.Name ?? "") })),
    };
  });
  if (terms) report.paymentTerms = terms;

  // If a receipts config is present, check that each configured ID is real.
  const configPath = process.env.RECEIPTS_CONFIG ?? "tenant-manifest/receipts.config.json";
  if (existsSync(configPath)) {
    const config = await loadReceiptsConfig(configPath);
    const glIds = new Set((gl ?? []).map((account) => account.id));
    const vendorIds = new Set((vendors ?? []).map((vendor) => vendor.id));
    checks.push({ name: "configured expense GL account is active", ok: config.expenseGlAccountId != null && glIds.has(config.expenseGlAccountId), critical: true });
    if (config.taxGlAccountId != null) checks.push({ name: "configured tax GL account is active", ok: glIds.has(config.taxGlAccountId), critical: true });
    if (config.apGlAccountId != null) checks.push({ name: "configured AP GL account is active", ok: glIds.has(config.apGlAccountId), critical: true });
    const badAliases = Object.entries(config.vendorAliases).filter(([, id]) => !vendorIds.has(id));
    checks.push({ name: "every vendor alias points at a real vendor", ok: badAliases.length === 0, critical: true });
  } else {
    checks.push({ name: "receipts config present", ok: false, critical: false, note: "not yet created; fill it from this report" });
  }

  return { checks, report };
}

async function main(): Promise<void> {
  const app = loadConfig();
  const meter = new ApiMeter();
  const tokens = new StrivenTokenManager(app.strivenBaseUrl, app.strivenClientId, app.strivenClientSecret);
  const outPath = process.env.READINESS_OUT ?? "out/receipts-readiness.json";

  let authOk = true;
  try {
    await tokens.getAccessToken();
  } catch (error) {
    authOk = false;
    console.log(`FAIL  auth${errorStatus(error) ? ` (HTTP ${errorStatus(error)})` : ""}`);
  }

  const { checks, report } = authOk
    ? await runReadiness(new PascalCaseReader(new StrivenReadOnlyClient(app.strivenBaseUrl, tokens, meter)))
    : { checks: [], report: {} };
  checks.unshift({ name: "auth", ok: authOk, critical: true });

  for (const item of checks) {
    const status = item.status ? ` (HTTP ${item.status})` : "";
    console.log(`${item.ok ? "PASS" : item.critical ? "FAIL" : "WARN"}  ${item.name}${status}`);
  }
  const ready = checks.every((item) => item.ok || !item.critical);
  console.log(ready ? "READY: receipts can read everything they need." : "NOT READY: see failed checks.");

  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, `${JSON.stringify({ ready, checks, ...report }, null, 2)}\n`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error: unknown) => {
    // Message only: no response bodies, which may carry record data.
    const safe = error instanceof StrivenHttpError ? `HTTP ${error.status}` : error instanceof Error ? error.message : "error";
    console.log(`Readiness check crashed: ${safe}`);
    process.exitCode = 1;
  });
}
