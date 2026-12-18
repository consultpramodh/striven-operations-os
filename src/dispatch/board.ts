import { actionKey } from "../ops/keys.js";
import type { OpsConfig, Technician } from "../ops/config.js";
import { searchRows, toPascalKeys, type StrivenReadApi } from "../striven/casing.js";
import type { StrivenWriteGate, WriteOutcome } from "../striven/write-gate.js";

export interface Job {
  id: number;
  title: string;
  type: string;
  status: string;
  customer: string | null;
  customerId: number | null;
  location: string | null;
  start: string | null;
  techIds: number[];
}

export interface Board {
  date: string;
  unassigned: Job[];
  unscheduled: Job[];
  byTech: Array<{ tech: Technician; jobs: Job[] }>;
  loadedAt: string;
  truncated: boolean;
}

interface TaskRow {
  Id?: number;
  Status?: { Name?: string };
}

interface TaskDetail {
  Id?: number;
  Title?: string;
  Type?: { Name?: string };
  Status?: { Name?: string };
  Customer?: { Id?: number; Name?: string };
  Location?: { Name?: string };
  StartDateTime?: string | null;
  Assignments?: Array<{ Id?: number; Type?: string }>;
}

const CLOSED = /done|complete|cancel|closed/i;
const MAX_PAGES = 5;

/** "2026-12-18" in local time, never via toISOString. */
export function localDay(date: Date = new Date()): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        out[index] = await fn(items[index] as T);
      }
    }),
  );
  return out;
}

export function toJob(detail: TaskDetail): Job | null {
  if (typeof detail.Id !== "number") return null;
  return {
    id: detail.Id,
    title: detail.Title ?? `Task ${detail.Id}`,
    type: detail.Type?.Name ?? "",
    status: detail.Status?.Name ?? "",
    customer: detail.Customer?.Name ?? null,
    customerId: detail.Customer?.Id ?? null,
    location: detail.Location?.Name ?? null,
    start: detail.StartDateTime ?? null,
    techIds: (detail.Assignments ?? [])
      .filter((a) => (a.Type ?? "").toLowerCase() === "employee" && typeof a.Id === "number")
      .map((a) => a.Id as number),
  };
}

/** Open jobs of the configured task types, read from Striven. */
export async function loadOpenJobs(reader: StrivenReadApi, config: OpsConfig): Promise<{ jobs: Job[]; truncated: boolean }> {
  if (config.jobTaskTypeIds.length === 0) throw new Error("jobTaskTypeIds is not set in the ops config.");
  const ids: number[] = [];
  let truncated = true;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const { rows, totalCount } = searchRows<TaskRow>(
      await reader.search("/v2/tasks/search", {
        Type: config.jobTaskTypeIds.map((id) => ({ Id: id })),
        PageIndex: page,
        PageSize: 100,
      }),
      "task search",
    );
    for (const row of rows) if (typeof row.Id === "number" && !CLOSED.test(row.Status?.Name ?? "")) ids.push(row.Id);
    if (rows.length < 100 || (totalCount !== undefined && (page + 1) * 100 >= totalCount)) {
      truncated = false;
      break;
    }
  }
  const details = await mapLimit(ids, 5, async (id) => toPascalKeys(await reader.get<unknown>(`/v2/tasks/${id}`)) as TaskDetail);
  return { jobs: details.map(toJob).filter((job): job is Job => job !== null), truncated };
}

/** Groups open jobs into the day's board. */
export function buildBoard(jobs: Job[], config: OpsConfig, date: string, truncated = false): Board {
  const techIds = new Set(config.technicians.map((t) => t.employeeId));
  const sorted = [...jobs].sort((a, b) => (a.start ?? "").localeCompare(b.start ?? ""));
  return {
    date,
    unassigned: sorted.filter((job) => !job.techIds.some((id) => techIds.has(id))),
    unscheduled: sorted.filter((job) => !job.start && job.techIds.some((id) => techIds.has(id))),
    byTech: config.technicians.map((tech) => ({
      tech,
      jobs: sorted.filter((job) => job.techIds.includes(tech.employeeId) && job.start?.slice(0, 10) === date),
    })),
    loadedAt: new Date().toISOString(),
    truncated,
  };
}

function techById(config: OpsConfig, employeeId: number): Technician {
  const tech = config.technicians.find((t) => t.employeeId === employeeId);
  if (!tech) throw new Error(`Employee ${employeeId} is not a technician in the ops config.`);
  return tech;
}

