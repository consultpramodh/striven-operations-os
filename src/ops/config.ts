import { readFile } from "node:fs/promises";

/**
 * Tenant settings for leads, dispatch, the field app and price lists. Every ID comes
 * from the live readiness report, never from a guess. Lives in tenant-manifest/ (git-ignored).
 */
export interface Technician {
  employeeId: number;
  name: string;
}

export interface OpsConfig {
  technicians: Technician[];
  /** Task types shown on the dispatch board and in the field app. */
  jobTaskTypeIds: number[];
  /** Task status IDs that count as open (from the readiness report). Empty: filter by name after reading. */
  openTaskStatusIds: number[];
  /** Task type a service call becomes. */
  serviceTaskTypeId: number | null;
  /** Opportunity type a quote request becomes. */
  quoteOpportunityTypeId: number | null;
  /** Jobs a technician can take in a day, for the booking bar. */
  jobsPerTechPerDay: number;
  /** Sell price rule for price-list updates. */
  pricing: { rule: "keep-margin" | "markup" | "cost-only"; markupPercent: number };
  /** Largest cost change applied without a second look, in percent. */
  priceChangeReviewPercent: number;
}

export const DEFAULT_OPS_CONFIG: OpsConfig = {
  technicians: [],
  jobTaskTypeIds: [],
  openTaskStatusIds: [],
  serviceTaskTypeId: null,
  quoteOpportunityTypeId: null,
  jobsPerTechPerDay: 4,
  pricing: { rule: "keep-margin", markupPercent: 40 },
  priceChangeReviewPercent: 15,
};

function id(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new Error(`ops config: ${name} must be a positive integer Striven ID`);
  }
  return value;
}

function optionalId(value: unknown, name: string): number | null {
  return value === null || value === undefined ? null : id(value, name);
}

export function parseOpsConfig(raw: unknown): OpsConfig {
  if (typeof raw !== "object" || raw === null) throw new Error("ops config must be a JSON object");
  const input = raw as Record<string, unknown>;
  const config: OpsConfig = { ...DEFAULT_OPS_CONFIG, pricing: { ...DEFAULT_OPS_CONFIG.pricing } };
  if (input.technicians !== undefined) {
    if (!Array.isArray(input.technicians)) throw new Error("ops config: technicians must be a list");
    config.technicians = input.technicians.map((tech, index) => {
      const t = tech as { employeeId?: unknown; name?: unknown };
      if (typeof t.name !== "string" || !t.name.trim()) throw new Error(`ops config: technicians[${index}].name is required`);
      return { employeeId: id(t.employeeId, `technicians[${index}].employeeId`), name: t.name.trim() };
    });
    const ids = new Set(config.technicians.map((t) => t.employeeId));
    if (ids.size !== config.technicians.length) throw new Error("ops config: a technician is listed twice");
  }
  if (input.jobTaskTypeIds !== undefined) {
    if (!Array.isArray(input.jobTaskTypeIds)) throw new Error("ops config: jobTaskTypeIds must be a list");
    config.jobTaskTypeIds = input.jobTaskTypeIds.map((value, index) => id(value, `jobTaskTypeIds[${index}]`));
  }
  if (input.openTaskStatusIds !== undefined) {
    if (!Array.isArray(input.openTaskStatusIds)) throw new Error("ops config: openTaskStatusIds must be a list");
    config.openTaskStatusIds = input.openTaskStatusIds.map((value, index) => id(value, `openTaskStatusIds[${index}]`));
  }
  config.serviceTaskTypeId = optionalId(input.serviceTaskTypeId, "serviceTaskTypeId");
  config.quoteOpportunityTypeId = optionalId(input.quoteOpportunityTypeId, "quoteOpportunityTypeId");
  if (input.jobsPerTechPerDay !== undefined) {
    const n = input.jobsPerTechPerDay;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > 20) throw new Error("ops config: jobsPerTechPerDay must be 1 to 20");
    config.jobsPerTechPerDay = n;
  }
  if (input.pricing !== undefined) {
    const p = input.pricing as { rule?: unknown; markupPercent?: unknown };
    if (p.rule !== undefined) {
      if (p.rule !== "keep-margin" && p.rule !== "markup" && p.rule !== "cost-only") {
        throw new Error('ops config: pricing.rule must be "keep-margin", "markup" or "cost-only"');
      }
      config.pricing.rule = p.rule;
    }
    if (p.markupPercent !== undefined) {
      if (typeof p.markupPercent !== "number" || p.markupPercent < 0 || p.markupPercent > 500) {
        throw new Error("ops config: pricing.markupPercent must be 0 to 500");
      }
      config.pricing.markupPercent = p.markupPercent;
    }
  }
  if (input.priceChangeReviewPercent !== undefined) {
    const n = input.priceChangeReviewPercent;
    if (typeof n !== "number" || n <= 0 || n > 100) throw new Error("ops config: priceChangeReviewPercent must be above 0 and at most 100");
    config.priceChangeReviewPercent = n;
  }
  return config;
}

export async function loadOpsConfig(path = process.env.OPS_CONFIG ?? "tenant-manifest/ops.config.json"): Promise<OpsConfig> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return { ...DEFAULT_OPS_CONFIG, pricing: { ...DEFAULT_OPS_CONFIG.pricing } };
  }
  return parseOpsConfig(JSON.parse(text));
}
