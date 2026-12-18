import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { buildBoard, loadOpenJobs, localDay, moveJob, scheduleJob } from "../dispatch/board.js";
import { checklist, completeJob, type FieldLedger, jobsFor, tickItem } from "../field/jobs.js";
import type { LeadExtractor } from "../leads/extract.js";
import type { LeadRecord, LeadSource } from "../leads/types.js";
import { SAFETY_GUIDANCE } from "../leads/types.js";
import { closeLead, confirmCustomer, createCustomer, createOpportunity, createServiceTask, receiveLead } from "../leads/workflow.js";
import type { OpsConfig } from "../ops/config.js";
import { type Notifier, NullNotifier, openLink } from "../ops/notify.js";
import { explain, type ProblemInbox } from "../ops/problems.js";
import type { JsonStore } from "../ops/store.js";
import { loadReceivables, workload } from "../owner/reports.js";
import { applyRun, approveRows, startRun, type PriceRun } from "../pricelists/pricelist.js";
import { buildBillBody } from "../receipts/bill-draft.js";
import type { ReceiptsConfig } from "../receipts/config.js";
import type { ReceiptExtractor } from "../receipts/extract.js";
import type { ReceiptStore } from "../receipts/store.js";
import type { ReceiptRecord } from "../receipts/types.js";
import { effectiveReceipt } from "../receipts/validate.js";
import { approveReceipt, confirmVendor, postReceipt, rejectReceipt, resolveAmbiguous, submitReceipt } from "../receipts/workflow.js";
import type { StrivenReadApi } from "../striven/casing.js";
import type { StrivenWriteGate, WriteGateSwitches } from "../striven/write-gate.js";
import type { Role, Session, Sessions, UserDirectory } from "./auth.js";

export interface AppDeps {
  users: UserDirectory;
  sessions: Sessions;
  notifier: Notifier;
  problems: ProblemInbox;
  reader: StrivenReadApi;
  gate: StrivenWriteGate;
  switches: WriteGateSwitches;
  ops: OpsConfig;
  receiptsConfig: ReceiptsConfig;
  leads: JsonStore<LeadRecord>;
  prices: JsonStore<PriceRun>;
  receipts: ReceiptStore;
  fieldLedger: FieldLedger;
  leadExtractor: LeadExtractor;
  receiptExtractor: ReceiptExtractor;
  webDir: string;
  secureCookie: boolean;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

type Handler = (ctx: { req: IncomingMessage; user: Session; params: string[]; body: Record<string, unknown>; url: URL }) => Promise<unknown>;

interface Route {
  method: "GET" | "POST";
  pattern: RegExp;
  roles: Role[];
  handler: Handler;
}

const ALL: Role[] = ["owner", "office", "tech"];
const OFFICE: Role[] = ["owner", "office"];
const OWNER: Role[] = ["owner"];
const MAX_BODY = 9 * 1024 * 1024;
const BOARD_CACHE_MS = 60_000;

const STATIC: Record<string, string> = {
  "/": "index.html",
  "/index.html": "index.html",
  "/app.js": "app.js",
  "/app.css": "app.css",
  "/sw.js": "sw.js",
  "/manifest.webmanifest": "manifest.webmanifest",
  "/icon.svg": "icon.svg",
};
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
};

function str(body: Record<string, unknown>, key: string, max = 500): string {
  const value = body[key];
  if (typeof value !== "string") throw new HttpError(400, `${key} is required`);
  if (value.length > max) throw new HttpError(400, `${key} is too long`);
  return value;
}

function int(value: unknown, name: string): number {
  const n = typeof value === "string" ? Number(value) : value;
  if (typeof n !== "number" || !Number.isInteger(n) || n <= 0) throw new HttpError(400, `${name} must be a positive whole number`);
  return n;
}

function receiptView(record: ReceiptRecord, config: ReceiptsConfig) {
  const r = effectiveReceipt(record.extraction, record.corrections);
  let bill: unknown = null;
  let billProblem: string | null = null;
  try {
    bill = buildBillBody(record, config);
  } catch (error) {
    billProblem = error instanceof Error ? error.message : String(error);
  }
  return {
    id: record.id,
    state: record.state,
    submittedBy: record.submittedBy,
    submittedAt: record.submittedAt,
    note: record.note ?? null,
    store: r.vendorName,
    date: r.receiptDate,
    reference: r.referenceNumber,
    subtotal: r.subtotal,
    tax: r.taxTotal,
    total: r.total,
    vendor: record.vendorMatch?.vendor ?? null,
    vendorStatus: record.vendorMatch?.status ?? null,
    vendorCandidates: record.vendorMatch?.candidates ?? [],
    issues: record.issues,
    bill,
    billProblem,
    history: record.history,
  };
}

