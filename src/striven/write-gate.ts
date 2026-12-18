import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import type { StrivenTokenManager } from "./auth.js";
import type { ApiMeter } from "./metrics.js";

/**
 * The single path for every Striven mutation. A write runs only when:
 *   1. the global switch SOS_WRITES_ENABLED is "true";
 *   2. the workflow is listed in SOS_WRITE_WORKFLOWS;
 *   3. the method, path and body shape are on WRITE_ALLOWLIST for that workflow;
 *   4. a named person approved it and an idempotency key is present;
 *   5. the read-only check run just before the write finds it not yet done
 *      (create: no existing record; change: the target is not already in the wanted state).
 * Writes are never retried. A timeout, network error or 5xx is reported as
 * AMBIGUOUS: the change may or may not have happened, and a person must check Striven.
 */

export type RiskClass = "R1" | "R2" | "R3" | "R4";
export type WriteMethod = "POST" | "PATCH" | "DELETE";
export type WriteMode = "create" | "change";

type BodyRule =
  /** A JSON object whose top-level fields must all be listed. */
  | { kind: "object"; allowedFields: ReadonlySet<string> }
  /** A JSON array of objects whose fields must all be listed. */
  | { kind: "array"; allowedFields: ReadonlySet<string> }
  /** A JSON string, or no body. */
  | { kind: "string" };

interface AllowlistEntry {
  workflow: string;
  method: WriteMethod;
  path: RegExp;
  risk: RiskClass;
  mode: WriteMode;
  body: BodyRule;
  why: string;
}

const fields = (...names: string[]): ReadonlySet<string> => new Set(names);

/** Every field Striven's Item model accepts: a price update re-sends the record it just read. */
const ITEM_FIELDS = fields(
  "Id", "Name", "ItemNumber", "ItemType", "Category", "Division", "PreferredVendor", "Manufacturer",
  "ManufacturePartNumber", "Description", "InternalNotes", "Price", "Cost", "Taxable", "Weight",
  "IsShippingRequired", "ShippingPrice", "ShippingPerc", "IncomeGLAccount", "InventoryAssetGLAccount",
  "COGSGLAccount", "ExpenseGLAccount", "DefaultGLCategory", "DefaultInventoryLocation", "RelatedAsset",
  "AllowVendorToIncludeInBill", "ReorderPoint", "ReorderAmount", "QtyOnHand", "QtyAvailable",
  "UnitOfMeasureSet", "BaseUnitOfMeasure", "BarcodeValue", "MaxQuantity", "GroupItems", "CustomFields",
  "Active", "DateCreated", "CreatedBy", "LastUpdatedDate", "LastUpdatedBy",
);

/**
 * The Item model's spelling of a field read back from Striven. Live responses are camelCase
 * and the reader capitalises only the first letter, so "cogsglAccount" reads as
 * "CogsglAccount" where the model says "COGSGLAccount". Returns undefined for a field the
 * model does not have.
 */
export function itemFieldName(key: string): string | undefined {
  const lower = key.toLowerCase();
  for (const name of ITEM_FIELDS) if (name.toLowerCase() === lower) return name;
  return undefined;
}

export const WRITE_ALLOWLIST: readonly AllowlistEntry[] = [
  {
    workflow: "receipts",
    method: "POST",
    path: /^\/v1\/bills$/,
    risk: "R4",
    mode: "create",
    body: { kind: "object", allowedFields: fields("TxnDate", "DueDate", "PaymentTerm", "Vendor", "APGLAccount", "ReferenceNumber", "Memo", "LineItems") },
    why: "approved receipt becomes a vendor bill",
  },
  {
    workflow: "leads",
    method: "POST",
    path: /^\/v2\/tasks$/,
    risk: "R2",
    mode: "create",
    body: { kind: "object", allowedFields: fields("Title", "Type", "Priority", "Customer", "Description") },
    why: "a service call becomes an unassigned service task",
  },
  {
    workflow: "leads",
    method: "POST",
    path: /^\/v1\/opportunities$/,
    risk: "R2",
    mode: "create",
    body: { kind: "object", allowedFields: fields("Title", "Type", "Customer", "Description") },
    why: "a quote request becomes an opportunity",
  },
  {
    workflow: "leads",
    method: "POST",
    path: /^\/v1\/customers\/create$/,
    risk: "R3",
    mode: "create",
    body: { kind: "object", allowedFields: fields("FirstName", "LastName", "CustomerName", "Phone", "Email") },
    why: "a caller with no Striven record becomes a customer, after a phone and name search",
  },
  {
    workflow: "dispatch",
    method: "POST",
    path: /^\/v2\/tasks\/\d+\/assignments$/,
    risk: "R2",
    mode: "change",
    body: { kind: "object", allowedFields: fields("Id", "Type") },
    why: "give a job to a technician",
  },
  {
    workflow: "dispatch",
    method: "DELETE",
    path: /^\/v2\/tasks\/\d+\/assignments$/,
    risk: "R2",
    mode: "change",
    body: { kind: "object", allowedFields: fields("Id", "Type") },
    why: "take a job back from a technician",
  },
  {
    workflow: "dispatch",
    method: "PATCH",
    path: /^\/v2\/tasks\/\d+$/,
    risk: "R2",
    mode: "change",
    body: { kind: "object", allowedFields: fields("StartDateTime") },
    why: "set the time a job starts",
  },
  {
    workflow: "field",
    method: "POST",
    path: /^\/v2\/tasks\/\d+\/checklist-items\/\d+$/,
    risk: "R2",
    mode: "change",
    body: { kind: "string" },
    why: "a technician ticks a checklist item, with an optional note",
  },
  {
    workflow: "field",
    method: "POST",
    path: /^\/v2\/tasks\/\d+\/mark-done$/,
    risk: "R2",
    mode: "change",
    body: { kind: "array", allowedFields: fields("Id", "Name", "Value", "ValueText") },
    why: "a technician completes a job",
  },
  {
    workflow: "pricelists",
    method: "POST",
    path: /^\/v1\/items$/,
    risk: "R3",
    mode: "change",
    body: { kind: "object", allowedFields: ITEM_FIELDS },
    why: "update an existing item's cost and price from a vendor price list",
  },
];

