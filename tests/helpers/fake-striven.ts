import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StrivenTokenManager } from "../../src/striven/auth.js";
import { PascalCaseReader } from "../../src/striven/casing.js";
import { StrivenReadOnlyClient } from "../../src/striven/client.js";
import { ApiMeter } from "../../src/striven/metrics.js";
import { AuditLedger, StrivenWriteGate, switchesFromEnv } from "../../src/striven/write-gate.js";

export const BASE = "https://api.striven.test";
export const LIVE = { SOS_WRITES_ENABLED: "true", SOS_WRITE_WORKFLOWS: "leads,dispatch,field,pricelists" };
export const DAY = "2026-12-18";

// ---------- a small fake Striven that answers in camelCase, like the live API ----------

type Rec = Record<string, unknown>;

export function camel(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(camel);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k.charAt(0).toLowerCase() + k.slice(1), camel(v)]));
  }
  return value;
}

export interface Fake {
  customers: Rec[];
  tasks: Map<number, Rec & { Assignments: Array<{ Id: number; Type: string }>; Checklist: Array<{ Id: number; Name: string; Notes: string }> }>;
  opportunities: Rec[];
  items: Map<number, Rec>;
  invoices: Rec[];
  writes: string[];
  nextId: number;
}

export function fakeStriven(): Fake {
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
      [70, { Id: 70, Name: "Linear 60 insert", ItemNumber: "NH-LX60", ItemType: { Id: 1, Name: "Inventory" }, CogsglAccount: { Id: 5, Name: "COGS" }, Cost: 3890, Price: 5835, Active: true, QtyOnHand: 2 }],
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
    if (Array.isArray(b.Type) && b.Type.some((x) => typeof x !== "number")) return json({ message: "Type must be a list of IDs" }, 400);
    if (Array.isArray(b.Status) && b.Status.some((x) => typeof x !== "number")) return json({ message: "Status must be a list of IDs" }, 400);
    const types = Array.isArray(b.Type) ? (b.Type as number[]) : null;
    const statuses = Array.isArray(b.Status) ? (b.Status as number[]) : null;
    const rows = [...f.tasks.values()]
      .filter((t) => (title ? String(t.Title).includes(title) : true))
      .filter((t) => (types ? types.includes(Number((t.Type as Rec | undefined)?.Id)) : true))
      .filter((t) => (statuses ? statuses.includes(Number((t.Status as Rec).Id)) : true))
      .map((t) => ({ Id: t.Id, Title: t.Title, Type: t.Type, Status: t.Status }));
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
  if (path === "/v2/tasks/types") return json([{ Id: 10, Name: "Service", Active: true }, { Id: 11, Name: "Install", Active: true }]);
  if ((m = path.match(/^\/v2\/tasks\/types\/(\d+)\/mark-done-custom-fields$/))) return json(m[1] === "11" ? [{ Id: 5, FieldName: "Serial number", IsRequired: true }] : []);
  if (path === "/v1/employees") return json([{ Id: 11, Name: "Marc", Email: "m@example.test" }, { Id: 12, Name: "Devin", Email: "d@example.test" }]);
  if (path === "/v1/opportunities/types") return json([{ Id: 3, Name: "Quote", Stages: [] }]);
  return json({ message: `fake has no route ${method} ${path}` }, 404);
}

export function install(f: Fake): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.origin !== BASE) return original(input, init);
    if (url.pathname.endsWith("/accesstoken")) return new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }), { status: 200 });
    const raw = init?.body ? JSON.parse(String(init.body)) : undefined;
    return route(f, init?.method ?? "GET", url.pathname, raw);
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

export async function world(env: NodeJS.ProcessEnv = LIVE) {
  const dir = await mkdtemp(join(tmpdir(), "ops-test-"));
  const tokens = new StrivenTokenManager(BASE, "id", "secret");
  const meter = new ApiMeter();
  const reader = new PascalCaseReader(new StrivenReadOnlyClient(BASE, tokens, meter));
  const gate = new StrivenWriteGate(BASE, tokens, meter, switchesFromEnv(env), new AuditLedger(join(dir, "ledger.jsonl")));
  return { dir, reader, gate };
}

