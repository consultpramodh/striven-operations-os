import { actionKey } from "../ops/keys.js";
import type { OpsConfig } from "../ops/config.js";
import type { JsonStore } from "../ops/store.js";
import { searchRows, toPascalKeys, type StrivenReadApi } from "../striven/casing.js";
import { itemFieldName, type StrivenWriteGate, type WriteOutcome } from "../striven/write-gate.js";

export interface PriceListLine {
  sku: string;
  name: string;
  cost: number;
}

export type RowKind = "UP" | "DOWN" | "SAME" | "NOT_IN_STRIVEN" | "AMBIGUOUS";

export interface PriceRow {
  sku: string;
  name: string;
  newCost: number;
  kind: RowKind;
  itemId?: number;
  itemName?: string;
  oldCost?: number;
  oldPrice?: number;
  newPrice?: number;
  changePercent?: number;
  needsReview: boolean;
  reviewReason?: string;
  approved: boolean;
  result?: string;
}

export interface PriceRun {
  id: string;
  vendor: string;
  fileName: string;
  createdAt: string;
  createdBy: string;
  rows: PriceRow[];
  history: Array<{ at: string; by: string; note: string }>;
}

// ---------- CSV ----------

/** RFC 4180 CSV: quoted fields, doubled quotes, commas and newlines inside quotes. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  const src = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i += 1;
        } else quoted = false;
      } else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += ch;
  }
  if (field || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((cell) => cell.trim()));
}

const SKU = /^(sku|item ?(no|number|#)|part ?(no|number|#)|model|product code|code)$/i;
const NAME = /^(name|description|item|product|item name)$/i;
const COST = /^(cost|dealer ?(cost|price|net)|net( price)?|your price|unit cost)$/i;

function money(raw: string): number | null {
  const clean = raw.replace(/[$\s,]/g, "");
  if (!/^\d+(\.\d+)?$/.test(clean)) return null;
  return Math.round(Number(clean) * 100) / 100;
}

/** Reads a vendor price list. Needs a SKU column and a cost column; a description is optional. */
export function readPriceList(csv: string): { lines: PriceListLine[]; skipped: Array<{ row: number; reason: string }> } {
  const rows = parseCsv(csv);
  const header = rows[0]?.map((h) => h.trim()) ?? [];
  const col = (re: RegExp) => header.findIndex((h) => re.test(h));
  const skuCol = col(SKU);
  const costCol = col(COST);
  const nameCol = col(NAME);
  if (skuCol < 0 || costCol < 0) {
    throw new Error("The file needs a header row with a SKU (or item number) column and a cost (or dealer price) column.");
  }
  const lines: PriceListLine[] = [];
  const skipped: Array<{ row: number; reason: string }> = [];
  const seen = new Set<string>();
  rows.slice(1).forEach((cells, index) => {
    const rowNo = index + 2;
    const sku = (cells[skuCol] ?? "").trim();
    const cost = money(cells[costCol] ?? "");
    if (!sku) return skipped.push({ row: rowNo, reason: "no SKU" });
    if (cost === null || cost <= 0) return skipped.push({ row: rowNo, reason: "cost is not a positive amount" });
    if (seen.has(sku.toLowerCase())) return skipped.push({ row: rowNo, reason: `SKU ${sku} appears twice` });
    seen.add(sku.toLowerCase());
    lines.push({ sku, name: nameCol >= 0 ? (cells[nameCol] ?? "").trim() : "", cost });
  });
  return { lines, skipped };
}

// ---------- compare with Striven ----------

interface ItemRow {
  Id?: number;
  Name?: string;
  ItemNumber?: string | null;
  Cost?: number | null;
  Price?: number | null;
  Active?: boolean;
}

const round = (n: number) => Math.round(n * 100) / 100;

export function newSellPrice(config: OpsConfig, oldCost: number, oldPrice: number, newCost: number): number {
  if (config.pricing.rule === "cost-only") return oldPrice;
  if (config.pricing.rule === "markup") return round(newCost * (1 + config.pricing.markupPercent / 100));
  if (oldCost > 0 && oldPrice > 0) return round((oldPrice * newCost) / oldCost);
  return round(newCost * (1 + config.pricing.markupPercent / 100));
}

