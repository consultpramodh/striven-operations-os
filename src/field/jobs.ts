import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { loadOpenJobs, type Job } from "../dispatch/board.js";
import { actionKey } from "../ops/keys.js";
import type { OpsConfig, Technician } from "../ops/config.js";
import { toPascalKeys, type StrivenReadApi } from "../striven/casing.js";
import type { StrivenWriteGate, WriteOutcome } from "../striven/write-gate.js";

export interface ChecklistItem {
  id: number;
  name: string;
  notes: string;
}

/**
 * Striven's checklist API does not say which items are ticked, so the field app keeps
 * its own record of checklist actions that Striven accepted. A phone that replays its
 * offline queue twice is then a no-op the second time.
 */
export class FieldLedger {
  private done: Set<string> | null = null;
  constructor(private readonly path: string) {}

  private async load(): Promise<Set<string>> {
    if (this.done) return this.done;
    try {
      const lines = (await readFile(this.path, "utf8")).split("\n").filter(Boolean);
      this.done = new Set(lines.map((line) => (JSON.parse(line) as { key: string }).key));
    } catch {
      this.done = new Set();
    }
    return this.done;
  }

  async has(key: string): Promise<boolean> {
    return (await this.load()).has(key);
  }

  async add(key: string, detail: Record<string, unknown>): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    await appendFile(this.path, `${JSON.stringify({ key, at: new Date().toISOString(), ...detail })}\n`, "utf8");
    (await this.load()).add(key);
  }
}

function tech(config: OpsConfig, employeeId: number): Technician {
  const found = config.technicians.find((t) => t.employeeId === employeeId);
  if (!found) throw new Error("You are not set up as a technician.");
  return found;
}

/** A technician's open jobs for a day, plus any of theirs with no start time yet. */
export async function jobsFor(reader: StrivenReadApi, config: OpsConfig, employeeId: number, date: string): Promise<Job[]> {
  tech(config, employeeId);
  const { jobs } = await loadOpenJobs(reader, config);
  return jobs
    .filter((job) => job.techIds.includes(employeeId) && (!job.start || job.start.slice(0, 10) === date))
    .sort((a, b) => (a.start ?? "99").localeCompare(b.start ?? "99"));
}

async function assertAssigned(reader: StrivenReadApi, taskId: number, employeeId: number): Promise<void> {
  const list = toPascalKeys(await reader.get<unknown>(`/v2/tasks/${taskId}/assignments`));
  const ids = Array.isArray(list)
    ? (list as Array<{ Id?: number; Type?: string }>).filter((a) => (a.Type ?? "").toLowerCase() === "employee").map((a) => a.Id)
    : [];
  if (!ids.includes(employeeId)) throw new Error("This job is not assigned to you.");
}

export async function checklist(reader: StrivenReadApi, taskId: number): Promise<ChecklistItem[]> {
  const list = toPascalKeys(await reader.get<unknown>(`/v2/tasks/${taskId}/checklist-items`));
  if (!Array.isArray(list)) throw new Error("Unexpected checklist response from Striven.");
  return (list as Array<{ Id?: number; Name?: string; Notes?: string | null }>)
    .filter((item) => typeof item.Id === "number")
    .map((item) => ({ id: item.Id as number, name: item.Name ?? "", notes: item.Notes ?? "" }));
}

/** Ticks one checklist item. clientActionId comes from the phone, so a replay is recognised. */
export async function tickItem(
  input: { taskId: number; itemId: number; notes: string; employeeId: number; clientActionId: string },
  deps: { reader: StrivenReadApi; gate: StrivenWriteGate; config: OpsConfig; ledger: FieldLedger },
): Promise<WriteOutcome> {
  const who = tech(deps.config, input.employeeId);
  if (input.notes.length > 2000) throw new Error("Keep checklist notes under 2000 characters.");
  await assertAssigned(deps.reader, input.taskId, input.employeeId);
  const key = actionKey("tick", input.taskId, input.itemId, input.clientActionId);
  const outcome = await deps.gate.execute({
    workflow: "field",
    method: "POST",
    mode: "change",
    path: `/v2/tasks/${input.taskId}/checklist-items/${input.itemId}`,
    body: input.notes,
    idempotencyKey: key,
    approvedBy: who.name,
    searchBeforeCreate: async () => ({ existingId: (await deps.ledger.has(key)) ? input.taskId : null }),
    createdId: () => input.taskId,
    verify: async () => {
      const item = (await checklist(deps.reader, input.taskId)).find((i) => i.id === input.itemId);
      const ok = Boolean(item) && (!input.notes || item?.notes.includes(input.notes) === true);
      return { ok, detail: ok ? `checklist item ${input.itemId} recorded` : `checklist item ${input.itemId} did not read back as expected` };
    },
  });
  if (outcome.kind === "CREATED_VERIFIED") await deps.ledger.add(key, { taskId: input.taskId, itemId: input.itemId, by: who.name });
  return outcome;
}

/** Marks a job done in Striven. A job already done is left as it is. */
export async function completeJob(
  input: { taskId: number; employeeId: number },
  deps: { reader: StrivenReadApi; gate: StrivenWriteGate; config: OpsConfig },
): Promise<WriteOutcome> {
  const who = tech(deps.config, input.employeeId);
  await assertAssigned(deps.reader, input.taskId, input.employeeId);
  const status = async () => (toPascalKeys(await deps.reader.get<unknown>(`/v2/tasks/${input.taskId}`)) as { Status?: { Name?: string } }).Status?.Name ?? "";
  return deps.gate.execute({
    workflow: "field",
    method: "POST",
    mode: "change",
    path: `/v2/tasks/${input.taskId}/mark-done`,
    body: [],
    idempotencyKey: actionKey("done", input.taskId),
    approvedBy: who.name,
    searchBeforeCreate: async () => ({ existingId: /done|complete/i.test(await status()) ? input.taskId : null }),
    createdId: () => input.taskId,
    verify: async () => {
      const now = await status();
      const ok = /done|complete/i.test(now);
      return { ok, detail: ok ? `task ${input.taskId} marked done by ${who.name}` : `task ${input.taskId} status reads ${now || "empty"}` };
    },
  });
}
