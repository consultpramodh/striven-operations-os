import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { buildBoard, loadOpenJobs, moveJob, scheduleJob, type Job } from "../src/dispatch/board.js";
import { checklist, completeJob, FieldLedger, jobsFor, tickItem } from "../src/field/jobs.js";
import { createCustomer, createOpportunity, createServiceTask, receiveLead } from "../src/leads/workflow.js";
import type { LeadExtractor } from "../src/leads/extract.js";
import { phoneKey } from "../src/leads/match.js";
import type { LeadExtraction } from "../src/leads/schema.js";
import type { LeadRecord } from "../src/leads/types.js";
import { DEFAULT_OPS_CONFIG, parseOpsConfig, type OpsConfig } from "../src/ops/config.js";
import { runOpsReadiness } from "../src/ops/readiness.js";
import { JsonStore } from "../src/ops/store.js";
import { ageInvoices, workload } from "../src/owner/reports.js";
import { applyRun, approveRows, compareLine, parseCsv, readPriceList, startRun, type PriceRun } from "../src/pricelists/pricelist.js";
import { createApp } from "../src/server/app.js";
import { hashPin, Sessions, UserDirectory, type AppUser } from "../src/server/auth.js";
import { NullNotifier, openLink, WebhookNotifier } from "../src/ops/notify.js";
import { ProblemInbox } from "../src/ops/problems.js";
import { DEFAULT_RECEIPTS_CONFIG } from "../src/receipts/config.js";
import { ReceiptStore } from "../src/receipts/store.js";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { AuditLedger, switchesFromEnv, type WriteRequest } from "../src/striven/write-gate.js";

import { DAY, fakeStriven, install, world } from "./helpers/fake-striven.js";

const config: OpsConfig = parseOpsConfig({
  technicians: [
    { employeeId: 11, name: "Marc" },
    { employeeId: 12, name: "Devin" },
  ],
  jobTaskTypeIds: [10],
  serviceTaskTypeId: 10,
  quoteOpportunityTypeId: 4,
});

type Rec = Record<string, unknown>;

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
    assert.deepEqual(after.COGSGLAccount, { Id: 5, Name: "COGS" }, "live camelCase names go back under the model's spelling");
    assert.match(String(run.rows[2]?.result), /changed in Striven/);

    const big = (await startRun({ csv: "SKU,Cost\nNH-BK-01,500\n", fileName: "b.csv", vendor: "N", by: "Owner" }, { reader, config, store })).run;
    assert.equal(big.rows[0]?.needsReview, true);
    assert.deepEqual(await applyRun(big, "Owner", { reader, gate, store }), { applied: 0, skipped: 1, problems: 0 });
    await approveRows(big, ["NH-BK-01"], "Owner", store);
    assert.deepEqual(await applyRun(big, "Owner", { reader, gate, store }), { applied: 1, skipped: 0, problems: 0 });

    f.items.set(72, { ...(f.items.get(72) as Rec), Cost: 342, Mystery: 1 }); // a field this app does not know
    const odd = (await startRun({ csv: "SKU,Cost\nNH-GL-36,345\n", fileName: "c.csv", vendor: "N", by: "Owner" }, { reader, config, store })).run;
    const writesBefore = f.writes.length;
    assert.deepEqual(await applyRun(odd, "Owner", { reader, gate, store }), { applied: 0, skipped: 1, problems: 0 });
    assert.match(String(odd.rows[0]?.result), /does not know \(Mystery\)/);
    assert.equal(f.writes.length, writesBefore);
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

// ---------- the web app ----------

