import { searchRows, toPascalKeys } from "../striven/casing.js";
import type { StrivenWriteGate, WriteOutcome } from "../striven/write-gate.js";
import { buildBillBody, idempotencyMarker, receiptIdempotencyKey } from "./bill-draft.js";
import type { ReceiptsConfig } from "./config.js";
import type { ReceiptExtractor } from "./extract.js";
import type { ReceiptStore } from "./store.js";
import type {
  ManagerCorrections,
  ReceiptIssue,
  ReceiptRecord,
  ReceiptState,
  VendorRef,
} from "./types.js";
import { checkReceipt, effectiveReceipt, hasBlockingIssue, toCents } from "./validate.js";
import { matchVendor } from "./vendor-match.js";

/**
 * Read-only Striven access. Pass a PascalCaseReader around StrivenReadOnlyClient:
 * the code below reads fields in the spec's PascalCase.
 */
export type { StrivenReadApi as StrivenReader } from "../striven/casing.js";
import type { StrivenReadApi as StrivenReader } from "../striven/casing.js";

export class WorkflowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkflowError";
  }
}

const MAX_BILL_SEARCH_PAGES = 5;

const OPEN_STATES: ReadonlySet<ReceiptState> = new Set(["SUBMITTED", "NEEDS_REVIEW", "READY"]);

