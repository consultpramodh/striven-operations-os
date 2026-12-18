import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildBoard, moveJob, scheduleJob, type Job } from "../src/dispatch/board.js";
import { checklist, completeJob, FieldLedger, jobsFor, tickItem } from "../src/field/jobs.js";
import { createCustomer, createOpportunity, createServiceTask, receiveLead } from "../src/leads/workflow.js";
import type { LeadExtractor } from "../src/leads/extract.js";
import { phoneKey } from "../src/leads/match.js";
import type { LeadExtraction } from "../src/leads/schema.js";
import type { LeadRecord } from "../src/leads/types.js";
import { DEFAULT_OPS_CONFIG, parseOpsConfig, type OpsConfig } from "../src/ops/config.js";
import { JsonStore } from "../src/ops/store.js";
import { ageInvoices, workload } from "../src/owner/reports.js";
import { applyRun, approveRows, compareLine, parseCsv, readPriceList, startRun, type PriceRun } from "../src/pricelists/pricelist.js";
import { StrivenTokenManager } from "../src/striven/auth.js";
import { PascalCaseReader } from "../src/striven/casing.js";
import { StrivenReadOnlyClient } from "../src/striven/client.js";
import { ApiMeter } from "../src/striven/metrics.js";
import { AuditLedger, StrivenWriteGate, switchesFromEnv, type WriteRequest } from "../src/striven/write-gate.js";

const BASE = "https://api.striven.test";
const LIVE = { SOS_WRITES_ENABLED: "true", SOS_WRITE_WORKFLOWS: "leads,dispatch,field,pricelists" };
const DAY = "2026-12-18";

// ---------- a small fake Striven that answers in camelCase, like the live API ----------

type Rec = Record<string, unknown>;

function camel(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(camel);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k.charAt(0).toLowerCase() + k.slice(1), camel(v)]));
  }
  return value;
}

interface Fake {
  customers: Rec[];
  tasks: Map<number, Rec & { Assignments: Array<{ Id: number; Type: string }>; Checklist: Array<{ Id: number; Name: string; Notes: string }> }>;
  opportunities: Rec[];
  items: Map<number, Rec>;
  invoices: Rec[];
  writes: string[];
  nextId: number;
}

function fakeStriven(): Fake {
  const task = (id: number, title: string, techs: number[], start: string | null) => ({
    Id: id,
    Title: title,
    Type: { Id: 10, Name: "Service" },
    Status: { Id: 1, Name: "Open" },
    Customer: { Id: 501, Name: "Linda Ferris" },
    StartDateTime: start,
    Assignments: techs.map((Id) => ({ Id, Type: "employee" })),
    Checklist: [
      { Id: 1, Name: "Check gas pressure", Notes: "" },
      { Id: 2, Name: "CO test", Notes: "" },
    ],
  });
  return {
    customers: [
      { Id: 501, Name: "Linda Ferris", PhoneNumber: "(250) 555-0142" },
      { Id: 502, Name: "Gord Albright", PhoneNumber: "250-555-0119" },
    ],
    tasks: new Map([
      [900, task(900, "Annual service", [11], `${DAY}T08:00:00`)],
      [901, task(901, "Pilot repair", [], null)],
      [902, task(902, "Install", [12], `${DAY}T13:30:00`)],
    ]),
    opportunities: [],
    items: new Map([
      [70, { Id: 70, Name: "Linear 60 insert", ItemNumber: "NH-LX60", ItemType: { Id: 1, Name: "Inventory" }, Cost: 3890, Price: 5835, Active: true, QtyOnHand: 2 }],
      [71, { Id: 71, Name: "Blower kit", ItemNumber: "NH-BK-01", ItemType: { Id: 1, Name: "Inventory" }, Cost: 289, Price: 433.5, Active: true }],
      [72, { Id: 72, Name: "Glass 36", ItemNumber: "NH-GL-36", ItemType: { Id: 1, Name: "Inventory" }, Cost: 342, Price: 513, Active: true }],
    ]),
    invoices: [],
    writes: [],
    nextId: 1000,
  };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(camel(body)), { status, headers: { "content-type": "application/json" } });