export interface WriteGateSwitches {
  writesEnabled: boolean;
  enabledWorkflows: ReadonlySet<string>;
}

export function switchesFromEnv(env: NodeJS.ProcessEnv = process.env): WriteGateSwitches {
  return {
    writesEnabled: env.SOS_WRITES_ENABLED?.trim().toLowerCase() === "true",
    enabledWorkflows: new Set(
      (env.SOS_WRITE_WORKFLOWS ?? "")
        .split(",")
        .map((name) => name.trim())
        .filter(Boolean),
    ),
  };
}

export interface WriteRequest {
  workflow: string;
  method: WriteMethod;
  path: string;
  /** "create" (default) makes a new record; "change" alters one that exists. */
  mode?: WriteMode;
  body: unknown;
  idempotencyKey: string;
  approvedBy: string;
  /**
   * Read-only check run immediately before the write. For a create, return the ID of a
   * record that already exists. For a change, return the target's ID when the change is
   * already in place, so a repeated request does nothing.
   */
  searchBeforeCreate: () => Promise<{ existingId: number | null }>;
  /** Read the record back and confirm the protected fields. */
  verify: (createdId: number) => Promise<{ ok: boolean; detail: string }>;
  /** Pull the record's ID out of the response body. A change usually returns its known target ID. */
  createdId: (responseBody: unknown) => number | null;
}

export type WriteOutcome =
  | { kind: "DRY_RUN"; reason: string; body: unknown }
  | { kind: "BLOCKED"; reason: string }
  | { kind: "ALREADY_EXISTS"; recordId: number }
  | { kind: "CREATED_VERIFIED"; recordId: number; detail: string }
  | { kind: "REJECTED"; status: number; detail: string }
  | { kind: "AMBIGUOUS"; detail: string; recordId?: number };

export interface AuditEntry {
  at: string;
  workflow: string;
  method: string;
  path: string;
  idempotencyKey: string;
  approvedBy: string;
  outcome: WriteOutcome["kind"];
  recordId?: number;
  detail?: string;
}

/** Outcomes a person must look at: Striven said no, the result is unclear, or the gate refused. */
export const PROBLEM_OUTCOMES: ReadonlySet<WriteOutcome["kind"]> = new Set(["REJECTED", "AMBIGUOUS", "BLOCKED"]);

export class AuditLedger {
  private readonly listeners: Array<(entry: AuditEntry) => void> = [];

  constructor(readonly path: string) {}

  /** Called after each problem entry is recorded. A listener must not throw. */
  onProblem(listener: (entry: AuditEntry) => void): void {
    this.listeners.push(listener);
  }

  async append(entry: AuditEntry): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    await appendFile(this.path, `${JSON.stringify(entry)}\n`, "utf8");
    if (PROBLEM_OUTCOMES.has(entry.outcome)) {
      for (const listener of this.listeners) {
        try {
          listener(entry);
        } catch {
          // An alert that fails must never turn a recorded write into an error.
        }
      }
    }
  }
}

const WRITE_TIMEOUT_MS = 30_000;

export class StrivenWriteGate {
  constructor(
    private readonly baseUrl: string,
    private readonly tokens: StrivenTokenManager,
    private readonly meter: ApiMeter,
    private readonly switches: WriteGateSwitches,
    private readonly ledger: AuditLedger,
  ) {}