test("web app: sign-in, roles, request header, and a call that becomes a job", async () => {
  const f = fakeStriven();
  const restore = install(f);
  const { dir, reader, gate } = await world({});
  const users = new UserDirectory(
    [
      { name: "Owner", role: "owner", pin: hashPin("999999") },
      { name: "Office", role: "office", pin: hashPin("111111") },
      { name: "Marc", role: "tech", employeeId: 11, pin: hashPin("222222") },
    ],
    join(dir, "users.json"),
  );
  const notifier = new NullNotifier();
  const ledger = new AuditLedger(join(dir, "ledger.jsonl"));
  const handler = createApp({
    users,
    sessions: new Sessions("x".repeat(40)),
    notifier,
    problems: new ProblemInbox(ledger.path, join(dir, "acks.jsonl")),
    reader,
    gate,
    switches: switchesFromEnv({}),
    ops: config,
    receiptsConfig: DEFAULT_RECEIPTS_CONFIG,
    leads: new JsonStore<LeadRecord>(join(dir, "leads"), "L"),
    prices: new JsonStore<PriceRun>(join(dir, "prices"), "P"),
    receipts: new ReceiptStore(join(dir, "receipts")),
    fieldLedger: new FieldLedger(join(dir, "field.jsonl")),
    leadExtractor: extractor(extraction()),
    receiptExtractor: { model: "fake", extract: async () => { throw new Error("not used"); } },
    webDir: join(process.cwd(), "web"),
    secureCookie: false,
  });
  const server = createServer((req, res) => void handler(req, res));
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (path: string, body?: unknown, cookie = "", header = true) => {
    const res = await fetch(base + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...(header ? { "X-Requested-With": "sos" } : {}), ...(cookie ? { Cookie: cookie } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, unknown> | null, cookie: res.headers.get("set-cookie")?.split(";")[0] ?? "", res };
  };
  try {
    const page = await fetch(`${base}/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-security-policy") ?? "", /default-src 'self'/);
    assert.equal((await fetch(`${base}/../package.json`)).status, 404);
    assert.deepEqual(await (await fetch(`${base}/healthz`)).json(), { ok: true });

    assert.equal((await call("/api/me")).status, 401);
    assert.equal((await call("/api/login", { name: "Office", pin: "000000" })).status, 401);
    assert.equal((await call("/api/login", { name: "Office", pin: "111111" }, "", false)).status, 403);
    const office = (await call("/api/login", { name: "office", pin: "111111" })).cookie;
    const tech = (await call("/api/login", { name: "Marc", pin: "222222" })).cookie;
    assert.match(office, /^sos_session=/);

    assert.equal((await call("/api/board", undefined, tech)).status, 403);
    assert.equal((await call(`/api/board?date=${DAY}`, undefined, office)).status, 200);
    const mine = await call(`/api/my/jobs?date=${DAY}`, undefined, tech);
    assert.deepEqual((mine.body as unknown as Array<{ id: number }>).map((j) => j.id), [900]);

    const lead = (await call("/api/leads", { source: "voicemail", text: "pilot keeps going out" }, office)).body as { id: string; match: { status: string } };
    assert.equal(lead.match.status, "MATCHED");
    const task = await call(`/api/leads/${lead.id}/task`, {}, office);
    assert.equal((task.body?.outcome as { kind: string }).kind, "DRY_RUN");
    assert.deepEqual(f.writes, []);
    assert.equal((await call(`/api/leads/${lead.id}/task`, {}, tech)).status, 403);
    assert.deepEqual(notifier.sent, []);

    // People: only the owner manages them; removing someone or changing a PIN ends their sessions.
    const owner = (await call("/api/login", { name: "Owner", pin: "999999" })).cookie;
    assert.equal((await call("/api/users", undefined, office)).status, 403);
    assert.equal((await call("/api/users", { name: "Devin", role: "tech", pin: "333333" }, owner)).status, 400, "a tech needs an employee ID");
    assert.equal((await call("/api/users", { name: "Devin", role: "tech", pin: "333333", employeeId: 12 }, owner)).status, 200);
    const listed = (await call("/api/users", undefined, owner)).body as { users: Array<{ name: string; pin?: string }> };
    assert.deepEqual(listed.users.map((u) => u.name), ["Owner", "Office", "Marc", "Devin"]);
    assert.ok(listed.users.every((u) => u.pin === undefined), "PIN hashes never leave the server");
    assert.equal((await call("/api/users", { name: "Marc", role: "tech", pin: "444444", employeeId: 11 }, owner)).status, 200);
    assert.equal((await call(`/api/my/jobs?date=${DAY}`, undefined, tech)).status, 401, "a PIN change ends the old session");
    assert.equal((await call("/api/users/remove", { name: "Office" }, owner)).status, 200);
    assert.equal((await call("/api/leads", undefined, office)).status, 401, "a removed person is signed out");
    assert.equal((await call("/api/users/remove", { name: "Owner" }, owner)).status, 400);
    assert.match(await readFile(join(dir, "users.json"), "utf8"), /"Devin"/);
    assert.deepEqual((await call("/api/alerts/test", {}, owner)).body, { configured: false, sent: false });
    assert.equal((await call("/api/alerts/test", {}, tech)).status, 401);
  } finally {
    server.close();
    restore();
  }
});

test("ops readiness reads type, employee and record shapes and keeps no emails", async () => {
  const f = fakeStriven();
  const restore = install(f);
  const previous = process.env.OPS_CONFIG;
  process.env.OPS_CONFIG = join("does-not-exist", "ops.config.json");
  try {
    const { reader } = await world();
    const { checks, report } = await runOpsReadiness(reader);
    const failed = checks.filter((c) => !c.ok && c.critical).map((c) => c.name);
    assert.deepEqual(failed, []);
    assert.deepEqual(report.taskTypes, [
      { id: 10, name: "Service", active: true },
      { id: 11, name: "Install", active: true },
    ]);
    assert.deepEqual(report.markDoneRequiredFields, { "11": ["Serial number"] });
    assert.deepEqual(report.opportunityTypes, [{ id: 3, name: "Quote" }]);
    assert.deepEqual(report.recentAssigneesByTaskType, { "10": { "11": 1, "12": 1 } });
    assert.deepEqual((report.opportunityTypeUsage as Array<{ id: number }>).map((o) => o.id), [3]);
    assert.ok(!JSON.stringify(report).includes("example.test"), "employee emails must not be kept");
    assert.deepEqual(f.writes, []);
  } finally {
    if (previous === undefined) delete process.env.OPS_CONFIG;
    else process.env.OPS_CONFIG = previous;
    restore();
  }
});

test("dispatch: open jobs are searched by type and status ID lists, and closed or other-type tasks stay off", async () => {
  const f = fakeStriven();
  const base = f.tasks.get(901) as Rec;
  f.tasks.set(950, { ...base, Id: 950, Title: "Old install", Status: { Id: 3, Name: "Done" }, Assignments: [], Checklist: [] } as never);
  f.tasks.set(951, { ...base, Id: 951, Title: "Warehouse", Type: { Id: 99, Name: "Warehouse Tasks" }, Assignments: [], Checklist: [] } as never);
  f.tasks.set(952, { ...base, Id: 952, Title: "Waiting on parts", Status: { Id: 4, Name: "On Hold" }, Assignments: [], Checklist: [] } as never);
  const restore = install(f);
  try {
    const { reader } = await world();
    const all = await loadOpenJobs(reader, config);
    assert.deepEqual(all.jobs.map((j) => j.id).sort(), [900, 901, 902, 952]);
    assert.equal(all.truncated, false);
    const openOnly = await loadOpenJobs(reader, { ...config, openTaskStatusIds: [1] });
    assert.deepEqual(openOnly.jobs.map((j) => j.id).sort(), [900, 901, 902]);
  } finally {
    restore();
  }
});

test("safety calls alert straight away, and failed writes wait in the problems inbox until dealt with", async () => {
  const f = fakeStriven();
  const restore = install(f);
  const { dir, reader, gate } = await world({});
  const notifier = new NullNotifier();
  const ledger = new AuditLedger(join(dir, "ledger.jsonl"));
  const alerts: string[] = [];
  ledger.onProblem((entry) => alerts.push(entry.outcome));
  const problems = new ProblemInbox(ledger.path, join(dir, "acks.jsonl"));
  const handler = createApp({
    users: new UserDirectory([{ name: "Office", role: "office", pin: hashPin("111111") }], null),
    sessions: new Sessions("x".repeat(40)),
    notifier,
    problems,
    reader,
    gate,
    switches: switchesFromEnv({}),
    ops: config,
    receiptsConfig: DEFAULT_RECEIPTS_CONFIG,
    leads: new JsonStore<LeadRecord>(join(dir, "leads"), "L"),
    prices: new JsonStore<PriceRun>(join(dir, "prices"), "P"),
    receipts: new ReceiptStore(join(dir, "receipts")),
    fieldLedger: new FieldLedger(join(dir, "field.jsonl")),
    leadExtractor: extractor(extraction({ safety_concern: true, summary: "Smells gas near the insert." })),
    receiptExtractor: { model: "fake", extract: async () => { throw new Error("not used"); } },
    webDir: join(process.cwd(), "web"),
    secureCookie: false,
  });
  const server = createServer((req, res) => void handler(req, res));
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = async (path: string, body: unknown, cookie = "") =>
    fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json", "X-Requested-With": "sos", ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) });
  try {
    const cookie = (await post("/api/login", { name: "Office", pin: "111111" })).headers.get("set-cookie")?.split(";")[0] ?? "";
    assert.equal((await post("/api/leads", { source: "phone", text: "smells gas" }, cookie)).status, 200);
    assert.equal(notifier.sent.length, 1);
    assert.match(notifier.sent[0] ?? "", /^\*SAFETY CALL: gas, CO or fire risk\*\nLinda Ferris, 250 555 0142\nSmells gas near the insert\./);

    await ledger.append({ at: "2026-12-18T10:00:00.000Z", workflow: "dispatch", method: "PATCH", path: "/v2/tasks/900", idempotencyKey: "k1", approvedBy: "Office", outcome: "AMBIGUOUS", detail: "timeout" });
    await ledger.append({ at: "2026-12-18T10:01:00.000Z", workflow: "dispatch", method: "PATCH", path: "/v2/tasks/901", idempotencyKey: "k2", approvedBy: "Office", outcome: "CREATED_VERIFIED", recordId: 901 });
    assert.deepEqual(alerts, ["AMBIGUOUS"]);
    const open = (await (await fetch(`${base}/api/problems`, { headers: { Cookie: cookie } })).json()) as Array<{ key: string; plain: string }>;
    assert.equal(open.length, 1);
    assert.match(open[0]?.plain ?? "", /Check Striven/);
    assert.equal((await post("/api/problems/ack", { key: open[0]?.key, note: "Checked: it saved" }, cookie)).status, 200);
    assert.deepEqual(await problems.open(), []);
    assert.equal((await post("/api/problems/ack", { key: open[0]?.key, note: "again" }, cookie)).status, 400);
  } finally {
    server.close();
    restore();
  }
});

test("sign-in lockouts survive a restart", async () => {
  const { dir } = await world({});
  const users = new UserDirectory([{ name: "Office", role: "office", pin: hashPin("111111") }], null);
  const path = join(dir, "lockouts.json");
  const first = new Sessions("x".repeat(40), path);
  for (let i = 0; i < 5; i += 1) assert.equal(first.login(users, "Office", "000000"), null);
  await first.settled();
  const second = new Sessions("x".repeat(40), path);
  assert.throws(() => second.login(users, "Office", "111111"), /Too many wrong PINs/);
});

test("alerts: Google Chat webhook gets a text message, failures never throw, and links use the public address", async () => {
  const url = "https://chat.googleapis.com/v1/spaces/AAA/messages?key=k&token=t";
  assert.throws(() => new WebhookNotifier("http://chat.googleapis.com/x"), /https/);
  const original = globalThis.fetch;
  const seen: Array<{ url: string; body: unknown; type: string | null }> = [];
  try {
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(input), body: JSON.parse(String(init?.body)), type: new Headers(init?.headers).get("content-type") });
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    assert.equal(await new WebhookNotifier(url).send("*SAFETY CALL*\nLinda"), true);
    assert.deepEqual(seen[0], { url, body: { text: "*SAFETY CALL*\nLinda" }, type: "application/json" });
    globalThis.fetch = (async () => new Response("no", { status: 403 })) as typeof fetch;
    assert.equal(await new WebhookNotifier(url).send("x"), false);
    globalThis.fetch = (async () => {
      throw new TypeError("network down");
    }) as typeof fetch;
    assert.equal(await new WebhookNotifier(url).send("x"), false);
  } finally {
    globalThis.fetch = original;
  }
  assert.equal(openLink("calls", "Lead L1", { RENDER_EXTERNAL_URL: "https://cf-operations.onrender.com/" }), "Lead L1: https://cf-operations.onrender.com/#calls");
  assert.equal(openLink("calls", "Lead L1", { APP_URL: "https://ops.example.ca", RENDER_EXTERNAL_URL: "https://x.onrender.com" }), "Lead L1: https://ops.example.ca/#calls");
  assert.equal(openLink("today", "Open Problems", {}), "Open Problems in the operations app.");
});