function route(f: Fake, method: string, path: string, body: unknown): Response {
  const b = (body ?? {}) as Rec;
  const page = (rows: unknown[]) => json({ TotalCount: rows.length, Data: rows });
  let m: RegExpMatchArray | null;
  if (method !== "GET" && !path.endsWith("/search")) f.writes.push(`${method} ${path}`);

  if (path === "/v1/customers/search") {
    const phone = typeof b.Phone === "string" ? b.Phone : null;
    const name = typeof b.Name === "string" ? b.Name.toLowerCase() : null;
    return page(f.customers.filter((c) => (phone ? String(c.PhoneNumber).replace(/\D/g, "").includes(phone) : name ? String(c.Name).toLowerCase().includes(name) : true)));
  }
  if ((m = path.match(/^\/v1\/customers\/(\d+)$/))) {
    const c = f.customers.find((x) => x.Id === Number(m?.[1]));
    return c ? json(c) : json({ message: "not found" }, 404);
  }
  if (path === "/v1/customers/create") {
    const c = { Id: f.nextId++, Name: b.CustomerName ?? `${b.FirstName} ${b.LastName}`, PhoneNumber: b.Phone };
    f.customers.push(c);
    return json(c);
  }
  if (path === "/v2/tasks/search") {
    const title = typeof b.Title === "string" ? b.Title : null;
    const rows = [...f.tasks.values()].filter((t) => (title ? String(t.Title).includes(title) : true)).map((t) => ({ Id: t.Id, Title: t.Title, Status: t.Status }));
    return page(rows);
  }
  if (path === "/v2/tasks" && method === "POST") {
    const id = f.nextId++;
    f.tasks.set(id, { Id: id, Title: b.Title, Type: b.Type, Status: { Id: 1, Name: "Open" }, Customer: b.Customer, StartDateTime: null, Assignments: [], Checklist: [] } as never);
    return json({ Id: id });
  }
  if ((m = path.match(/^\/v2\/tasks\/(\d+)$/))) {
    const t = f.tasks.get(Number(m[1]));
    if (!t) return json({}, 404);
    if (method === "PATCH") {
      t.StartDateTime = b.StartDateTime;
      return new Response("", { status: 200 });
    }
    const { Checklist: _c, ...detail } = t;
    return json(detail);
  }
  if ((m = path.match(/^\/v2\/tasks\/(\d+)\/assignments$/))) {
    const t = f.tasks.get(Number(m[1]));
    if (!t) return json({}, 404);
    if (method === "POST") t.Assignments.push({ Id: Number(b.Id), Type: String(b.Type) });
    if (method === "DELETE") t.Assignments = t.Assignments.filter((a) => a.Id !== b.Id);
    return method === "GET" ? json(t.Assignments) : new Response("", { status: 200 });
  }
  if ((m = path.match(/^\/v2\/tasks\/(\d+)\/checklist-items(?:\/(\d+))?$/))) {
    const t = f.tasks.get(Number(m[1]));
    if (!t) return json({}, 404);
    if (method === "POST") {
      const item = t.Checklist.find((i) => i.Id === Number(m?.[2]));
      if (item) item.Notes = typeof body === "string" ? body : "";
      return new Response("", { status: 200 });
    }
    return json(t.Checklist);
  }
  if ((m = path.match(/^\/v2\/tasks\/(\d+)\/mark-done$/))) {
    const t = f.tasks.get(Number(m[1]));
    if (t) t.Status = { Id: 3, Name: "Done" };
    return new Response("", { status: 200 });
  }
  if (path === "/v1/opportunities/search") return page(f.opportunities.filter((o) => String(o.Title).includes(String(b.Title ?? ""))));
  if (path === "/v1/opportunities") {
    const o = { Id: f.nextId++, ...b };
    f.opportunities.push(o);
    return json(o);
  }
  if ((m = path.match(/^\/v1\/opportunities\/(\d+)$/))) return json(f.opportunities.find((o) => o.Id === Number(m?.[1])) ?? {});
  if (path === "/v1/items/search") {
    const sku = String(b.ItemNumber ?? "").toLowerCase();
    return page([...f.items.values()].filter((i) => String(i.ItemNumber).toLowerCase().includes(sku)));
  }
  if ((m = path.match(/^\/v1\/items\/(\d+)$/))) return json(f.items.get(Number(m[1])) ?? {});
  if (path === "/v1/items" && method === "POST") {
    const id = Number(b.Id);
    f.items.set(id, { ...b, Active: true });
    return json(f.items.get(id));
  }
  if (path === "/v1/invoices/search") return page(f.invoices);
  return json({ message: `fake has no route ${method} ${path}` }, 404);
}