export function compareLine(line: PriceListLine, matches: ItemRow[], config: OpsConfig): PriceRow {
  const base = { sku: line.sku, name: line.name, newCost: line.cost, approved: false };
  const exact = matches.filter((m) => (m.ItemNumber ?? "").trim().toLowerCase() === line.sku.toLowerCase() && m.Active !== false);
  if (exact.length === 0) return { ...base, kind: "NOT_IN_STRIVEN", needsReview: false };
  if (exact.length > 1) {
    return { ...base, kind: "AMBIGUOUS", needsReview: true, reviewReason: `${exact.length} active Striven items share this item number` };
  }
  const item = exact[0] as ItemRow & { Id: number };
  const oldCost = round(item.Cost ?? 0);
  const oldPrice = round(item.Price ?? 0);
  const newPrice = newSellPrice(config, oldCost, oldPrice, line.cost);
  const changePercent = oldCost > 0 ? round(((line.cost - oldCost) / oldCost) * 100) : undefined;
  const kind: RowKind = line.cost > oldCost ? "UP" : line.cost < oldCost ? "DOWN" : "SAME";
  let reviewReason: string | undefined;
  if (oldCost === 0) reviewReason = "Striven has no cost for this item yet";
  else if (changePercent !== undefined && Math.abs(changePercent) > config.priceChangeReviewPercent) {
    reviewReason = `cost moves ${changePercent > 0 ? "up" : "down"} ${Math.abs(changePercent)}%`;
  } else if (newPrice > 0 && newPrice < line.cost) reviewReason = "sell price would be below cost";
  return {
    ...base,
    kind,
    itemId: item.Id,
    itemName: item.Name ?? "",
    oldCost,
    oldPrice,
    newPrice,
    ...(changePercent === undefined ? {} : { changePercent }),
    needsReview: kind !== "SAME" && reviewReason !== undefined,
    ...(reviewReason ? { reviewReason } : {}),
  };
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        out[index] = await fn(items[index] as T);
      }
    }),
  );
  return out;
}

const MAX_LINES = 3000;

/** Loads a price list and compares every line with the Striven item of the same item number. */
export async function startRun(
  input: { csv: string; fileName: string; vendor: string; by: string },
  deps: { reader: StrivenReadApi; config: OpsConfig; store: JsonStore<PriceRun> },
): Promise<{ run: PriceRun; skipped: Array<{ row: number; reason: string }> }> {
  const { lines, skipped } = readPriceList(input.csv);
  if (lines.length === 0) throw new Error("No usable lines in the file.");
  if (lines.length > MAX_LINES) throw new Error(`The file has ${lines.length} lines; split it into files of ${MAX_LINES} or fewer.`);
  const rows = await mapLimit(lines, 4, async (line) => {
    const found = searchRows<ItemRow>(
      await deps.reader.search("/v1/items/search", { ItemNumber: line.sku, PageIndex: 0, PageSize: 25 }),
      "item search",
    ).rows;
    return compareLine(line, found, deps.config);
  });
  const run: PriceRun = {
    id: deps.store.newId(),
    vendor: input.vendor.trim() || "Unnamed vendor",
    fileName: input.fileName,
    createdAt: new Date().toISOString(),
    createdBy: input.by,
    rows,
    history: [{ at: new Date().toISOString(), by: input.by, note: `loaded ${lines.length} lines, ${skipped.length} skipped` }],
  };
  await deps.store.save(run);
  return { run, skipped };
}

/** A manager signs off the lines flagged for a second look. */
export async function approveRows(run: PriceRun, skus: string[], by: string, store: JsonStore<PriceRun>): Promise<PriceRun> {
  const wanted = new Set(skus.map((s) => s.toLowerCase()));
  let count = 0;
  for (const row of run.rows) {
    if (wanted.has(row.sku.toLowerCase()) && row.needsReview && row.kind !== "AMBIGUOUS" && !row.approved) {
      row.approved = true;
      count += 1;
    }
  }
  run.history.push({ at: new Date().toISOString(), by, note: `approved ${count} flagged lines` });
  await store.save(run);
  return run;
}

const READ_ONLY = ["QtyOnHand", "QtyAvailable", "BaseUnitOfMeasure", "Active", "DateCreated", "CreatedBy", "LastUpdatedDate", "LastUpdatedBy"];

