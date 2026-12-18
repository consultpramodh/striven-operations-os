import { actionKey } from "../ops/keys.js";
import type { OpsConfig } from "../ops/config.js";
import type { JsonStore } from "../ops/store.js";
import { searchRows, toPascalKeys, type StrivenReadApi } from "../striven/casing.js";
import type { StrivenWriteGate, WriteOutcome } from "../striven/write-gate.js";
import type { LeadExtractor } from "./extract.js";
import { matchCustomer, phoneKey } from "./match.js";
import { type CustomerRef, type LeadAction, type LeadRecord, type LeadSource } from "./types.js";

export interface LeadDeps {
  store: JsonStore<LeadRecord>;
  reader: StrivenReadApi;
  config: OpsConfig;
}

const MAX_TEXT = 20_000;

function stamp(record: LeadRecord, by: string, note: string): void {
  record.history.push({ at: new Date().toISOString(), by, note });
}

/** Records an incoming message, reads it with Claude, and looks the caller up in Striven. */
export async function receiveLead(
  input: { text: string; source: LeadSource; by: string },
  deps: LeadDeps & { extractor: LeadExtractor },
): Promise<LeadRecord> {
  const text = input.text.trim();
  if (!text) throw new Error("The message is empty.");
  if (text.length > MAX_TEXT) throw new Error("The message is too long; paste the relevant part.");
  const record: LeadRecord = {
    id: deps.store.newId(),
    source: input.source,
    receivedAt: new Date().toISOString(),
    text,
    extraction: null,
    match: { status: "NOT_FOUND", candidates: [], how: "none" },
    state: "NEW",
    actions: [],
    history: [],
  };
  stamp(record, input.by, `received from ${input.source}`);
  await deps.store.save(record);

  try {
    record.extraction = await deps.extractor.extract(text, input.source);
  } catch (error) {
    record.state = "NEEDS_REVIEW";
    stamp(record, "system", `could not read the message: ${error instanceof Error ? error.message : String(error)}`);
    await deps.store.save(record);
    return record;
  }
  const e = record.extraction;
  record.match = await matchCustomer(deps.reader, {
    phone: e.phone,
    firstName: e.first_name,
    lastName: e.last_name,
    company: e.company,
  });
  record.state = e.safety_concern || record.match.status !== "MATCHED" ? "NEEDS_REVIEW" : "NEW";
  stamp(record, "system", `read as ${e.intent}, ${e.urgency}; customer ${record.match.status.toLowerCase()}`);
  await deps.store.save(record);
  return record;
}

/** A person picks the right Striven customer from the candidates (or any customer by ID). */
export async function confirmCustomer(record: LeadRecord, customerId: number, by: string, deps: LeadDeps): Promise<LeadRecord> {
  const detail = toPascalKeys(await deps.reader.get<unknown>(`/v1/customers/${customerId}`)) as { Id?: number; Name?: string };
  if (detail.Id !== customerId || typeof detail.Name !== "string") throw new Error(`Striven has no customer ${customerId}.`);
  record.match = { status: "CONFIRMED", customer: { id: customerId, name: detail.Name }, candidates: [], how: "person" };
  if (record.state === "NEEDS_REVIEW" && !record.extraction?.safety_concern) record.state = "NEW";
  stamp(record, by, `confirmed customer ${detail.Name} (${customerId})`);
  await deps.store.save(record);
  return record;
}

function customerOf(record: LeadRecord): CustomerRef {
  const status = record.match.status;
  if ((status !== "MATCHED" && status !== "CONFIRMED") || !record.match.customer) {
    throw new Error("Confirm which Striven customer this is first, or create the customer.");
  }
  return record.match.customer;
}

function tag(record: LeadRecord): string {
  return `[${record.id}]`;
}

