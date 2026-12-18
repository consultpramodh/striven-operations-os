import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildBillBody, idempotencyMarker, receiptIdempotencyKey } from "../src/receipts/bill-draft.js";
import { DEFAULT_RECEIPTS_CONFIG, parseReceiptsConfig, type ReceiptsConfig } from "../src/receipts/config.js";
import type { ReceiptExtractor } from "../src/receipts/extract.js";
import type { ReceiptExtraction } from "../src/receipts/extraction-schema.js";
import { ReceiptStore } from "../src/receipts/store.js";
import type { ReceiptRecord } from "../src/receipts/types.js";
import { checkReceipt } from "../src/receipts/validate.js";
import { PascalCaseReader, searchRows, toPascalKeys } from "../src/striven/casing.js";
import { aliasKey, matchVendor, normalizeVendorName } from "../src/receipts/vendor-match.js";
import {
  approveReceipt,
  postReceipt,
  resolveAmbiguous,
  submitReceipt,
  type StrivenReader,
} from "../src/receipts/workflow.js";
import { StrivenTokenManager } from "../src/striven/auth.js";
import { ApiMeter } from "../src/striven/metrics.js";
import {
  AuditLedger,
  StrivenWriteGate,
  switchesFromEnv,
  type WriteRequest,
} from "../src/striven/write-gate.js";

const BASE = "https://api.striven.test";
const TODAY = new Date().toISOString().slice(0, 10);
const IMAGE_SHA = "a".repeat(64);

function extraction(overrides: Partial<ReceiptExtraction> = {}): ReceiptExtraction {
  return {
    legible: true,
    is_receipt: true,
    vendor_name: "The Home Depot",
    vendor_address: null,
    receipt_date: TODAY,
    reference_number: "4421",
    currency: "CAD",
    subtotal: 100,
    tax_total: 13,
    tax_lines: [{ label: "HST 13%", amount: 13 }],
    total: 113,
    payment_method: "credit_card",
    card_last4: "1234",
    line_items: [],
    notes: null,
    ...overrides,
  };
}

const config: ReceiptsConfig = { ...DEFAULT_RECEIPTS_CONFIG, expenseGlAccountId: 501 };

function record(overrides: Partial<ReceiptRecord> = {}): ReceiptRecord {
  return {
    id: "R20261218-abc123",
    state: "READY",
    submittedBy: "Tech One",
    submittedAt: new Date().toISOString(),
    image: { storedPath: "/tmp/x.jpg", sha256: IMAGE_SHA, mediaType: "image/jpeg", bytes: 10 },
    extraction: extraction(),
    corrections: {},
    vendorMatch: { status: "EXACT", searchedName: "The Home Depot", vendor: { id: 77, name: "Home Depot" }, candidates: [], source: "striven-search" },
    issues: [],
    history: [],
    ...overrides,
  };
}

// ---------- checks ----------

test("a clean receipt with a matched vendor has no issues", () => {
  const issues = checkReceipt({
    extraction: extraction(),
    corrections: {},
    vendorMatch: record().vendorMatch,
    config,
    today: TODAY,
  });
  assert.deepEqual(issues, []);
});

test("checks block unreadable, future-dated and vendorless receipts", () => {
  const issues = checkReceipt({
    extraction: extraction({ legible: false, receipt_date: "2999-01-01", total: null }),
    corrections: {},
    vendorMatch: undefined,
    config,
    today: TODAY,
  });
  const codes = issues.filter((issue) => issue.severity === "block").map((issue) => issue.code).sort();
  assert.deepEqual(codes, ["FUTURE_DATE", "ILLEGIBLE", "MISSING_TOTAL", "VENDOR_UNRESOLVED"]);
});

test("a total that does not add up is flagged, and a manager correction clears it", () => {
  const bad = extraction({ total: 120 });
  const flagged = checkReceipt({ extraction: bad, corrections: {}, vendorMatch: record().vendorMatch, config, today: TODAY });
  assert.ok(flagged.some((issue) => issue.code === "TOTAL_MISMATCH"));
  const fixed = checkReceipt({ extraction: bad, corrections: { total: 113 }, vendorMatch: record().vendorMatch, config, today: TODAY });
  assert.ok(!fixed.some((issue) => issue.code === "TOTAL_MISMATCH"));
});

test("receipts config rejects bad IDs", () => {
  assert.throws(() => parseReceiptsConfig({ expenseGlAccountId: "501" }), /positive integer/);
  assert.equal(parseReceiptsConfig({ expenseGlAccountId: 501 }).expenseGlAccountId, 501);
});