function install(f: Fake): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/accesstoken")) return new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }), { status: 200 });
    const raw = init?.body ? JSON.parse(String(init.body)) : undefined;
    return route(f, init?.method ?? "GET", url.pathname, raw);
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

async function world(env: NodeJS.ProcessEnv = LIVE) {
  const dir = await mkdtemp(join(tmpdir(), "ops-test-"));
  const tokens = new StrivenTokenManager(BASE, "id", "secret");
  const meter = new ApiMeter();
  const reader = new PascalCaseReader(new StrivenReadOnlyClient(BASE, tokens, meter));
  const gate = new StrivenWriteGate(BASE, tokens, meter, switchesFromEnv(env), new AuditLedger(join(dir, "ledger.jsonl")));
  return { dir, reader, gate };
}

const config: OpsConfig = parseOpsConfig({
  technicians: [
    { employeeId: 11, name: "Marc" },
    { employeeId: 12, name: "Devin" },
  ],
  jobTaskTypeIds: [10],
  serviceTaskTypeId: 10,
  quoteOpportunityTypeId: 4,
});

// ---------- write gate ----------

function req(overrides: Partial<WriteRequest>): WriteRequest {
  return {
    workflow: "dispatch",
    method: "PATCH",
    mode: "change",
    path: "/v2/tasks/5",
    body: { StartDateTime: "2026-12-18T10:00:00" },
    idempotencyKey: "0123456789abcdef0123",
    approvedBy: "Dispatcher",
    searchBeforeCreate: async () => ({ existingId: null }),
    verify: async () => ({ ok: true, detail: "ok" }),
    createdId: () => 5,
    ...overrides,
  };
}

test("gate: changes are allowed only on listed paths, modes, fields and body shapes", async () => {
  const { gate } = await world();
  assert.equal(gate.preflight(req({})).allowed, true);
  assert.equal(gate.preflight(req({ body: { StartDateTime: "x", Title: "renamed" } })).allowed, false);
  assert.equal(gate.preflight(req({ mode: "create" })).allowed, false);
  assert.equal(gate.preflight(req({ method: "DELETE", path: "/v2/tasks/5" })).allowed, false);
  assert.equal(gate.preflight(req({ workflow: "field", method: "POST", path: "/v2/tasks/5/checklist-items/2", body: "note" })).allowed, true);
  assert.equal(gate.preflight(req({ workflow: "field", method: "POST", path: "/v2/tasks/5/checklist-items/2", body: { Notes: "x" } })).allowed, false);
  assert.equal(gate.preflight(req({ workflow: "leads", method: "POST", mode: "create", path: "/v2/tasks", body: { Id: 1, Title: "x" } })).allowed, false);
  assert.equal(gate.preflight(req({ workflow: "leads", method: "POST", mode: "create", path: "/v2/tasks/5/mark-done", body: [] })).allowed, false);
});

test("gate: a change already in place is not sent again", async () => {
  const f = fakeStriven();
  const restore = install(f);
  try {
    const { gate } = await world();
    const outcome = await gate.execute(req({ searchBeforeCreate: async () => ({ existingId: 5 }) }));
    assert.equal(outcome.kind, "ALREADY_EXISTS");
    assert.deepEqual(f.writes, []);
  } finally {
    restore();
  }
});

// ---------- leads ----------

function extraction(overrides: Partial<LeadExtraction> = {}): LeadExtraction {
  return {
    first_name: "Linda",
    last_name: "Ferris",
    company: null,
    phone: "250 555 0142",
    email: null,
    address: null,
    intent: "service",
    urgency: "soon",
    safety_concern: false,
    summary: "Gas insert pilot goes out after ten minutes. Family visiting Saturday.",
    product_mentioned: "Gas insert",
    preferred_times: null,
    ...overrides,
  };
}

const extractor = (e: LeadExtraction): LeadExtractor => ({ extract: async () => e });

test("phone numbers compare on their last 10 digits", () => {
  assert.equal(phoneKey("+1 (250) 555-0142"), "2505550142");
  assert.equal(phoneKey("555-0142"), null);
});