/**
 * Applies cost (and sell price) changes. Striven's item endpoint replaces the whole item,
 * so each update re-reads the item, changes only Cost and Price, sends it back, and reads
 * it again to confirm nothing else moved. A line whose item changed since loading is skipped.
 */
export async function applyRun(
  run: PriceRun,
  by: string,
  deps: { reader: StrivenReadApi; gate: StrivenWriteGate; store: JsonStore<PriceRun> },
): Promise<{ applied: number; skipped: number; problems: number }> {
  let applied = 0;
  let skipped = 0;
  let problems = 0;
  for (const row of run.rows) {
    if (row.result === "CREATED_VERIFIED" || row.result === "ALREADY_EXISTS") continue;
    if ((row.kind !== "UP" && row.kind !== "DOWN") || row.itemId === undefined) continue;
    if (row.needsReview && !row.approved) {
      skipped += 1;
      continue;
    }
    const itemId = row.itemId;
    const current = toPascalKeys(await deps.reader.get<unknown>(`/v1/items/${itemId}`)) as Record<string, unknown>;
    if (current.Id !== itemId) {
      row.result = "SKIPPED: item could not be read";
      problems += 1;
      continue;
    }
    const nowCost = round(Number(current.Cost ?? 0));
    const nowPrice = round(Number(current.Price ?? 0));
    const targetPrice = row.newPrice ?? nowPrice;
    if ((nowCost !== row.oldCost || nowPrice !== row.oldPrice) && !(nowCost === row.newCost && nowPrice === targetPrice)) {
      row.result = "SKIPPED: the item changed in Striven since the list was loaded";
      skipped += 1;
      continue;
    }
    const body: Record<string, unknown> = {};
    const unknown: string[] = [];
    for (const [key, value] of Object.entries(current)) {
      const name = itemFieldName(key);
      if (!name) unknown.push(key);
      else if (!READ_ONLY.includes(name)) body[name] = value;
    }
    if (unknown.length) {
      // A full-record save that left out a field could clear it in Striven: skip instead.
      row.result = `SKIPPED: Striven returned fields this app does not know (${unknown.join(", ")})`;
      skipped += 1;
      continue;
    }
    body.Cost = row.newCost;
    body.Price = targetPrice;
    const outcome: WriteOutcome = await deps.gate.execute({
      workflow: "pricelists",
      method: "POST",
      mode: "change",
      path: "/v1/items",
      body,
      idempotencyKey: actionKey("price", run.id, itemId, row.newCost, targetPrice),
      approvedBy: by,
      searchBeforeCreate: async () => ({ existingId: nowCost === row.newCost && nowPrice === targetPrice ? itemId : null }),
      createdId: () => itemId,
      verify: async () => {
        const after = toPascalKeys(await deps.reader.get<unknown>(`/v1/items/${itemId}`)) as Record<string, unknown>;
        const same = (k: string) => JSON.stringify(after[k]) === JSON.stringify(current[k]);
        const ok =
          round(Number(after.Cost)) === row.newCost &&
          round(Number(after.Price)) === targetPrice &&
          same("Name") &&
          same("ItemNumber") &&
          JSON.stringify((after.ItemType as { Id?: number } | undefined)?.Id) === JSON.stringify((current.ItemType as { Id?: number } | undefined)?.Id);
        return { ok, detail: ok ? `item ${itemId} cost ${row.newCost}, price ${targetPrice}` : `item ${itemId} did not read back as sent` };
      },
    });
    row.result = outcome.kind;
    if (outcome.kind === "CREATED_VERIFIED" || outcome.kind === "ALREADY_EXISTS") applied += 1;
    else if (outcome.kind === "DRY_RUN") skipped += 1;
    else problems += 1;
    if (outcome.kind === "AMBIGUOUS") {
      // Stop: a person must look at Striven before more updates go out.
      run.history.push({ at: new Date().toISOString(), by, note: `stopped at ${row.sku}: ${outcome.detail}` });
      await deps.store.save(run);
      return { applied, skipped, problems };
    }
  }
  run.history.push({ at: new Date().toISOString(), by, note: `applied ${applied}, skipped ${skipped}, problems ${problems}` });
  await deps.store.save(run);
  return { applied, skipped, problems };
}
