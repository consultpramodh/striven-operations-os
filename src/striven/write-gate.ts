import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import type { StrivenTokenManager } from "./auth.js";
import type { ApiMeter } from "./metrics.js";

/**
 * The single path for every Striven mutation. A write runs only when:
 *   1. the global switch SOS_WRITES_ENABLED is "true";
 *   2. the workflow is listed in SOS_WRITE_WORKFLOWS;
 *   3. the method and path are on WRITE_ALLOWLIST for that workflow;
 *   4. a named person approved it and an idempotency key is present;
 *   5. the search-before-create check finds no existing record.
 * Writes are never retried. A timeout, network error or 5xx is reported as
 * AMBIGUOUS: the record may or may not exist, and a person must check Striven.
 */

export type RiskClass = "R1" | "R2" | "R3" | "R4";

interface AllowlistEntry {
  workflow: string;
  method: "POST";
  path: RegExp;
  risk: RiskClass;
  /** Top-level body fields that may be sent. */
  allowedFields: ReadonlySet<string>;
}

export const WRITE_ALLOWLIST: readonly AllowlistEntry[] = [
  {
    workflow: "receipts",
    method: "POST",
    path: /^\/v1\/bills$/,
    risk: "R4",
    allowedFields: new Set([
      "TxnDate",
      "DueDate",
      "PaymentTerm",
      "Vendor",
      "APGLAccount",
      "ReferenceNumber",
      "Memo",
      "LineItems",
    ]),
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
  method: "POST";
  path: string;
  body: Record<string, unknown>;
  idempotencyKey: string;
  approvedBy: string;
  /** Read-only check run immediately before the write. Return the ID of a record that already exists. */
  searchBeforeCreate: () => Promise<{ existingId: number | null }>;
  /** Read the record back and confirm the protected fields. */
  verify: (createdId: number) => Promise<{ ok: boolean; detail: string }>;
  /** Pull the new record's ID out of the response body. */
  createdId: (responseBody: unknown) => number | null;
}

export type WriteOutcome =
  | { kind: "DRY_RUN"; reason: string; body: Record<string, unknown> }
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

export class AuditLedger {
  constructor(private readonly path: string) {}

  async append(entry: AuditEntry): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    await appendFile(this.path, `${JSON.stringify(entry)}\n`, "utf8");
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
    const entry = WRITE_ALLOWLIST.find(
      (candidate) =>
        candidate.workflow === request.workflow &&
        candidate.method === request.method &&
        candidate.path.test(request.path),
    );
    if (!entry) return { allowed: false, reason: `${request.method} ${request.path} is not on the write allowlist` };
    if ("Id" in request.body) return { allowed: false, reason: "a create request must not carry an Id" };
    const extra = Object.keys(request.body).filter((field) => !entry.allowedFields.has(field));
    if (extra.length > 0) return { allowed: false, reason: `fields not on the allowlist: ${extra.join(", ")}` };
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

    const existing = await request.searchBeforeCreate();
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
        body: JSON.stringify(request.body),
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

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { kind: "AMBIGUOUS", detail: "Striven accepted the request but the response was not JSON." };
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
