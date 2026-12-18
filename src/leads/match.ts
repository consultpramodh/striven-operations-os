import { searchRows, type StrivenReadApi } from "../striven/casing.js";
import { normalizeVendorName } from "../receipts/vendor-match.js";
import type { CustomerMatch, CustomerRef } from "./types.js";

interface CustomerRow {
  Id?: number;
  Name?: string;
  PhoneNumber?: string | null;
}

/** Last 10 digits, so "+1 (250) 555-0142" and "250.555.0142" compare equal. */
export function phoneKey(phone: string | null | undefined): string | null {
  const digits = (phone ?? "").replace(/\D/g, "");
  return digits.length >= 10 ? digits.slice(-10) : null;
}

function rows(envelope: unknown): CustomerRef[] {
  return searchRows<CustomerRow>(envelope, "customer search")
    .rows.filter((row): row is CustomerRow & { Id: number; Name: string } => typeof row.Id === "number" && typeof row.Name === "string")
    .map((row) => ({ id: row.Id, name: row.Name, ...(row.PhoneNumber ? { phone: row.PhoneNumber } : {}) }));
}

/**
 * Finds the caller in Striven. One customer with the same phone number is a match;
 * a name alone is never enough to act on, so it only produces candidates for a person.
 */
export async function matchCustomer(
  reader: StrivenReadApi,
  who: { phone: string | null; firstName: string | null; lastName: string | null; company: string | null },
): Promise<CustomerMatch> {
  const key = phoneKey(who.phone);
  if (key) {
    const byPhone = rows(await reader.search("/v1/customers/search", { Phone: key.slice(-7), PageIndex: 0, PageSize: 50 }));
    const same = byPhone.filter((c) => phoneKey(c.phone) === key);
    if (same.length === 1 && same[0]) return { status: "MATCHED", customer: same[0], candidates: [], how: "phone" };
    if (same.length > 1) return { status: "CANDIDATES", candidates: same, how: "phone" };
  }
  const name = who.company ?? [who.firstName, who.lastName].filter(Boolean).join(" ");
  const searchTerm = who.company ?? who.lastName;
  if (!searchTerm) return { status: "NOT_FOUND", candidates: [], how: "none" };
  const byName = rows(await reader.search("/v1/customers/search", { Name: searchTerm, PageIndex: 0, PageSize: 50 }));
  const wanted = normalizeVendorName(name);
  const wantedReversed = normalizeVendorName([who.lastName, who.firstName].filter(Boolean).join(" "));
  const close = byName.filter((c) => {
    const n = normalizeVendorName(c.name);
    return n === wanted || n === wantedReversed || (who.lastName ? n.split(" ").includes(normalizeVendorName(who.lastName)) : false);
  });
  return close.length ? { status: "CANDIDATES", candidates: close.slice(0, 10), how: "name" } : { status: "NOT_FOUND", candidates: [], how: "none" };
}
