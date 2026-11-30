// One-off: resolve SO 587254 -> customer, then create Pre Inspection task for the
// Nov 30 4-5 PM appointment (Cathy Chambers & Steve Gillies, 115 Thicket Crescent).
// Guards: SO must be unique; customer name must match; skip if an open Pre Inspection exists that day.
const BASE = "https://api.striven.com";
const SO_NUMBER = "587254";
const EXPECT = /chambers|gillies/i;
const START = "2026-11-30T16:00:00-05:00", DUE = "2026-11-30T17:00:00-05:00";
const LOCATION = { Address1: "115 Thicket Crescent", City: "Toronto", State: "ON", Country: "CA" };
const DESCRIPTION = "Friends of Babz. Builder DV with tile around, window above. Needs updating. Really likes the Horizon. SO587254.";
const REQUESTED_BY_EMAIL = "babz@classicfireplace.ca";

async function token() {
  const id = process.env.STRIVEN_CLIENT_ID, secret = process.env.STRIVEN_CLIENT_SECRET;
  const r = await fetch(`${BASE}/accesstoken`, { method: "POST", headers: { Accept: "application/json", Authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}`, "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "client_credentials", ClientId: id }) });
  if (!r.ok) throw new Error(`token HTTP ${r.status}`);
  return (await r.json()).access_token;
}
let T;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(method, path, body) {
  await sleep(700);
  const r = await fetch(`${BASE}${path}`, { method, headers: { Accept: "application/json", Authorization: `Bearer ${T}`, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  console.log(`${method} ${path} -> HTTP ${r.status}`);
  if (!r.ok) { console.log(text.slice(0, 1500)); throw new Error(`HTTP ${r.status} ${path}`); }
  try { return text ? JSON.parse(text) : null; } catch { return text; }
}
const rows = (p) => p?.data ?? p?.Data ?? (Array.isArray(p) ? p : []);
const out = (k, v) => console.log(`${k} ${JSON.stringify(v)}`);
const fmtPhone = (n) => { const d = String(n || "").replace(/\D/g, "").slice(-10); return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : ""; };

async function main() {
  T = await token();
  const sos = rows(await api("POST", "/v1/sales-orders/search", { Number: SO_NUMBER, PageSize: 5 })).filter((s) => String(s.number) === SO_NUMBER);
  out("SO_MATCHES", sos.map((s) => ({ id: s.id, number: s.number, name: s.name, customer: s.customer, status: s.status?.name })));
  if (sos.length !== 1) { out("STOP", "SO not unique"); return; }
  const custId = sos[0].customer?.id;
  const c = await api("GET", `/v1/customers/${custId}`);
  out("CUSTOMER", { id: c.id, number: c.number, name: c.name, phones: (c.phones || []).map((p) => p.number) });
  if (!EXPECT.test(c.name || "")) { out("STOP", "customer name mismatch"); return; }
  const phone = fmtPhone((c.phones || []).find((p) => p.isPreferred)?.number ?? c.phones?.[0]?.number);
  const tasks = rows(await api("POST", "/v2/tasks/search", { PageIndex: 0, PageSize: 50, Customer: { Id: custId } }));
  out("EXISTING_TASKS", tasks.map((x) => ({ id: x.id, title: x.title, type: x.type?.name, status: x.status?.name })));
  for (const x of tasks.filter((x) => x.type?.id === 105 && !/done|cancel/i.test(x.status?.name || ""))) {
    const d = await api("GET", `/v2/tasks/${x.id}`);
    if ((d.startDateTime || "").slice(0, 10) === START.slice(0, 10)) { out("ALREADY_EXISTS", { id: d.id, title: d.title }); return; }
  }
  const locs = rows(await api("GET", `/v1/customers/${custId}/locations`));
  let loc = locs.find((l) => l.isPrimary) ?? locs[0];
  if (!loc) { loc = await api("POST", `/v1/customers/${custId}/location`, { Id: 0, Name: "Primary Location", IsPrimary: true, Address: LOCATION }); out("CREATED_LOCATION", { id: loc.id, address: loc.address?.fullAddress }); }
  else out("USING_LOCATION", { id: loc.id, name: loc.name, address: loc.address?.fullAddress });
  const a = loc.address || {};
  const title = `${c.name} - ${a.address1 || LOCATION.Address1}, ${a.address3 || a.city || LOCATION.City}${phone ? ` - ${phone}` : ""}`;
  const emps = rows(await api("GET", "/v1/employees"));
  const req = emps.find((e) => (e.email || "").toLowerCase() === REQUESTED_BY_EMAIL);
  const created = await api("POST", "/v2/tasks", {
    Title: title, Type: { Id: 105 }, Priority: { Id: 1 }, Customer: { Id: custId }, Location: { Id: loc.id },
    Description: DESCRIPTION, StartDateTime: START, DueDateTime: DUE,
    Assignments: [{ Id: 15, Type: "employee" }, { Id: 8, Type: "pool" }],
    ...(req ? { RequestedBy: { Id: req.id, Type: "employee" } } : {}),
  });
  const v = await api("GET", `/v2/tasks/${created.id ?? created.Id}`);
  out("CREATED_TASK", { id: v.id, title: v.title, type: v.type?.name, customer: v.customer, start: v.startDateTime, due: v.dueDateTime, location: v.location, requestedBy: v.requestedBy?.name, assignments: (v.assignments || []).map((x) => x.name) });
}
main().catch((e) => { console.error(e.message); process.exit(1); });