function shortTitle(text: string, max = 60): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function describe(record: LeadRecord): string {
  const e = record.extraction;
  const lines = [
    e?.summary ?? "",
    e?.product_mentioned ? `Appliance: ${e.product_mentioned}` : "",
    e?.address ? `Address given: ${e.address}` : "",
    e?.preferred_times ? `Preferred times: ${e.preferred_times}` : "",
    e?.phone ? `Callback: ${e.phone}` : "",
    `From ${record.source}, lead ${record.id}.`,
  ];
  return lines.filter(Boolean).join("\n");
}

async function recordAction(record: LeadRecord, action: Pick<LeadAction, "kind" | "by">, outcome: WriteOutcome, deps: LeadDeps): Promise<WriteOutcome> {
  const id = "recordId" in outcome ? outcome.recordId : undefined;
  record.actions.push({ ...action, outcome: outcome.kind, ...(id === undefined ? {} : { strivenId: id }), at: new Date().toISOString() });
  if (outcome.kind === "CREATED_VERIFIED" || outcome.kind === "ALREADY_EXISTS") {
    if (action.kind !== "customer") record.state = "ACTIONED";
  } else if (outcome.kind === "AMBIGUOUS") {
    record.state = "AMBIGUOUS";
  }
  stamp(record, action.by, `${action.kind}: ${outcome.kind}`);
  await deps.store.save(record);
  return outcome;
}

/** Service call -> an unassigned service task on the dispatch board. */
export async function createServiceTask(record: LeadRecord, by: string, deps: LeadDeps & { gate: StrivenWriteGate }): Promise<WriteOutcome> {
  if (deps.config.serviceTaskTypeId === null) throw new Error("serviceTaskTypeId is not set in the ops config.");
  if (record.extraction?.safety_concern) throw new Error("This message mentions a safety concern; handle it by phone first.");
  const customer = customerOf(record);
  const title = `${shortTitle(record.extraction?.summary ?? "Service call", 70)} ${tag(record)}`;
  const outcome = await deps.gate.execute({
    workflow: "leads",
    method: "POST",
    path: "/v2/tasks",
    body: {
      Title: title,
      Type: { Id: deps.config.serviceTaskTypeId },
      Customer: { Id: customer.id },
      Description: describe(record),
    },
    idempotencyKey: actionKey("lead-task", record.id),
    approvedBy: by,
    searchBeforeCreate: async () => {
      const found = searchRows<{ Id?: number; Title?: string }>(
        await deps.reader.search("/v2/tasks/search", { Title: tag(record), Customer: { Id: customer.id }, PageIndex: 0, PageSize: 20 }),
        "task search",
      ).rows.filter((row) => row.Title?.includes(tag(record)));
      return { existingId: found[0]?.Id ?? null };
    },
    createdId: (response) => numericId(response),
    verify: async (taskId) => {
      const task = toPascalKeys(await deps.reader.get<unknown>(`/v2/tasks/${taskId}`)) as { Title?: string; Customer?: { Id?: number } };
      const ok = Boolean(task.Title?.includes(tag(record))) && task.Customer?.Id === customer.id;
      return { ok, detail: ok ? `task ${taskId} created for ${customer.name}` : `task ${taskId} does not show this lead or customer` };
    },
  });
  return recordAction(record, { kind: "service-task", by }, outcome, deps);
}