test("leads: a known caller matches by phone and becomes one service task, however often it is sent", async () => {
  const f = fakeStriven();
  const restore = install(f);
  try {
    const { dir, reader, gate } = await world();
    const store = new JsonStore<LeadRecord>(join(dir, "leads"), "L");
    const lead = await receiveLead({ text: "voicemail text", source: "voicemail", by: "Office" }, { store, reader, config, extractor: extractor(extraction()) });
    assert.equal(lead.match.status, "MATCHED");
    assert.equal(lead.match.customer?.id, 501);

    const dry = await world({});
    assert.equal((await createServiceTask(lead, "Office", { store, reader, config, gate: dry.gate })).kind, "DRY_RUN");
    assert.deepEqual(f.writes, []);

    const first = await createServiceTask(lead, "Office", { store, reader, config, gate });
    assert.equal(first.kind, "CREATED_VERIFIED");
    const again = await createServiceTask(lead, "Office", { store, reader, config, gate });
    assert.equal(again.kind, "ALREADY_EXISTS");
    assert.equal(f.writes.filter((w) => w === "POST /v2/tasks").length, 1);
    assert.equal((await store.get(lead.id)).state, "ACTIONED");
  } finally {
    restore();
  }
});

test("leads: a safety concern is never booked as a normal visit", async () => {
  const f = fakeStriven();
  const restore = install(f);
  try {
    const { dir, reader, gate } = await world();
    const store = new JsonStore<LeadRecord>(join(dir, "leads"), "L");
    const lead = await receiveLead({ text: "smell gas", source: "phone", by: "Office" }, { store, reader, config, extractor: extractor(extraction({ safety_concern: true })) });
    assert.equal(lead.state, "NEEDS_REVIEW");
    await assert.rejects(createServiceTask(lead, "Office", { store, reader, config, gate }), /safety/);
    assert.deepEqual(f.writes, []);
  } finally {
    restore();
  }
});

test("leads: a new caller becomes a customer only after a phone search, then gets a quote opportunity", async () => {
  const f = fakeStriven();
  const restore = install(f);
  try {
    const { dir, reader, gate } = await world();
    const store = new JsonStore<LeadRecord>(join(dir, "leads"), "L");
    const e = extraction({ first_name: "Raj", last_name: "Mehta", phone: "250-555-0177", intent: "quote", product_mentioned: "Linear gas fireplace 60 inch" });
    const lead = await receiveLead({ text: "web form", source: "web-form", by: "Office" }, { store, reader, config, extractor: extractor(e) });
    assert.equal(lead.match.status, "NOT_FOUND");
    await assert.rejects(createOpportunity(lead, "Office", { store, reader, config, gate }), /Confirm which Striven customer/);
    assert.equal((await createCustomer(lead, "Office", { store, reader, config, gate })).kind, "CREATED_VERIFIED");
    assert.equal(lead.match.status, "CONFIRMED");
    assert.equal((await createOpportunity(lead, "Office", { store, reader, config, gate })).kind, "CREATED_VERIFIED");
    assert.equal(f.opportunities.length, 1);
    assert.match(String(f.opportunities[0]?.Title), new RegExp(lead.id));
  } finally {
    restore();
  }
});

// ---------- dispatch ----------

test("dispatch: the board splits unassigned, unscheduled and each technician's day", () => {
  const jobs: Job[] = [
    { id: 1, title: "a", type: "", status: "", customer: null, customerId: null, location: null, start: `${DAY}T09:00:00`, techIds: [11] },
    { id: 2, title: "b", type: "", status: "", customer: null, customerId: null, location: null, start: null, techIds: [] },
    { id: 3, title: "c", type: "", status: "", customer: null, customerId: null, location: null, start: null, techIds: [12] },
    { id: 4, title: "d", type: "", status: "", customer: null, customerId: null, location: null, start: "2026-12-19T09:00:00", techIds: [11] },
  ];
  const board = buildBoard(jobs, config, DAY);
  assert.deepEqual(board.unassigned.map((j) => j.id), [2]);
  assert.deepEqual(board.unscheduled.map((j) => j.id), [3]);
  assert.deepEqual(board.byTech.map((c) => c.jobs.map((j) => j.id)), [[1], []]);
});