function transition(record: ReceiptRecord, to: ReceiptState, by: string, note?: string): void {
  const entry: ReceiptRecord["history"][number] = { at: new Date().toISOString(), by, from: record.state, to };
  if (note !== undefined) entry.note = note;
  record.history.push(entry);
  record.state = to;
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function contentKey(record: ReceiptRecord): string | null {
  const receipt = effectiveReceipt(record.extraction, record.corrections);
  const vendorId = record.vendorMatch?.vendor?.id;
  if (vendorId === undefined || receipt.receiptDate === null || receipt.total === null) return null;
  return `${vendorId}|${receipt.receiptDate}|${toCents(receipt.total)}`;
}

/** Recomputes issues and moves an open receipt between NEEDS_REVIEW and READY. */
export async function recheck(
  record: ReceiptRecord,
  deps: { store: ReceiptStore; config: ReceiptsConfig },
  by: string,
): Promise<void> {
  const issues: ReceiptIssue[] = checkReceipt({
    extraction: record.extraction,
    corrections: record.corrections,
    vendorMatch: record.vendorMatch,
    config: deps.config,
    today: today(),
  });

  const key = contentKey(record);
  if (key !== null) {
    const others = (await deps.store.list()).filter(
      (other) => other.id !== record.id && other.state !== "REJECTED" && contentKey(other) === key,
    );
    if (others.length > 0) {
      issues.push({
        code: "DUPLICATE_SUSPECTED",
        severity: "block",
        message: `Same vendor, date and total as ${others.map((other) => other.id).join(", ")}. Reject one of them.`,
      });
    }
  }

  record.issues = issues;
  if (OPEN_STATES.has(record.state)) {
    const next: ReceiptState = issues.length === 0 ? "READY" : "NEEDS_REVIEW";
    if (next !== record.state) transition(record, next, by, "checks re-run");
  }
}

export async function submitReceipt(input: {
  imagePath: string;
  submittedBy: string;
  note?: string;
  store: ReceiptStore;
  extractor: ReceiptExtractor;
  reader: StrivenReader;
  config: ReceiptsConfig;
}): Promise<ReceiptRecord> {
  const submittedBy = input.submittedBy.trim();
  if (!submittedBy) throw new WorkflowError("Say who is submitting the receipt.");

  const { image, data } = await input.store.importImage(input.imagePath);
  const samePhoto = (await input.store.list()).find(
    (other) => other.image.sha256 === image.sha256 && other.state !== "REJECTED",
  );
  if (samePhoto) throw new WorkflowError(`This photo was already submitted as ${samePhoto.id}.`);

  const now = new Date();
  const record: ReceiptRecord = {
    id: input.store.newId(now),
    state: "SUBMITTED",
    submittedBy,
    submittedAt: now.toISOString(),
    image,
    corrections: {},
    issues: [],
    history: [{ at: now.toISOString(), by: submittedBy, from: null, to: "SUBMITTED" }],
  };
  if (input.note) record.note = input.note;
  await input.store.save(record);

  try {
    record.extraction = await input.extractor.extract(image, data);
    record.extractionModel = input.extractor.model;
  } catch (error) {
    record.issues = [
      {
        code: "EXTRACTION_FAILED",
        severity: "block",
        message: `Could not read the receipt: ${error instanceof Error ? error.message : String(error)}`,
      },
    ];
    transition(record, "NEEDS_REVIEW", "system", "extraction failed");
    await input.store.save(record);
    return record;
  }

  record.vendorMatch = await matchVendor(record.extraction.vendor_name, input.config.vendorAliases, input.reader);
  await recheck(record, input, "system");
  await input.store.save(record);
  return record;
}

/** A manager picks the Striven vendor. The vendor is read back from Striven first. */
export async function confirmVendor(
  record: ReceiptRecord,
  vendorId: number,
  by: string,
  deps: { store: ReceiptStore; config: ReceiptsConfig; reader: StrivenReader },
): Promise<void> {
  if (!OPEN_STATES.has(record.state)) throw new WorkflowError(`Receipt is ${record.state}; it can no longer change.`);
  const vendor = await deps.reader.get<{ Id?: number; Name?: string }>(`/v1/vendors/${vendorId}`);
  if (vendor.Id !== vendorId || typeof vendor.Name !== "string") {
    throw new WorkflowError(`Striven returned no vendor with ID ${vendorId}.`);
  }
  const confirmed: VendorRef = { id: vendorId, name: vendor.Name };
  record.vendorMatch = {
    status: "CONFIRMED",
    searchedName: record.extraction?.vendor_name ?? null,
    vendor: confirmed,
    candidates: [],
    source: "manager",
  };
  record.history.push({ at: new Date().toISOString(), by, from: record.state, to: record.state, note: `vendor set to ${vendor.Name} (${vendorId})` });
  await recheck(record, deps, by);
  await deps.store.save(record);
}

export async function correctReceipt(
  record: ReceiptRecord,
  corrections: ManagerCorrections,
  by: string,
  reason: string,
  deps: { store: ReceiptStore; config: ReceiptsConfig },
): Promise<void> {
  if (!OPEN_STATES.has(record.state)) throw new WorkflowError(`Receipt is ${record.state}; it can no longer change.`);
  if (reason.trim().length < 10) throw new WorkflowError("Give a reason of at least 10 characters for the audit trail.");
  record.corrections = { ...record.corrections, ...corrections };
  record.history.push({
    at: new Date().toISOString(),
    by,
    from: record.state,
    to: record.state,
    note: `corrected ${Object.keys(corrections).join(", ")}: ${reason}`,
  });
  await recheck(record, deps, by);
  await deps.store.save(record);
}

export async function approveReceipt(
  record: ReceiptRecord,
  by: string,
  deps: { store: ReceiptStore; config: ReceiptsConfig },
): Promise<void> {
  const approver = by.trim();
  if (!approver) throw new WorkflowError("Say who is approving.");
  if (!OPEN_STATES.has(record.state)) throw new WorkflowError(`Receipt is ${record.state}; only open receipts can be approved.`);
  if (!deps.config.allowSelfApproval && approver.toLowerCase() === record.submittedBy.toLowerCase()) {
    throw new WorkflowError("The person who submitted a receipt cannot approve it.");
  }
  await recheck(record, deps, approver);
  if (hasBlockingIssue(record.issues)) {
    await deps.store.save(record);
    throw new WorkflowError("Fix the blocking issues before approving.");
  }
  buildBillBody(record, deps.config); // throws if the bill could not be built
  record.approval = { by: approver, at: new Date().toISOString() };
  transition(record, "APPROVED", approver);
  await deps.store.save(record);
}

export async function rejectReceipt(
  record: ReceiptRecord,
  by: string,
  reason: string,
  deps: { store: ReceiptStore },
): Promise<void> {
  if (record.state === "POSTED" || record.state === "AMBIGUOUS") {
    throw new WorkflowError(`Receipt is ${record.state}; handle it in Striven instead.`);
  }
  if (reason.trim().length < 10) throw new WorkflowError("Give a reason of at least 10 characters for the audit trail.");
  transition(record, "REJECTED", by, reason);
  await deps.store.save(record);
}

interface BillSearchRow {
  Id?: number;
  Memo?: string | null;
  TotalAmount?: number | null;
  DueDate?: string | null;
}

/** Bills for this vendor that carry this receipt's marker, or that look like the same purchase. */
export async function findExistingBills(
  record: ReceiptRecord,
  reader: StrivenReader,
): Promise<{ markedBillId: number | null; lookalikeBillIds: number[] }> {
  const vendorId = record.vendorMatch?.vendor?.id;
  const receipt = effectiveReceipt(record.extraction, record.corrections);
  if (vendorId === undefined) return { markedBillId: null, lookalikeBillIds: [] };

  const marker = idempotencyMarker(receiptIdempotencyKey(record.image.sha256));
  // A bill for this purchase cannot have been created before the purchase date.
  const filter: Record<string, unknown> = { VendorId: vendorId, SortExpression: "DateCreated", SortOrder: 2 };
  if (receipt.receiptDate !== null) filter.DateCreatedRange = { DateFrom: `${receipt.receiptDate}T00:00:00` };

  const rows: BillSearchRow[] = [];
  const pageSize = 100;
  for (let page = 0; page < MAX_BILL_SEARCH_PAGES; page += 1) {
    const result = await reader.search<unknown>("/v1/bills/search", {
      ...filter,
      PageIndex: page,
      PageSize: pageSize,
    });
    const { rows: data, totalCount } = searchRows<BillSearchRow>(result, "bill search");
    rows.push(...data);
    if (data.length < pageSize || rows.length >= (totalCount ?? 0)) break;
    if (page === MAX_BILL_SEARCH_PAGES - 1) {
      throw new WorkflowError("Too many bills to search for duplicates; post this receipt in Striven by hand.");
    }
  }
  const marked = rows.find((row) => typeof row.Id === "number" && row.Memo?.includes(marker));
  const totalCents = receipt.total === null ? null : toCents(receipt.total);
  const lookalikes = rows
    .filter(
      (row) =>
        typeof row.Id === "number" &&
        row !== marked &&
        totalCents !== null &&
        typeof row.TotalAmount === "number" &&
        toCents(row.TotalAmount) === totalCents,
    )
    .map((row) => row.Id as number);
  return { markedBillId: marked?.Id ?? null, lookalikeBillIds: lookalikes };
}

export async function postReceipt(
  record: ReceiptRecord,
  by: string,
  deps: {
    store: ReceiptStore;
    config: ReceiptsConfig;
    reader: StrivenReader;
    gate: StrivenWriteGate;
    confirmNotDuplicateOf?: number[];
  },
): Promise<WriteOutcome> {
  if (record.state !== "APPROVED" || !record.approval) {
    throw new WorkflowError(`Receipt is ${record.state}; only approved receipts can be posted.`);
  }
  const body = buildBillBody(record, deps.config);
  const key = receiptIdempotencyKey(record.image.sha256);
  const marker = idempotencyMarker(key);
  const expectedCents = toCents(effectiveReceipt(record.extraction, record.corrections).total ?? 0);

  const existing = await findExistingBills(record, deps.reader);
  const unconfirmed = existing.lookalikeBillIds.filter((id) => !(deps.confirmNotDuplicateOf ?? []).includes(id));
  if (existing.markedBillId === null && unconfirmed.length > 0) {
    throw new WorkflowError(
      `Possible duplicate: Striven bill(s) ${unconfirmed.join(", ")} have the same vendor and total. ` +
        "Check them in Striven, then post again confirming they are different purchases.",
    );
  }

  const outcome = await deps.gate.execute({
    workflow: "receipts",
    method: "POST",
    path: "/v1/bills",
    body: body as unknown as Record<string, unknown>,
    idempotencyKey: key,
    approvedBy: record.approval.by,
    searchBeforeCreate: async () => ({ existingId: (await findExistingBills(record, deps.reader)).markedBillId }),
    createdId: (response) => {
      const id = (toPascalKeys(response) as { Id?: unknown } | null)?.Id;
      return typeof id === "number" && Number.isInteger(id) && id > 0 ? id : null;
    },
    verify: async (billId) => {
      const bill = await deps.reader.get<{
        Vendor?: { Id?: number };
        Memo?: string | null;
        BillTotal?: number | null;
        TxnDate?: string | null;
      }>(`/v1/bills/${billId}`);
      const problems: string[] = [];
      if (bill.Vendor?.Id !== body.Vendor.Id) problems.push("vendor differs");
      if (!bill.Memo?.includes(marker)) problems.push("memo marker missing");
      if (typeof bill.BillTotal !== "number" || toCents(bill.BillTotal) !== expectedCents) problems.push("total differs");
      if (!bill.TxnDate?.startsWith(body.TxnDate.slice(0, 10))) problems.push("date differs");
      return problems.length === 0
        ? { ok: true, detail: "vendor, memo marker, total and date match" }
        : { ok: false, detail: `Bill ${billId} was created but does not match: ${problems.join(", ")}.` };
    },
  });

  const posting: NonNullable<ReceiptRecord["posting"]> = {
    idempotencyKey: key,
    attemptedAt: new Date().toISOString(),
    outcome: outcome.kind,
  };
  if ("recordId" in outcome && outcome.recordId !== undefined) posting.billId = outcome.recordId;
  if ("detail" in outcome) posting.detail = outcome.detail;
  if ("reason" in outcome) posting.detail = outcome.reason;
  record.posting = posting;

  if (outcome.kind === "CREATED_VERIFIED" || outcome.kind === "ALREADY_EXISTS") {
    transition(record, "POSTED", by, `Striven bill ${outcome.recordId}`);
  } else if (outcome.kind === "AMBIGUOUS") {
    transition(record, "AMBIGUOUS", by, outcome.detail);
  }
  await deps.store.save(record);
  return outcome;
}

/** After someone checks Striven by hand, record what they found for an AMBIGUOUS receipt. */
export async function resolveAmbiguous(
  record: ReceiptRecord,
  by: string,
  finding: { billId: number } | { notCreated: true },
  deps: { store: ReceiptStore; reader: StrivenReader },
): Promise<void> {
  if (record.state !== "AMBIGUOUS") throw new WorkflowError("Only AMBIGUOUS receipts need resolving.");
  if ("billId" in finding) {
    const bill = await deps.reader.get<{ Id?: number; Memo?: string | null }>(`/v1/bills/${finding.billId}`);
    const marker = idempotencyMarker(receiptIdempotencyKey(record.image.sha256));
    if (bill.Id !== finding.billId || !bill.Memo?.includes(marker)) {
      throw new WorkflowError(`Bill ${finding.billId} does not carry this receipt's marker ${marker}.`);
    }
    if (record.posting) record.posting.billId = finding.billId;
    transition(record, "POSTED", by, `confirmed Striven bill ${finding.billId} by hand`);
  } else {
    const existing = await findExistingBills(record, deps.reader);
    if (existing.markedBillId !== null) {
      throw new WorkflowError(`Striven bill ${existing.markedBillId} carries this receipt's marker; it was created.`);
    }
    transition(record, "APPROVED", by, "checked Striven: no bill was created");
  }
  await deps.store.save(record);
}
