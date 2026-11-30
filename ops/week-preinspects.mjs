// One-off: create missing Pre Inspection tasks for this week's CF Preinspects events and
// verify the type of already-linked tasks. Guards: customer name must match; skip create if an
// open Pre Inspection task already exists for that date; location created only if none exists.
const BASE = "https://api.striven.com";
const PRE_INSPECTION = 105, STEPHEN = 15, POOL = 8, NORMAL = 1;
const TARGETS = [
  {
    customerId: 63401, expectName: /woods/i, requestedByEmail: "steve@classicfireplace.ca",
    start: "2026-11-30T15:00:00-05:00", due: "2026-11-30T16:00:00-05:00",
    location: { Address1: "181 Monarch Park Ave", City: "Toronto", State: "ON", Country: "CA" },
    description: "Re & Re. Looking for something like B36 / BX36 / WI FYRE. This might be a B vent insert posing as a ZC. SO#587189.",
  },
  {
    customerId: 63382, expectName: /joachim/i, requestedByEmail: "edward@classicfireplace.ca",
    start: "2026-12-02T17:00:00-05:00", due: "2026-12-02T18:00:00-05:00",
    location: { Address1: "30 Holmcrest Trail", City: "Toronto", State: "ON", Country: "CA" },
    description: "Return to measure for Custom Trim. SO #587236.",
  },
];
const VERIFY_TASKS = [20125, 20157, 20178, 20222, 20236, 20208, 20233, 20223, 20224, 20156];

async function token() {
  const id = process.env.STRIVEN_CLIENT_ID, secret = process.env.STRIVEN_CLIENT_SECRET;
  const r = await fetch(`${BASE}/accesstoken`, {
    method: "POST",
    headers: { Accept: "application/json", Authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "client_credentials", ClientId: id }),
  });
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
  const emps = rows(await api("GET", "/v1/employees"));
  for (const t of TARGETS) {
    try {
      const c = await api("GET", `/v1/customers/${t.customerId}`);
      out("CUSTOMER", { id: c.id, number: c.number, name: c.name, phones: (c.phones || []).map((p) => p.number) });
      if (!t.expectName.test(c.name || "")) { out("SKIP_NAME_MISMATCH", { id: t.customerId, name: c.name }); continue; }
      const phone = fmtPhone((c.phones || []).find((p) => p.isPreferred)?.number ?? c.phones?.[0]?.number);

      const tasks = rows(await api("POST", "/v2/tasks/search", { PageIndex: 0, PageSize: 50, Customer: { Id: t.customerId } }));
      out("EXISTING_TASKS", tasks.map((x) => ({ id: x.id, title: x.title, type: x.type?.name, status: x.status?.name })));
      let dup = null;
      for (const x of tasks.filter((x) => x.type?.id === PRE_INSPECTION && !/done|cancel/i.test(x.status?.name || ""))) {
        const d = await api("GET", `/v2/tasks/${x.id}`);
        if ((d.startDateTime || "").slice(0, 10) === t.start.slice(0, 10)) { dup = d; break; }
      }
      if (dup) { out("ALREADY_EXISTS", { customerId: t.customerId, id: dup.id, title: dup.title }); continue; }

      let locs = rows(await api("GET", `/v1/customers/${t.customerId}/locations`));
      let loc = locs.find((l) => l.isPrimary) ?? locs[0];
      if (!loc) {
        loc = await api("POST", `/v1/customers/${t.customerId}/location`, { Id: 0, Name: "Primary Location", IsPrimary: true, Address: t.location });
        out("CREATED_LOCATION", { customerId: t.customerId, id: loc.id, address: loc.address?.fullAddress });
      } else out("USING_LOCATION", { customerId: t.customerId, id: loc.id, name: loc.name, address: loc.address?.fullAddress });

      const a = loc.address || {};
      const street = a.address1 || t.location.Address1;
      const city = a.address3 || a.city || t.location.City;
      const title = `${c.name} - ${street}, ${city}${phone ? ` - ${phone}` : ""}`;
      const requester = emps.find((e) => (e.email || "").toLowerCase() === t.requestedByEmail);
      const spec = {
        Title: title, Type: { Id: PRE_INSPECTION }, Priority: { Id: NORMAL }, Customer: { Id: t.customerId },
        Location: { Id: loc.id }, Description: t.description, StartDateTime: t.start, DueDateTime: t.due,
        Assignments: [{ Id: STEPHEN, Type: "employee" }, { Id: POOL, Type: "pool" }],
        ...(requester ? { RequestedBy: { Id: requester.id, Type: "employee" } } : {}),
      };
      const created = await api("POST", "/v2/tasks", spec);
      const id = created.id ?? created.Id;
      const v = await api("GET", `/v2/tasks/${id}`);
      out("CREATED_TASK", { customerId: t.customerId, id: v.id, title: v.title, type: v.type?.name, start: v.startDateTime, due: v.dueDateTime, location: v.location, requestedBy: v.requestedBy?.name, assignments: (v.assignments || []).map((x) => x.name) });
    } catch (e) { out("ERROR", { customerId: t.customerId, message: e.message }); }
  }
  for (const id of VERIFY_TASKS) {
    try {
      const v = await api("GET", `/v2/tasks/${id}`);
      out("VERIFY", { id: v.id, title: v.title, type: v.type?.name, status: v.status?.name, customer: v.customer?.number, start: v.startDateTime, location: v.location?.name, assignments: (v.assignments || []).map((x) => x.name) });
    } catch (e) { out("VERIFY_ERROR", { id, message: e.message }); }
  }
}
main().catch((e) => { console.error(e.message); process.exit(1); });