test("dispatch: moving a job adds the new technician, removes the old one, and a repeat does nothing", async () => {
  const f = fakeStriven();
  const restore = install(f);
  try {
    const { reader, gate } = await world();
    const first = await moveJob(900, 12, "Dispatcher", { reader, gate, config });
    assert.deepEqual(first.map((o) => o.kind), ["CREATED_VERIFIED", "CREATED_VERIFIED"]);
    assert.deepEqual(f.tasks.get(900)?.Assignments.map((a) => a.Id), [12]);
    const writes = f.writes.length;
    const again = await moveJob(900, 12, "Dispatcher", { reader, gate, config });
    assert.deepEqual(again.map((o) => o.kind), ["ALREADY_EXISTS"]);
    assert.equal(f.writes.length, writes);
    await assert.rejects(moveJob(900, 99, "Dispatcher", { reader, gate, config }), /not a technician/);
  } finally {
    restore();
  }
});

test("dispatch: scheduling sets the start time and checks the format", async () => {
  const f = fakeStriven();
  const restore = install(f);
  try {
    const { reader, gate } = await world();
    assert.equal((await scheduleJob(901, `${DAY}T10:30`, "Dispatcher", { reader, gate })).kind, "CREATED_VERIFIED");
    assert.equal(f.tasks.get(901)?.StartDateTime, `${DAY}T10:30:00`);
    await assert.rejects(scheduleJob(901, "tomorrow", "Dispatcher", { reader, gate }), /Start must look like/);
  } finally {
    restore();
  }
});

// ---------- field app ----------

test("field: a technician sees only their jobs, ticks items once even if the phone replays, and completes the job", async () => {
  const f = fakeStriven();
  const restore = install(f);
  try {
    const { dir, reader, gate } = await world();
    const ledger = new FieldLedger(join(dir, "field.jsonl"));
    assert.deepEqual((await jobsFor(reader, config, 11, DAY)).map((j) => j.id), [900]);
    assert.equal((await checklist(reader, 900)).length, 2);

    const tick = { taskId: 900, itemId: 1, notes: "3.5 in WC", employeeId: 11, clientActionId: "phone-abc-1" };
    assert.equal((await tickItem(tick, { reader, gate, config, ledger })).kind, "CREATED_VERIFIED");
    assert.equal((await tickItem(tick, { reader, gate, config, ledger })).kind, "ALREADY_EXISTS");
    assert.equal(f.writes.filter((w) => w.includes("checklist-items")).length, 1);

    await assert.rejects(tickItem({ ...tick, employeeId: 12 }, { reader, gate, config, ledger }), /not assigned to you/);
    assert.equal((await completeJob({ taskId: 900, employeeId: 11 }, { reader, gate, config })).kind, "CREATED_VERIFIED");
    assert.equal((await completeJob({ taskId: 900, employeeId: 11 }, { reader, gate, config })).kind, "ALREADY_EXISTS");
  } finally {
    restore();
  }
});

// ---------- price lists ----------

test("price lists: CSV with quotes, header detection and skipped lines", () => {
  assert.deepEqual(parseCsv('a,"b, c","d ""e"""\r\n1,2,3\n'), [["a", "b, c", 'd "e"'], ["1", "2", "3"]]);
  const { lines, skipped } = readPriceList('Item Number,Description,Dealer Cost\nNH-LX60,"Linear 60"" insert","$4,120.00"\nNH-X,,abc\nNH-LX60,dup,1\n');
  assert.deepEqual(lines, [{ sku: "NH-LX60", name: 'Linear 60" insert', cost: 4120 }]);
  assert.deepEqual(skipped.map((s) => s.reason), ["cost is not a positive amount", "SKU NH-LX60 appears twice"]);
  assert.throws(() => readPriceList("Name,Qty\nx,1"), /SKU/);
});

test("price lists: keep-margin pricing, review flags and items Striven does not have", () => {
  const item = { Id: 1, ItemNumber: "A1", Cost: 100, Price: 150, Active: true };
  const up = compareLine({ sku: "a1", name: "", cost: 105 }, [item], config);
  assert.equal(up.kind, "UP");
  assert.equal(up.newPrice, 157.5);
  assert.equal(up.needsReview, false);
  assert.equal(compareLine({ sku: "A1", name: "", cost: 140 }, [item], config).needsReview, true);
  assert.equal(compareLine({ sku: "B2", name: "", cost: 1 }, [item], config).kind, "NOT_IN_STRIVEN");
  assert.equal(compareLine({ sku: "A1", name: "", cost: 1 }, [item, { ...item, Id: 2 }], config).kind, "AMBIGUOUS");
});