/** Quote request -> an opportunity for the sales team. */
export async function createOpportunity(record: LeadRecord, by: string, deps: LeadDeps & { gate: StrivenWriteGate }): Promise<WriteOutcome> {
  if (deps.config.quoteOpportunityTypeId === null) throw new Error("quoteOpportunityTypeId is not set in the ops config.");
  const customer = customerOf(record);
  const title = `${shortTitle(record.extraction?.product_mentioned ?? record.extraction?.summary ?? "Quote request", 70)} ${tag(record)}`;
  const outcome = await deps.gate.execute({
    workflow: "leads",
    method: "POST",
    path: "/v1/opportunities",
    body: { Title: title, Type: { Id: deps.config.quoteOpportunityTypeId }, Customer: { Id: customer.id }, Description: describe(record) },
    idempotencyKey: actionKey("lead-opportunity", record.id),
    approvedBy: by,
    searchBeforeCreate: async () => {
      const found = searchRows<{ Id?: number; Title?: string }>(
        await deps.reader.search("/v1/opportunities/search", { Title: tag(record), PageIndex: 0, PageSize: 20 }),
        "opportunity search",
      ).rows.filter((row) => row.Title?.includes(tag(record)));
      return { existingId: found[0]?.Id ?? null };
    },
    createdId: (response) => numericId(response),
    verify: async (oppId) => {
      const opp = toPascalKeys(await deps.reader.get<unknown>(`/v1/opportunities/${oppId}`)) as { Title?: string; Customer?: { Id?: number } };
      const ok = Boolean(opp.Title?.includes(tag(record))) && opp.Customer?.Id === customer.id;
      return { ok, detail: ok ? `opportunity ${oppId} created for ${customer.name}` : `opportunity ${oppId} does not show this lead or customer` };
    },
  });
  return recordAction(record, { kind: "opportunity", by }, outcome, deps);
}

/** A caller Striven does not know -> a new customer, but only when no customer has their phone number. */
export async function createCustomer(record: LeadRecord, by: string, deps: LeadDeps & { gate: StrivenWriteGate }): Promise<WriteOutcome> {
  const e = record.extraction;
  if (!e) throw new Error("This message has not been read yet.");
  if (record.match.status === "MATCHED" || record.match.status === "CONFIRMED") throw new Error("This caller already matches a Striven customer.");
  const key = phoneKey(e.phone);
  if (!key) throw new Error("A callback number is needed before creating a customer.");
  if (!e.company && !(e.first_name && e.last_name)) throw new Error("A first and last name, or a business name, is needed.");
  const body: Record<string, unknown> = e.company
    ? { CustomerName: e.company, Phone: key }
    : { FirstName: e.first_name, LastName: e.last_name, Phone: key };
  if (e.email) body.Email = e.email;
  const outcome = await deps.gate.execute({
    workflow: "leads",
    method: "POST",
    path: "/v1/customers/create",
    body,
    idempotencyKey: actionKey("lead-customer", record.id),
    approvedBy: by,
    searchBeforeCreate: async () => {
      const again = await matchCustomer(deps.reader, { phone: e.phone, firstName: null, lastName: null, company: null });
      return { existingId: again.customer?.id ?? again.candidates[0]?.id ?? null };
    },
    createdId: (response) => numericId(response),
    verify: async (customerId) => {
      const c = toPascalKeys(await deps.reader.get<unknown>(`/v1/customers/${customerId}`)) as { Id?: number; Name?: string };
      const ok = c.Id === customerId;
      if (ok && typeof c.Name === "string") {
        record.match = { status: "CONFIRMED", customer: { id: customerId, name: c.Name }, candidates: [], how: "person" };
      }
      return { ok, detail: ok ? `customer ${customerId} created` : `customer ${customerId} could not be read back` };
    },
  });
  if (outcome.kind === "ALREADY_EXISTS") {
    record.match = { status: "CANDIDATES", candidates: [{ id: outcome.recordId, name: `Customer ${outcome.recordId}` }], how: "phone" };
  }
  return recordAction(record, { kind: "customer", by }, outcome, deps);
}

export async function closeLead(record: LeadRecord, by: string, note: string, deps: LeadDeps): Promise<LeadRecord> {
  if (note.trim().length < 3) throw new Error("Say briefly how it was handled.");
  record.state = "CLOSED";
  stamp(record, by, `closed: ${note.trim()}`);
  await deps.store.save(record);
  return record;
}

function numericId(response: unknown): number | null {
  const id = (toPascalKeys(response) as { Id?: unknown } | null)?.Id;
  return typeof id === "number" && id > 0 ? id : null;
}