// ---------- vendor matching ----------

function searchOnly(rows: Array<{ Id: number; Name: string }>): StrivenReader {
  return {
    get: async () => {
      throw new Error("unexpected GET");
    },
    search: async <T>() => ({ TotalCount: rows.length, Data: rows }) as T,
  };
}

test("vendor names normalize punctuation and legal suffixes", () => {
  assert.equal(normalizeVendorName("The Home Depot, Inc."), "home depot");
  assert.equal(normalizeVendorName("Smith & Sons Ltd"), "smith and sons");
});

test("vendor matching: alias wins, one exact match resolves, several do not", async () => {
  const alias = await matchVendor("HOME DEPOT", { "home depot": 9 }, searchOnly([]));
  assert.equal(alias.status, "CONFIRMED");
  assert.equal(alias.vendor?.id, 9);

  const exact = await matchVendor("The Home Depot", {}, searchOnly([{ Id: 77, Name: "Home Depot Inc" }, { Id: 78, Name: "Home Hardware" }]));
  assert.equal(exact.status, "EXACT");
  assert.equal(exact.vendor?.id, 77);

  const twice = await matchVendor("Home Depot", {}, searchOnly([{ Id: 77, Name: "Home Depot" }, { Id: 79, Name: "Home Depot Ltd" }]));
  assert.equal(twice.status, "AMBIGUOUS");
  assert.equal(twice.vendor, undefined);

  const similar = await matchVendor("Home Depot #7012", {}, searchOnly([{ Id: 78, Name: "Home Hardware" }]));
  assert.equal(similar.status, "CANDIDATES");
});

test("aliases ignore trailing store numbers but not a different store name", async () => {
  assert.equal(aliasKey("THE HOME DEPOT #7012"), "home depot");
  assert.equal(aliasKey("RONA Inc. 61234"), "rona");
  assert.equal(aliasKey("Canadian Tire Corporation"), "canadian tire");
  const aliases = { "home depot": 500, rona: 500 };
  for (const printed of ["The Home Depot #7012", "HOME DEPOT 1144", "RONA", "Rona inc."]) {
    const match = await matchVendor(printed, aliases, searchOnly([]));
    assert.equal(match.status, "CONFIRMED", printed);
    assert.equal(match.vendor?.id, 500);
  }
  const other = await matchVendor("Home Hardware 22", aliases, searchOnly([]));
  assert.equal(other.status, "NOT_FOUND");
});

// ---------- bill body ----------

test("bill body: one expense line, due on the receipt date, marker in memo, never an Id", () => {
  const body = buildBillBody(record(), config);
  assert.equal(body.Vendor.Id, 77);
  assert.equal(body.TxnDate, `${TODAY}T00:00:00`);
  assert.equal(body.DueDate, body.TxnDate);
  assert.equal(body.LineItems.length, 1);
  assert.equal(body.LineItems[0]?.Cost, 113);
  assert.ok(body.Memo.includes(idempotencyMarker(receiptIdempotencyKey(IMAGE_SHA))));
  assert.ok(!("Id" in body));
});

test("bill body: tax goes on its own line when a tax GL account is set", () => {
  const body = buildBillBody(record(), { ...config, taxGlAccountId: 610 });
  assert.deepEqual(
    body.LineItems.map((line) => [line.GLAccount.Id, line.Cost]),
    [
      [501, 100],
      [610, 13],
    ],
  );
});

test("bill body refuses to build without a confirmed vendor or an expense account", () => {
  assert.throws(() => buildBillBody(record({ vendorMatch: { status: "CANDIDATES", searchedName: "x", candidates: [], source: "striven-search" } }), config), /vendor/);
  assert.throws(() => buildBillBody(record(), DEFAULT_RECEIPTS_CONFIG), /expenseGlAccountId/);
});

// ---------- write gate ----------

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "receipts-test-"));
}

function gate(dir: string, env: NodeJS.ProcessEnv): StrivenWriteGate {
  return new StrivenWriteGate(
    BASE,
    new StrivenTokenManager(BASE, "id", "secret"),
    new ApiMeter(),
    switchesFromEnv(env),
    new AuditLedger(join(dir, "ledger.jsonl")),
  );
}