test("price lists: only approved lines are applied, nothing but cost and price changes, and stale items are skipped", async () => {
  const f = fakeStriven();
  const restore = install(f);
  try {
    const { dir, reader, gate } = await world();
    const store = new JsonStore<PriceRun>(join(dir, "prices"), "P");
    const csv = "SKU,Cost\nNH-LX60,4120\nNH-BK-01,305\nNH-GL-36,329\nNEW-1,10\n";
    const { run } = await startRun({ csv, fileName: "jan.csv", vendor: "Northfield", by: "Owner" }, { reader, config, store });
    assert.deepEqual(run.rows.map((r) => r.kind), ["UP", "UP", "DOWN", "NOT_IN_STRIVEN"]);

    f.items.set(72, { ...(f.items.get(72) as Rec), Cost: 350 }); // someone edits the glass in Striven meanwhile
    const before = JSON.stringify(f.items.get(70));
    const result = await applyRun(run, "Owner", { reader, gate, store });
    assert.deepEqual(result, { applied: 2, skipped: 1, problems: 0 });
    const after = f.items.get(70) as Rec;
    assert.equal(after.Cost, 4120);
    assert.equal(after.Price, 6180);
    assert.equal(after.Name, JSON.parse(before).Name);
    assert.equal("QtyOnHand" in after, false, "read-only fields are not sent back");
    assert.match(String(run.rows[2]?.result), /changed in Striven/);

    const big = (await startRun({ csv: "SKU,Cost\nNH-BK-01,500\n", fileName: "b.csv", vendor: "N", by: "Owner" }, { reader, config, store })).run;
    assert.equal(big.rows[0]?.needsReview, true);
    assert.deepEqual(await applyRun(big, "Owner", { reader, gate, store }), { applied: 0, skipped: 1, problems: 0 });
    await approveRows(big, ["NH-BK-01"], "Owner", store);
    assert.deepEqual(await applyRun(big, "Owner", { reader, gate, store }), { applied: 1, skipped: 0, problems: 0 });
  } finally {
    restore();
  }
});

// ---------- owner ----------

test("owner: invoices age into buckets by days past due", () => {
  const r = ageInvoices(
    [
      { Customer: { Name: "A" }, DueDate: "2026-12-20T00:00:00", OpenBalance: 100 },
      { Customer: { Name: "B" }, DueDate: "2026-12-01T00:00:00", OpenBalance: 50.5 },
      { Customer: { Name: "B" }, DueDate: "2026-08-01T00:00:00", OpenBalance: 20 },
      { Customer: { Name: "C" }, DueDate: "2026-10-10T00:00:00", OpenBalance: 0 },
    ],
    DAY,
  );
  assert.deepEqual(r.buckets.map((b) => b.total), [100, 50.5, 0, 0, 20]);
  assert.equal(r.totalOpen, 170.5);
  assert.deepEqual(r.topOverdue, [{ customer: "B", overdue: 70.5, oldestDays: 139 }]);
});

test("owner: workload counts each technician's jobs on the next working days", () => {
  const jobs: Job[] = [
    { id: 1, title: "", type: "", status: "", customer: null, customerId: null, location: null, start: `${DAY}T09:00:00`, techIds: [11] },
    { id: 2, title: "", type: "", status: "", customer: null, customerId: null, location: null, start: null, techIds: [] },
  ];
  const w = workload(jobs, config, new Date(2026, 11, 18), 3);
  assert.deepEqual(w.days, ["2026-12-18", "2026-12-21", "2026-12-22"]);
  assert.deepEqual(w.rows[0]?.perDay, [1, 0, 0]);
  assert.equal(w.unassigned, 1);
});

test("ops config: defaults, and bad IDs are refused", () => {
  assert.deepEqual(parseOpsConfig({}).technicians, []);
  assert.equal(DEFAULT_OPS_CONFIG.pricing.rule, "keep-margin");
  assert.throws(() => parseOpsConfig({ technicians: [{ employeeId: "11", name: "x" }] }), /positive integer/);
  assert.throws(() => parseOpsConfig({ pricing: { rule: "cheap" } }), /pricing.rule/);
});
