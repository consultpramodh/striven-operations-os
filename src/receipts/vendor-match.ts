import { searchRows } from "../striven/casing.js";
import type { VendorMatch, VendorRef } from "./types.js";

/** Read-only lookups the matcher needs; satisfied by StrivenReadOnlyClient. */
export interface VendorSearchClient {
  search<T>(path: string, body: Record<string, unknown>): Promise<T>;
}

interface VendorSearchRow {
  Id?: number;
  Name?: string | null;
}

const LEGAL_SUFFIXES = new Set(["inc", "ltd", "llc", "corp", "co", "limited", "incorporated", "corporation", "the"]);

/** Lower-case, strip punctuation and legal suffixes: "The Home Depot, Inc." -> "home depot". */
export function normalizeVendorName(name: string): string {
  return name
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9 ]+/g, " ")
    .split(/\s+/)
    .filter((word) => word && !LEGAL_SUFFIXES.has(word))
    .join(" ");
}

/**
 * Alias key: the normalized name without trailing store-number words, so
 * "THE HOME DEPOT #7012" and "Home Depot 1144" both key to "home depot".
 * Only trailing words containing a digit are dropped; a different store name still differs.
 */
export function aliasKey(name: string): string {
  const words = normalizeVendorName(name).split(" ").filter(Boolean);
  while (words.length > 1 && /\d/.test(words[words.length - 1] ?? "")) words.pop();
  return words.join(" ");
}

/**
 * Finds the Striven vendor for a printed store name. Only an alias a person
 * configured or exactly one same-name vendor resolves automatically; anything
 * else is left for a manager. A vendor is never created here.
 */
export async function matchVendor(
  printedName: string | null,
  aliases: Record<string, number>,
  client: VendorSearchClient,
): Promise<VendorMatch> {
  if (!printedName?.trim()) {
    return { status: "NOT_FOUND", searchedName: null, candidates: [], source: "none" };
  }
  const normalized = normalizeVendorName(printedName);

  const key = aliasKey(printedName);
  for (const [alias, id] of Object.entries(aliases)) {
    if (aliasKey(alias) === key) {
      return {
        status: "CONFIRMED",
        searchedName: printedName,
        vendor: { id, name: alias },
        candidates: [],
        source: "alias",
      };
    }
  }

  // Search by the first significant word so "Home Depot #7012" still finds "The Home Depot".
  const searchTerm = normalized.split(" ")[0] ?? normalized;
  const response = await client.search<unknown>("/v1/vendors/search", {
    Name: searchTerm,
    PageIndex: 0,
    PageSize: 25,
  });
  const found: VendorRef[] = searchRows<VendorSearchRow>(response, "vendor search")
    .rows
    .filter((row): row is { Id: number; Name: string } => typeof row.Id === "number" && typeof row.Name === "string")
    .map((row) => ({ id: row.Id, name: row.Name }));

  const exact = found.filter((vendor) => normalizeVendorName(vendor.name) === normalized);
  if (exact.length === 1 && exact[0]) {
    return { status: "EXACT", searchedName: printedName, vendor: exact[0], candidates: [], source: "striven-search" };
  }
  if (exact.length > 1) {
    return { status: "AMBIGUOUS", searchedName: printedName, candidates: exact, source: "striven-search" };
  }
  if (found.length > 0) {
    return { status: "CANDIDATES", searchedName: printedName, candidates: found.slice(0, 10), source: "striven-search" };
  }
  return { status: "NOT_FOUND", searchedName: printedName, candidates: [], source: "striven-search" };
}