async function assignmentsOf(reader: StrivenReadApi, taskId: number): Promise<number[]> {
  const list = toPascalKeys(await reader.get<unknown>(`/v2/tasks/${taskId}/assignments`));
  if (!Array.isArray(list)) throw new Error("Unexpected assignments response from Striven.");
  return (list as Array<{ Id?: number; Type?: string }>)
    .filter((a) => (a.Type ?? "").toLowerCase() === "employee" && typeof a.Id === "number")
    .map((a) => a.Id as number);
}

/**
 * Gives a job to one technician: adds them, then takes it from any other configured
 * technician. Assignees who are not technicians (an office pool, say) are left alone.
 */
export async function moveJob(
  taskId: number,
  employeeId: number,
  by: string,
  deps: { reader: StrivenReadApi; gate: StrivenWriteGate; config: OpsConfig },
): Promise<WriteOutcome[]> {
  const tech = techById(deps.config, employeeId);
  const outcomes: WriteOutcome[] = [];
  const add = await deps.gate.execute({
    workflow: "dispatch",
    method: "POST",
    mode: "change",
    path: `/v2/tasks/${taskId}/assignments`,
    body: { Id: tech.employeeId, Type: "employee" },
    idempotencyKey: actionKey("assign", taskId, tech.employeeId, by, Date.now()),
    approvedBy: by,
    searchBeforeCreate: async () => ({ existingId: (await assignmentsOf(deps.reader, taskId)).includes(tech.employeeId) ? taskId : null }),
    createdId: () => taskId,
    verify: async () => {
      const ok = (await assignmentsOf(deps.reader, taskId)).includes(tech.employeeId);
      return { ok, detail: ok ? `task ${taskId} assigned to ${tech.name}` : `${tech.name} does not show on task ${taskId}` };
    },
  });
  outcomes.push(add);
  if (add.kind !== "CREATED_VERIFIED" && add.kind !== "ALREADY_EXISTS") return outcomes;
  const others = deps.config.technicians.filter((t) => t.employeeId !== employeeId);
  const current = await assignmentsOf(deps.reader, taskId);
  for (const other of others.filter((t) => current.includes(t.employeeId))) {
    outcomes.push(await unassign(taskId, other.employeeId, by, deps));
  }
  return outcomes;
}

export async function unassign(
  taskId: number,
  employeeId: number,
  by: string,
  deps: { reader: StrivenReadApi; gate: StrivenWriteGate; config: OpsConfig },
): Promise<WriteOutcome> {
  const tech = techById(deps.config, employeeId);
  return deps.gate.execute({
    workflow: "dispatch",
    method: "DELETE",
    mode: "change",
    path: `/v2/tasks/${taskId}/assignments`,
    body: { Id: tech.employeeId, Type: "employee" },
    idempotencyKey: actionKey("unassign", taskId, tech.employeeId, by, Date.now()),
    approvedBy: by,
    searchBeforeCreate: async () => ({ existingId: (await assignmentsOf(deps.reader, taskId)).includes(tech.employeeId) ? null : taskId }),
    createdId: () => taskId,
    verify: async () => {
      const ok = !(await assignmentsOf(deps.reader, taskId)).includes(tech.employeeId);
      return { ok, detail: ok ? `${tech.name} taken off task ${taskId}` : `${tech.name} is still on task ${taskId}` };
    },
  });
}

/** Sets when a job starts, as company-local "YYYY-MM-DDTHH:mm:00". */
export async function scheduleJob(
  taskId: number,
  start: string,
  by: string,
  deps: { reader: StrivenReadApi; gate: StrivenWriteGate },
): Promise<WriteOutcome> {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(start)) throw new Error("Start must look like 2026-12-18T10:30.");
  const wanted = `${start}:00`;
  const startOf = async () => (toPascalKeys(await deps.reader.get<unknown>(`/v2/tasks/${taskId}`)) as TaskDetail).StartDateTime ?? "";
  return deps.gate.execute({
    workflow: "dispatch",
    method: "PATCH",
    mode: "change",
    path: `/v2/tasks/${taskId}`,
    body: { StartDateTime: wanted },
    idempotencyKey: actionKey("schedule", taskId, wanted, by),
    approvedBy: by,
    searchBeforeCreate: async () => ({ existingId: (await startOf()).startsWith(start) ? taskId : null }),
    createdId: () => taskId,
    verify: async () => {
      const now = await startOf();
      const ok = now.startsWith(start);
      return { ok, detail: ok ? `task ${taskId} starts ${start.replace("T", " ")}` : `task ${taskId} start reads back as ${now || "empty"}` };
    },
  });
}