function writeRequest(overrides: Partial<WriteRequest> = {}): WriteRequest {
  return {
    workflow: "receipts",
    method: "POST",
    path: "/v1/bills",
    body: { TxnDate: "2026-12-01T00:00:00", Vendor: { Id: 1 }, Memo: "m", LineItems: [] },
    idempotencyKey: "0123456789abcdef0123",
    approvedBy: "Manager",
    searchBeforeCreate: async () => ({ existingId: null }),
    verify: async () => ({ ok: true, detail: "ok" }),
    createdId: (response) => (response as { Id: number }).Id,
    ...overrides,
  };
}

function mockFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>): { calls: string[]; restore: () => void } {
  const original = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/accesstoken")) {
      return new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    calls.push(`${init?.method ?? "GET"} ${new URL(url).pathname}`);
    return handler(url, init);
  }) as typeof fetch;
  return { calls, restore: () => (globalThis.fetch = original) };
}

const LIVE = { SOS_WRITES_ENABLED: "true", SOS_WRITE_WORKFLOWS: "receipts" };

test("write gate blocks paths, Ids and fields that are not on the allowlist", () => {
  const g = gate("/tmp", LIVE);
  assert.equal(g.preflight(writeRequest({ path: "/v1/bills/5/void" })).allowed, false);
  assert.equal(g.preflight(writeRequest({ body: { Id: 5, TxnDate: "x" } })).allowed, false);
  assert.equal(g.preflight(writeRequest({ body: { TxnDate: "x", Status: { Id: 1 } } })).allowed, false);
  assert.equal(g.preflight(writeRequest({ approvedBy: " " })).allowed, false);
  assert.equal(g.preflight(writeRequest()).allowed, true);
});

test("write gate is a dry run unless both switches are on, and never calls Striven then", async () => {
  const dir = await tempDir();
  const fetchMock = mockFetch(() => new Response("{}", { status: 200 }));
  try {
    assert.equal((await gate(dir, {}).execute(writeRequest())).kind, "DRY_RUN");
    assert.equal((await gate(dir, { SOS_WRITES_ENABLED: "true" }).execute(writeRequest())).kind, "DRY_RUN");
    assert.deepEqual(fetchMock.calls, []);
  } finally {
    fetchMock.restore();
  }
});

test("write gate returns the existing record instead of creating a second one", async () => {
  const dir = await tempDir();
  const fetchMock = mockFetch(() => new Response("{}", { status: 200 }));
  try {
    const outcome = await gate(dir, LIVE).execute(writeRequest({ searchBeforeCreate: async () => ({ existingId: 42 }) }));
    assert.deepEqual(outcome, { kind: "ALREADY_EXISTS", recordId: 42 });
    assert.deepEqual(fetchMock.calls, []);
  } finally {
    fetchMock.restore();
  }
});

test("write gate never retries: a 500 or a network error is AMBIGUOUS after one call", async () => {
  const dir = await tempDir();
  let fetchMock = mockFetch(() => new Response("oops", { status: 503 }));
  try {
    assert.equal((await gate(dir, LIVE).execute(writeRequest())).kind, "AMBIGUOUS");
    assert.deepEqual(fetchMock.calls, ["POST /v1/bills"]);
  } finally {
    fetchMock.restore();
  }
  fetchMock = mockFetch(() => {
    throw new TypeError("socket hang up");
  });
  try {
    assert.equal((await gate(dir, LIVE).execute(writeRequest())).kind, "AMBIGUOUS");
    assert.deepEqual(fetchMock.calls, ["POST /v1/bills"]);
  } finally {
    fetchMock.restore();
  }
});

test("write gate reports a created record that fails verification as AMBIGUOUS", async () => {
  const dir = await tempDir();
  const fetchMock = mockFetch(() => new Response(JSON.stringify({ Id: 900 }), { status: 200 }));
  try {
    const ok = await gate(dir, LIVE).execute(writeRequest());
    assert.deepEqual(ok, { kind: "CREATED_VERIFIED", recordId: 900, detail: "ok" });
    const bad = await gate(dir, LIVE).execute(writeRequest({ verify: async () => ({ ok: false, detail: "total differs" }) }));
    assert.equal(bad.kind, "AMBIGUOUS");
  } finally {
    fetchMock.restore();
  }
});

// ---------- end to end, with a fake extractor and a fake Striven ----------

class FakeExtractor implements ReceiptExtractor {
  readonly model = "fake";
  constructor(private readonly result: ReceiptExtraction) {}
  async extract(): Promise<ReceiptExtraction> {
    return this.result;
  }
}

/** Live Striven answers in camelCase although the spec says PascalCase. */
function camel(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(camel);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k.charAt(0).toLowerCase() + k.slice(1), camel(v)]));
  }
  return value;
}

