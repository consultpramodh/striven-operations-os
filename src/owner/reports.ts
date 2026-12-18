import { localDay, type Job } from "../dispatch/board.js";
import type { OpsConfig } from "../ops/config.js";
import { searchRows, type StrivenReadApi } from "../striven/casing.js";

export interface AgingBucket {
  label: string;
  total: number;
  count: number;
}

export interface Receivables {
  buckets: AgingBucket[];
  totalOpen: number;
  topOverdue: Array<{ customer: string; overdue: number; oldestDays: number }>;
  truncated: boolean;
}

interface InvoiceRow {
  Customer?: { Name?: string };
  DueDate?: string | null;
  OpenBalance?: number | null;
}

const DAY = 86_400_000;

function daysPastDue(due: string | null | undefined, today: string): number {
  if (!due) return 0;
  const [y, m, d] = due.slice(0, 10).split("-").map(Number);
  const [ty, tm, td] = today.split("-").map(Number);
  if (!y || !m || !d || !ty || !tm || !td) return 0;
  return Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(y, m - 1, d)) / DAY);
}

/** Bucket open invoices by days past due. Pure, so it can be tested without Striven. */
export function ageInvoices(rows: InvoiceRow[], today: string, truncated = false): Receivables {
  const buckets: AgingBucket[] = [
    { label: "Not yet due", total: 0, count: 0 },
    { label: "1 to 30 days", total: 0, count: 0 },
    { label: "31 to 60 days", total: 0, count: 0 },
    { label: "61 to 90 days", total: 0, count: 0 },
    { label: "Over 90 days", total: 0, count: 0 },
  ];
  const byCustomer = new Map<string, { overdue: number; oldestDays: number }>();
  let totalOpen = 0;
  for (const row of rows) {
    const open = Math.round((row.OpenBalance ?? 0) * 100) / 100;
    if (open <= 0) continue;
    totalOpen += open;
    const late = daysPastDue(row.DueDate, today);
    const index = late <= 0 ? 0 : late <= 30 ? 1 : late <= 60 ? 2 : late <= 90 ? 3 : 4;
    const bucket = buckets[index] as AgingBucket;
    bucket.total += open;
    bucket.count += 1;
    if (late > 0) {
      const name = row.Customer?.Name ?? "Unknown customer";
      const entry = byCustomer.get(name) ?? { overdue: 0, oldestDays: 0 };
      entry.overdue += open;
      entry.oldestDays = Math.max(entry.oldestDays, late);
      byCustomer.set(name, entry);
    }
  }
  for (const b of buckets) b.total = Math.round(b.total * 100) / 100;
  return {
    buckets,
    totalOpen: Math.round(totalOpen * 100) / 100,
    topOverdue: [...byCustomer.entries()]
      .map(([customer, v]) => ({ customer, overdue: Math.round(v.overdue * 100) / 100, oldestDays: v.oldestDays }))
      .sort((a, b) => b.overdue - a.overdue)
      .slice(0, 10),
    truncated,
  };
}

export async function loadReceivables(reader: StrivenReadApi, today = localDay()): Promise<Receivables> {
  const rows: InvoiceRow[] = [];
  for (let page = 0; page < 20; page += 1) {
    const { rows: data, totalCount } = searchRows<InvoiceRow>(
      await reader.search("/v1/invoices/search", { WithOpenBalanceOnly: true, PageIndex: page, PageSize: 100 }),
      "invoice search",
    );
    rows.push(...data);
    if (data.length < 100 || rows.length >= (totalCount ?? Number.POSITIVE_INFINITY)) return ageInvoices(rows, today);
  }
  return ageInvoices(rows, today, true);
}

export interface Workload {
  days: string[];
  rows: Array<{ name: string; perDay: number[]; capacity: number }>;
  unassigned: number;
  unscheduled: number;
}

/** Booked jobs per technician for the next few working days. */
export function workload(jobs: Job[], config: OpsConfig, start: Date = new Date(), count = 5): Workload {
  const days: string[] = [];
  const cursor = new Date(start);
  while (days.length < count) {
    if (cursor.getDay() !== 0 && cursor.getDay() !== 6) days.push(localDay(cursor));
    cursor.setDate(cursor.getDate() + 1);
  }
  const techIds = new Set(config.technicians.map((t) => t.employeeId));
  return {
    days,
    rows: config.technicians.map((tech) => ({
      name: tech.name,
      perDay: days.map((day) => jobs.filter((j) => j.techIds.includes(tech.employeeId) && j.start?.slice(0, 10) === day).length),
      capacity: config.jobsPerTechPerDay,
    })),
    unassigned: jobs.filter((j) => !j.techIds.some((id) => techIds.has(id))).length,
    unscheduled: jobs.filter((j) => !j.start).length,
  };
}