  /** Checks that never need the network. Returns a reason when the write must not run. */
  preflight(request: WriteRequest): { allowed: true } | { allowed: false; reason: string } {
    const mode = request.mode ?? "create";
    const entry = WRITE_ALLOWLIST.find(
      (candidate) =>
        candidate.workflow === request.workflow &&
        candidate.method === request.method &&
        candidate.mode === mode &&
        candidate.path.test(request.path),
    );
    if (!entry) return { allowed: false, reason: `${request.method} ${request.path} (${mode}) is not on the write allowlist` };
    const bodyProblem = checkBody(entry.body, request.body, mode);
    if (bodyProblem) return { allowed: false, reason: bodyProblem };
    if (!/^[a-f0-9]{16,64}$/.test(request.idempotencyKey)) {
      return { allowed: false, reason: "a valid idempotency key is required" };
    }
    if (!request.approvedBy.trim()) return { allowed: false, reason: "a named approver is required" };
    return { allowed: true };
  }

  async execute(request: WriteRequest): Promise<WriteOutcome> {
    const outcome = await this.run(request);
    const entry: AuditEntry = {
      at: new Date().toISOString(),
      workflow: request.workflow,
      method: request.method,
      path: request.path,
      idempotencyKey: request.idempotencyKey,
      approvedBy: request.approvedBy,
      outcome: outcome.kind,
    };
    if ("recordId" in outcome && outcome.recordId !== undefined) entry.recordId = outcome.recordId;
    if ("detail" in outcome) entry.detail = outcome.detail;
    if ("reason" in outcome) entry.detail = outcome.reason;
    await this.ledger.append(entry);
    return outcome;
  }

  private async run(request: WriteRequest): Promise<WriteOutcome> {
    const preflight = this.preflight(request);
    if (!preflight.allowed) return { kind: "BLOCKED", reason: preflight.reason };

    let existing: { existingId: number | null };
    try {
      existing = await request.searchBeforeCreate();
    } catch (error) {
      return { kind: "BLOCKED", reason: `the check before writing failed: ${error instanceof Error ? error.message : String(error)}` };
    }
    if (existing.existingId !== null) return { kind: "ALREADY_EXISTS", recordId: existing.existingId };

    if (!this.switches.writesEnabled) {
      return { kind: "DRY_RUN", reason: "SOS_WRITES_ENABLED is not true", body: request.body };
    }
    if (!this.switches.enabledWorkflows.has(request.workflow)) {
      return { kind: "DRY_RUN", reason: `workflow "${request.workflow}" is not in SOS_WRITE_WORKFLOWS`, body: request.body };
    }

    const token = await this.tokens.getAccessToken();
    const url = new URL(request.path, this.baseUrl);
    const startedAt = Date.now();
    let response: Response;
    try {
      response = await fetch(url, {
        method: request.method,
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
        signal: AbortSignal.timeout(WRITE_TIMEOUT_MS),
      });
    } catch (error) {
      return {
        kind: "AMBIGUOUS",
        detail: `No clear answer from Striven (${error instanceof Error ? error.message : String(error)}). Check Striven before doing anything else.`,
      };
    }

    this.meter.record({
      at: new Date().toISOString(),
      method: request.method,
      path: url.pathname,
      status: response.status,
      durationMs: Date.now() - startedAt,
      attempt: 1,
      retryAfterSeconds: undefined,
    });

    const text = await response.text();
    if (response.status >= 500) {
      return { kind: "AMBIGUOUS", detail: `Striven returned HTTP ${response.status}. Check Striven before retrying.` };
    }
    if (!response.ok) {
      return { kind: "REJECTED", status: response.status, detail: text.slice(0, 500) };
    }

    let parsed: unknown = null;
    if (text.trim()) {
      try {
        parsed = JSON.parse(text);
      } catch {
        if ((request.mode ?? "create") === "create") {
          return { kind: "AMBIGUOUS", detail: "Striven accepted the request but the response was not JSON." };
        }
      }
    }
    const recordId = request.createdId(parsed);
    if (recordId === null) {
      return { kind: "AMBIGUOUS", detail: "Striven accepted the request but returned no record ID." };
    }

    const verification = await request.verify(recordId);
    if (!verification.ok) return { kind: "AMBIGUOUS", recordId, detail: verification.detail };
    return { kind: "CREATED_VERIFIED", recordId, detail: verification.detail };
  }
}

function checkBody(rule: BodyRule, body: unknown, mode: WriteMode): string | null {
  if (rule.kind === "string") {
    return body === undefined || typeof body === "string" ? null : "this write takes a text body only";
  }
  const objects = rule.kind === "array" ? (Array.isArray(body) ? body : null) : [body];
  if (!objects) return "this write takes a list body";
  for (const item of objects) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return "the body must be an object";
    if (mode === "create" && rule.kind === "object" && "Id" in item) return "a create request must not carry an Id";
    const extra = Object.keys(item).filter((field) => !rule.allowedFields.has(field));
    if (extra.length > 0) return `fields not on the allowlist: ${extra.join(", ")}`;
  }
  return null;
}