test("casing: camelCase responses read as PascalCase, and an unknown shape fails closed", () => {
  assert.deepEqual(toPascalKeys({ totalCount: 1, data: [{ id: 5, vendor: { id: 7 } }] }), {
    TotalCount: 1,
    Data: [{ Id: 5, Vendor: { Id: 7 } }],
  });
  assert.throws(() => searchRows({ results: [] }, "bill search"), /no Data array/);
  assert.deepEqual(searchRows({ TotalCount: 0, Data: null }, "bill search"), { rows: [], totalCount: 0 });
  assert.throws(() => searchRows({ TotalCount: 3, Data: null }, "bill search"), /no Data array/);
  assert.throws(() => searchRows({ Data: null }, "bill search"), /no Data array/);
});

test("vendor matching works against a camelCase response", async () => {
  const live = new PascalCaseReader({
    get: async () => {
      throw new Error("unexpected GET");
    },
    search: async <T>() => camel({ TotalCount: 1, Data: [{ Id: 77, Name: "Home Depot" }] }) as T,
  });
  const match = await matchVendor("Home Depot", {}, live);
  assert.equal(match.status, "EXACT");
  assert.equal(match.vendor?.id, 77);
});

/** A fake Striven that answers in live camelCase, read through the production normaliser. */
function fakeStriven(bills: Array<{ Id: number; Memo: string; TotalAmount: number }>): StrivenReader {
  return new PascalCaseReader(rawStriven(bills));
}

function rawStriven(bills: Array<{ Id: number; Memo: string; TotalAmount: number }>): StrivenReader {
  return {
    get: async <T>(path: string) => {
      if (path === "/v1/vendors/77") return camel({ Id: 77, Name: "Home Depot" }) as T;
      const bill = bills.find((row) => path === `/v1/bills/${row.Id}`);
      if (bill) return camel({ Id: bill.Id, Memo: bill.Memo, BillTotal: bill.TotalAmount, Vendor: { Id: 77 }, TxnDate: `${TODAY}T00:00:00` }) as T;
      throw new Error(`unexpected GET ${path}`);
    },
    search: async <T>(path: string) => {
      if (path === "/v1/vendors/search") return camel({ TotalCount: 1, Data: [{ Id: 77, Name: "Home Depot" }] }) as T;
      if (path === "/v1/bills/search") return camel({ TotalCount: bills.length, Data: bills }) as T;
      throw new Error(`unexpected search ${path}`);
    },
  };
}

async function setup(): Promise<{ store: ReceiptStore; photo: string; dir: string }> {
  const dir = await tempDir();
  const photo = join(dir, "receipt.jpg");
  await writeFile(photo, Buffer.from(`fake jpeg ${Math.random()}`));
  return { store: new ReceiptStore(join(dir, "data")), photo, dir };
}

test("end to end: submit, approve by someone else, dry run, then post once", async () => {
  const { store, photo, dir } = await setup();
  const bills: Array<{ Id: number; Memo: string; TotalAmount: number }> = [];
  const reader = fakeStriven(bills);

  const submitted = await submitReceipt({ imagePath: photo, submittedBy: "Tech One", store, extractor: new FakeExtractor(extraction()), reader, config });
  assert.equal(submitted.state, "READY");
  assert.equal(submitted.vendorMatch?.status, "EXACT");

  await assert.rejects(
    () => submitReceipt({ imagePath: photo, submittedBy: "Tech One", store, extractor: new FakeExtractor(extraction()), reader, config }),
    /already submitted/,
  );
  await assert.rejects(() => approveReceipt(submitted, "tech one", { store, config }), /cannot approve/);
  await approveReceipt(submitted, "Office Manager", { store, config });
  assert.equal(submitted.state, "APPROVED");

  const dry = await postReceipt(submitted, "Office Manager", { store, config, reader, gate: gate(dir, {}) });
  assert.equal(dry.kind, "DRY_RUN");
  assert.equal(submitted.state, "APPROVED");

  const fetchMock = mockFetch(async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { Memo: string };
    bills.push({ Id: 900, Memo: body.Memo, TotalAmount: 113 });
    return new Response(JSON.stringify({ id: 900 }), { status: 200 });
  });
  try {
    const live = await postReceipt(submitted, "Office Manager", { store, config, reader, gate: gate(dir, LIVE) });
    assert.equal(live.kind, "CREATED_VERIFIED");
    assert.equal(submitted.state, "POSTED");
    assert.equal(submitted.posting?.billId, 900);
    assert.deepEqual(fetchMock.calls, ["POST /v1/bills"]);
  } finally {
    fetchMock.restore();
  }
});