function leadView(lead: LeadRecord) {
  return { ...lead, safetyGuidance: lead.extraction?.safety_concern ? SAFETY_GUIDANCE : null };
}

export function createApp(deps: AppDeps): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const routes: Route[] = [];
  const on = (method: Route["method"], path: string, roles: Role[], handler: Handler) =>
    routes.push({ method, pattern: new RegExp(`^${path.replace(/:id/g, "([A-Za-z0-9-]+)")}$`), roles, handler });

  const opsDeps = () => ({ reader: deps.reader, gate: deps.gate, config: deps.ops });

  // Open jobs are read once a minute at most; any change made through the app clears it.
  let boardCache: { at: number; value: Promise<Awaited<ReturnType<typeof loadOpenJobs>>> } | null = null;
  const openJobs = (fresh = false) => {
    if (fresh || !boardCache || Date.now() - boardCache.at > BOARD_CACHE_MS) {
      const value = loadOpenJobs(deps.reader, deps.ops);
      boardCache = { at: Date.now(), value };
      value.catch(() => {
        if (boardCache?.value === value) boardCache = null;
      });
    }
    return boardCache.value;
  };
  const changed = <T>(result: T): T => {
    boardCache = null;
    return result;
  };
  const leadDeps = () => ({ store: deps.leads, reader: deps.reader, config: deps.ops, gate: deps.gate });
  const receiptDeps = () => ({ store: deps.receipts, config: deps.receiptsConfig, reader: deps.reader, gate: deps.gate });
  const getReceipt = async (id: string) => {
    try {
      return await deps.receipts.get(id);
    } catch {
      throw new HttpError(404, "No such receipt");
    }
  };

  on("GET", "/api/me", ALL, async ({ user }) => ({
    user,
    writes: { enabled: deps.switches.writesEnabled, workflows: [...deps.switches.enabledWorkflows] },
    technicians: deps.ops.technicians,
    jobsPerTechPerDay: deps.ops.jobsPerTechPerDay,
  }));

  // ---------- calls and leads ----------
  on("GET", "/api/leads", OFFICE, async () => (await deps.leads.list()).slice(0, 200).map(leadView));
  on("POST", "/api/leads", OFFICE, async ({ user, body }) => {
    const source = str(body, "source", 20) as LeadSource;
    if (!["phone", "voicemail", "web-form", "email"].includes(source)) throw new HttpError(400, "unknown source");
    const record = await receiveLead({ text: str(body, "text", 20_000), source, by: user.name }, { ...leadDeps(), extractor: deps.leadExtractor });
    const x = record.extraction;
    if (x?.safety_concern) {
      const who = [x.first_name, x.last_name].filter(Boolean).join(" ") || "unknown caller";
      void deps.notifier.send(
        `*SAFETY CALL: gas, CO or fire risk*\n${who}${x.phone ? `, ${x.phone}` : ""}\n${x.summary}\nCall them back now. ${openLink("calls", `Lead ${record.id}`)}`,
      );
    }
    return leadView(record);
  });
  const lead = async (id: string) => {
    try {
      return await deps.leads.get(id);
    } catch {
      throw new HttpError(404, "No such lead");
    }
  };
  on("POST", "/api/leads/:id/confirm", OFFICE, async ({ user, params, body }) =>
    leadView(await confirmCustomer(await lead(params[0] as string), int(body.customerId, "customerId"), user.name, leadDeps())),
  );
  on("POST", "/api/leads/:id/task", OFFICE, async ({ user, params }) => ({ outcome: await createServiceTask(await lead(params[0] as string), user.name, leadDeps()) }));
  on("POST", "/api/leads/:id/opportunity", OFFICE, async ({ user, params }) => ({ outcome: await createOpportunity(await lead(params[0] as string), user.name, leadDeps()) }));
  on("POST", "/api/leads/:id/customer", OFFICE, async ({ user, params }) => ({ outcome: await createCustomer(await lead(params[0] as string), user.name, leadDeps()) }));
  on("POST", "/api/leads/:id/close", OFFICE, async ({ user, params, body }) => leadView(await closeLead(await lead(params[0] as string), user.name, str(body, "note"), leadDeps())));

  // ---------- dispatch ----------
  on("GET", "/api/board", OFFICE, async ({ url }) => {
    const date = url.searchParams.get("date") ?? localDay();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new HttpError(400, "date must be YYYY-MM-DD");
    const { jobs, truncated } = await openJobs(url.searchParams.get("fresh") === "1");
    return buildBoard(jobs, deps.ops, date, truncated);
  });
  on("POST", "/api/jobs/:id/move", OFFICE, async ({ user, params, body }) =>
    changed({ outcomes: await moveJob(int(params[0], "job"), int(body.employeeId, "employeeId"), user.name, opsDeps()) }),
  );
  on("POST", "/api/jobs/:id/schedule", OFFICE, async ({ user, params, body }) =>
    changed({ outcome: await scheduleJob(int(params[0], "job"), str(body, "start", 16), user.name, opsDeps()) }),
  );

  // ---------- field app ----------
  const techId = (user: Session) => {
    if (user.employeeId === undefined) throw new HttpError(403, "Only technicians have a field day.");
    return user.employeeId;
  };
  on("GET", "/api/my/jobs", ALL, async ({ user, url }) => {
    const date = url.searchParams.get("date") ?? localDay();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new HttpError(400, "date must be YYYY-MM-DD");
    return jobsFor(deps.reader, deps.ops, techId(user), date);
  });
  on("GET", "/api/jobs/:id/checklist", ALL, async ({ params }) => checklist(deps.reader, int(params[0], "job")));
  on("POST", "/api/jobs/:id/tick", ALL, async ({ user, params, body }) => ({
    outcome: await tickItem(
      {
        taskId: int(params[0], "job"),
        itemId: int(body.itemId, "itemId"),
        notes: typeof body.notes === "string" ? body.notes : "",
        employeeId: techId(user),
        clientActionId: str(body, "clientActionId", 80),
      },
      { ...opsDeps(), ledger: deps.fieldLedger },
    ),
  }));
  on("POST", "/api/jobs/:id/done", ALL, async ({ user, params }) => changed({
    outcome: await completeJob({ taskId: int(params[0], "job"), employeeId: techId(user) }, opsDeps()),
  }));

  // ---------- price lists ----------
  on("GET", "/api/prices", OFFICE, async () =>
    (await deps.prices.list()).slice(0, 50).map((run) => ({ id: run.id, vendor: run.vendor, fileName: run.fileName, createdAt: run.createdAt, lines: run.rows.length })),
  );
  on("GET", "/api/prices/:id", OFFICE, async ({ params }) => deps.prices.get(params[0] as string));
  on("POST", "/api/prices", OFFICE, async ({ user, body }) =>
    startRun(
      { csv: str(body, "csv", 8_000_000), fileName: str(body, "fileName", 200), vendor: str(body, "vendor", 120), by: user.name },
      { reader: deps.reader, config: deps.ops, store: deps.prices },
    ),
  );
  on("POST", "/api/prices/:id/approve", OWNER, async ({ user, params, body }) => {
    if (!Array.isArray(body.skus) || !body.skus.every((s) => typeof s === "string")) throw new HttpError(400, "skus must be a list");
    return approveRows(await deps.prices.get(params[0] as string), body.skus as string[], user.name, deps.prices);
  });
  on("POST", "/api/prices/:id/apply", OWNER, async ({ user, params }) => {
    const run = await deps.prices.get(params[0] as string);
    const result = await applyRun(run, user.name, { reader: deps.reader, gate: deps.gate, store: deps.prices });
    return { result, run };
  });

  // ---------- receipts ----------
  on("GET", "/api/receipts", ALL, async ({ user }) => {
    const all = await deps.receipts.list();
    const mine = user.role === "tech" ? all.filter((r) => r.submittedBy === user.name) : all;
    return mine.slice(0, 200).map((r) => receiptView(r, deps.receiptsConfig));
  });
  on("GET", "/api/receipts/:id", ALL, async ({ user, params }) => {
    const record = await getReceipt(params[0] as string);
    if (user.role === "tech" && record.submittedBy !== user.name) throw new HttpError(403, "Not your receipt");
    return receiptView(record, deps.receiptsConfig);
  });
  on("POST", "/api/receipts", ALL, async ({ user, body }) => {
    const fileName = str(body, "fileName", 200);
    const ext = extname(fileName).toLowerCase();
    if (![".jpg", ".jpeg", ".png", ".webp", ".gif"].includes(ext)) throw new HttpError(400, "Photos must be JPG, PNG, WEBP or GIF.");
    const data = Buffer.from(str(body, "dataBase64", 8_000_000), "base64");
    const dir = await mkdtemp(join(tmpdir(), "receipt-upload-"));
    try {
      const path = join(dir, `upload${ext}`);
      await writeFile(path, data);
      const record = await submitReceipt({
        imagePath: path,
        submittedBy: user.name,
        ...(typeof body.note === "string" && body.note.trim() ? { note: body.note.slice(0, 500) } : {}),
        store: deps.receipts,
        extractor: deps.receiptExtractor,
        reader: deps.reader,
        config: deps.receiptsConfig,
      });
      return receiptView(record, deps.receiptsConfig);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  on("POST", "/api/receipts/:id/vendor", OFFICE, async ({ user, params, body }) => {
    const record = await getReceipt(params[0] as string);
    await confirmVendor(record, int(body.vendorId, "vendorId"), user.name, receiptDeps());
    return receiptView(record, deps.receiptsConfig);
  });
  on("POST", "/api/receipts/:id/approve", OFFICE, async ({ user, params }) => {
    const record = await getReceipt(params[0] as string);
    await approveReceipt(record, user.name, receiptDeps());
    return receiptView(record, deps.receiptsConfig);
  });
  on("POST", "/api/receipts/:id/reject", OFFICE, async ({ user, params, body }) => {
    const record = await getReceipt(params[0] as string);
    await rejectReceipt(record, user.name, str(body, "reason"), receiptDeps());
    return receiptView(record, deps.receiptsConfig);
  });
  on("POST", "/api/receipts/:id/post", OFFICE, async ({ user, params, body }) => {
    const record = await getReceipt(params[0] as string);
    const notDup = Array.isArray(body.notDuplicateOf) ? body.notDuplicateOf.map((n) => int(n, "notDuplicateOf")) : undefined;
    const outcome = await postReceipt(record, user.name, { ...receiptDeps(), ...(notDup ? { confirmNotDuplicateOf: notDup } : {}) });
    return { outcome, receipt: receiptView(record, deps.receiptsConfig) };
  });
  on("POST", "/api/receipts/:id/resolve", OFFICE, async ({ user, params, body }) => {
    const record = await getReceipt(params[0] as string);
    const finding = body.notCreated === true ? { notCreated: true as const } : { billId: int(body.billId, "billId") };
    await resolveAmbiguous(record, user.name, finding, receiptDeps());
    return receiptView(record, deps.receiptsConfig);
  });

  // ---------- owner ----------
  on("GET", "/api/owner", OWNER, async () => {
    const [receivables, open] = await Promise.all([loadReceivables(deps.reader), openJobs()]);
    const leads = await deps.leads.list();
    const receipts = await deps.receipts.list();
    const monthStart = localDay().slice(0, 8);
    return {
      receivables,
      workload: workload(open.jobs, deps.ops),
      leads: { open: leads.filter((l) => l.state !== "CLOSED" && l.state !== "ACTIONED").length, thisMonth: leads.filter((l) => l.receivedAt.slice(0, 8) === monthStart).length },
      receipts: { waiting: receipts.filter((r) => ["READY", "NEEDS_REVIEW", "APPROVED"].includes(r.state)).length },
    };
  });

  // ---------- problems ----------
  on("GET", "/api/problems", OFFICE, async () =>
    (await deps.problems.open()).map((p) => ({ key: p.key, at: p.at, workflow: p.workflow, action: `${p.method} ${p.path}`, by: p.approvedBy, outcome: p.outcome, plain: explain(p), detail: p.detail ?? null, recordId: p.recordId ?? null })),
  );
  on("POST", "/api/problems/ack", OFFICE, async ({ user, body }) => {
    await deps.problems.acknowledge(str(body, "key", 200), user.name, str(body, "note", 500));
    return { ok: true };
  });

  // ---------- alerts (owner) ----------
  on("POST", "/api/alerts/test", OWNER, async ({ user }) => {
    if (deps.notifier instanceof NullNotifier) return { configured: false, sent: false };
    const sent = await deps.notifier.send(`Test alert from Classic Fireplace Operations, sent by ${user.name}. Gas and CO calls and Striven problems will appear in this space.`);
    return { configured: true, sent };
  });

  // ---------- people (owner) ----------
  on("GET", "/api/users", OWNER, async () => ({ users: deps.users.list(), technicians: deps.ops.technicians }));
  on("POST", "/api/users", OWNER, async ({ body }) => {
    const role = str(body, "role", 10);
    if (role !== "owner" && role !== "office" && role !== "tech") throw new HttpError(400, "role must be owner, office or tech");
    const pin = typeof body.pin === "string" && body.pin !== "" ? body.pin : undefined;
    if (pin !== undefined && !/^\d{6,12}$/.test(pin)) throw new HttpError(400, "A PIN is 6 to 12 digits.");
    const employeeId = body.employeeId === undefined || body.employeeId === "" || body.employeeId === null ? undefined : int(body.employeeId, "employeeId");
    await deps.users.upsert({ name: str(body, "name", 60), role, ...(pin ? { pin } : {}), ...(employeeId ? { employeeId } : {}) });
    return { users: deps.users.list() };
  });
  on("POST", "/api/users/remove", OWNER, async ({ user, body }) => {
    const name = str(body, "name", 60);
    if (name.trim().toLowerCase() === user.name.toLowerCase()) throw new HttpError(400, "You cannot remove yourself.");
    await deps.users.remove(name);
    return { users: deps.users.list() };
  });

  // ---------- plumbing ----------
  const send = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers });
    res.end(JSON.stringify(body));
  };

  const readBody = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > MAX_BODY) throw new HttpError(413, "Request too large");
      chunks.push(chunk as Buffer);
    }
    if (size === 0) return {};
    try {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error();
      return parsed as Record<string, unknown>;
    } catch {
      throw new HttpError(400, "Body must be a JSON object");
    }
  };

  const cookie = (req: IncomingMessage, name: string) =>
    (req.headers.cookie ?? "")
      .split(";")
      .map((c) => c.trim().split("="))
      .find(([k]) => k === name)?.[1];

  const sessionCookie = (value: string, maxAge: number) =>
    `sos_session=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${deps.secureCookie ? "; Secure" : ""}`;

  return async (req, res) => {
    const url = new URL(req.url ?? "/", "http://local");
    try {
      if (req.method === "GET" && STATIC[url.pathname]) {
        const file = STATIC[url.pathname] as string;
        const data = await readFile(join(deps.webDir, file));
        res.writeHead(200, {
          "Content-Type": TYPES[extname(file)] ?? "application/octet-stream",
          "Cache-Control": file === "sw.js" || file === "index.html" ? "no-cache" : "max-age=300",
          "Content-Security-Policy": "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; connect-src 'self'",
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
        });
        res.end(data);
        return;
      }
      if (url.pathname === "/healthz" && req.method === "GET") return send(res, 200, { ok: true });
      if (!url.pathname.startsWith("/api/")) return send(res, 404, { error: "Not found" });
      if (req.method === "POST" && req.headers["x-requested-with"] !== "sos") throw new HttpError(403, "Missing request header");

      if (url.pathname === "/api/login" && req.method === "POST") {
        const body = await readBody(req);
        const user = deps.sessions.login(deps.users, str(body, "name", 80), str(body, "pin", 20));
        if (!user) throw new HttpError(401, "Name or PIN is wrong.");
        return send(res, 200, { name: user.name, role: user.role }, { "Set-Cookie": sessionCookie(deps.sessions.issue(user), 12 * 3600) });
      }
      if (url.pathname === "/api/logout" && req.method === "POST") {
        return send(res, 200, { ok: true }, { "Set-Cookie": sessionCookie("", 0) });
      }

      const user = deps.sessions.read(cookie(req, "sos_session"), deps.users);
      if (!user) throw new HttpError(401, "Please sign in.");

      const photo = url.pathname.match(/^\/api\/receipts\/([A-Za-z0-9-]+)\/photo$/);
      if (photo && req.method === "GET") {
        const record = await getReceipt(photo[1] as string);
        if (user.role === "tech" && record.submittedBy !== user.name) throw new HttpError(403, "Not your receipt");
        res.writeHead(200, { "Content-Type": record.image.mediaType, "Cache-Control": "private, max-age=3600", "X-Content-Type-Options": "nosniff" });
        res.end(await deps.receipts.readImage(record.image));
        return;
      }

      for (const route of routes) {
        if (route.method !== req.method) continue;
        const match = url.pathname.match(route.pattern);
        if (!match) continue;
        if (!route.roles.includes(user.role)) throw new HttpError(403, "Your role cannot do this.");
        const body = req.method === "POST" ? await readBody(req) : {};
        return send(res, 200, await route.handler({ req, user, params: match.slice(1), body, url }));
      }
      throw new HttpError(404, "Not found");
    } catch (error) {
      if (error instanceof HttpError) return send(res, error.status, { error: error.message });
      const message = error instanceof Error ? error.message : String(error);
      // Workflow errors are written for people; anything else is logged without request data.
      const known = error instanceof Error && /^(WorkflowError|BillDraftError|Error)$/.test(error.name);
      if (!known) console.error(`[ops] ${req.method} ${url.pathname}: ${message}`);
      return send(res, known ? 400 : 500, { error: known ? message : "Something went wrong on the server." });
    }
  };
}