test("a Striven bill with the same vendor and total stops posting until a manager confirms", async () => {
  const { store, photo, dir } = await setup();
  const reader = fakeStriven([{ Id: 555, Memo: "entered by hand", TotalAmount: 113 }]);
  const submitted = await submitReceipt({ imagePath: photo, submittedBy: "Tech One", store, extractor: new FakeExtractor(extraction()), reader, config });
  await approveReceipt(submitted, "Office Manager", { store, config });

  await assert.rejects(() => postReceipt(submitted, "Office Manager", { store, config, reader, gate: gate(dir, {}) }), /Possible duplicate.*555/);
  const dry = await postReceipt(submitted, "Office Manager", { store, config, reader, gate: gate(dir, {}), confirmNotDuplicateOf: [555] });
  assert.equal(dry.kind, "DRY_RUN");
});

test("an AMBIGUOUS post is resolved only against a bill carrying this receipt's marker", async () => {
  const { store, photo, dir } = await setup();
  const bills: Array<{ Id: number; Memo: string; TotalAmount: number }> = [];
  const reader = fakeStriven(bills);
  const submitted = await submitReceipt({ imagePath: photo, submittedBy: "Tech One", store, extractor: new FakeExtractor(extraction()), reader, config });
  await approveReceipt(submitted, "Office Manager", { store, config });

  const fetchMock = mockFetch(async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { Memo: string };
    bills.push({ Id: 901, Memo: body.Memo, TotalAmount: 113 });
    return new Response("gateway timeout", { status: 504 });
  });
  try {
    const outcome = await postReceipt(submitted, "Office Manager", { store, config, reader, gate: gate(dir, LIVE) });
    assert.equal(outcome.kind, "AMBIGUOUS");
    assert.equal(submitted.state, "AMBIGUOUS");
  } finally {
    fetchMock.restore();
  }

  await assert.rejects(() => resolveAmbiguous(submitted, "Office Manager", { notCreated: true }, { store, reader }), /carries this receipt's marker/);
  await resolveAmbiguous(submitted, "Office Manager", { billId: 901 }, { store, reader });
  assert.equal(submitted.state, "POSTED");
});

// ---------- live readiness check (run against a fake) ----------

test("readiness: reads vendors, bills and GL accounts in camelCase and groups GL accounts", async () => {
  const { runReadiness } = await import("../src/receipts/readiness.js");
  const reader = new PascalCaseReader({
    get: async <T>(path: string) => {
      if (path === "/v1/bills/5") return camel({ BillTotal: 10, Memo: "", TxnDate: "2026-12-01", Vendor: { Id: 77 } }) as T;
      if (path === "/v1/payment-terms") return camel([{ Id: 1, Name: "Net 30" }]) as T;
      throw new Error(`unexpected GET ${path}`);
    },
    search: async <T>(path: string) => {
      if (path === "/v1/vendors/search") return camel({ TotalCount: 1, Data: [{ Id: 77, Name: "Home Depot" }] }) as T;
      if (path === "/v1/bills/search") {
        return camel({ TotalCount: 1, Data: [{ Id: 5, Memo: "", TotalAmount: 10, Vendor: { Id: 77 }, DateCreated: "2026-12-01" }] }) as T;
      }
      if (path === "/v1/gl-accounts/search") {
        return camel({
          TotalCount: 3,
          Data: [
            { Id: 501, AccountName: "Shop Supplies", AccountType: { Id: 1, Name: "Expense" }, Active: true },
            { Id: 220, AccountName: "GST/HST Paid", AccountType: { Id: 2, Name: "Other Current Liability" }, Active: true },
            { Id: 200, AccountName: "Accounts Payable", AccountType: { Id: 3, Name: "Accounts Payable" }, Active: true },
          ],
        }) as T;
      }
      throw new Error(`unexpected search ${path}`);
    },
  });
  process.env.RECEIPTS_CONFIG = "/nonexistent/receipts.config.json";
  const { checks, report } = await runReadiness(reader);
  delete process.env.RECEIPTS_CONFIG;
  const failedCritical = checks.filter((item) => item.critical && !item.ok).map((item) => item.name);
  assert.deepEqual(failedCritical, []);
  const gl = report.glAccounts as Record<string, Array<{ id: number }>>;
  assert.deepEqual(gl.expense?.map((a) => a.id), [501]);
  assert.deepEqual(gl.tax?.map((a) => a.id), [220]);
  assert.deepEqual(gl.payable?.map((a) => a.id), [200]);
});
