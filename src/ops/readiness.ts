/**
 * Live, read-only readiness check for the operations app (calls, dispatch, field,
 * price lists, owner).
 *
 * Answers: can these credentials read what each module reads, do the responses carry
 * the fields the modules depend on, and which IDs belong in tenant-manifest/ops.config.json
 * (task types, opportunity types, technicians' employee IDs)?
 *
 * Never writes: StrivenReadOnlyClient allows GET and POST to .../search only. Findings
 * (names, IDs) go to a JSON file that CI encrypts; stdout gets only check names and
 * pass/fail, because this repo's Actions logs are public. Employee emails are not kept.
 */
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { loadConfig } from "../config/env.js";
import { allPages, errorStatus, hasKeys } from "../receipts/readiness.js";
import { StrivenTokenManager } from "../striven/auth.js";
import { PascalCaseReader, searchRows, type StrivenReadApi } from "../striven/casing.js";
import { StrivenReadOnlyClient } from "../striven/client.js";
import { StrivenHttpError } from "../striven/errors.js";
import { ApiMeter } from "../striven/metrics.js";
import { loadOpsConfig } from "./config.js";

interface Check {
  name: string;
  ok: boolean;
  critical: boolean;
  status?: number;
  note?: string;
}

type Row = Record<string, unknown>;

function asRows(result: unknown, what: string): Row[] {
  return Array.isArray(result) ? (result as Row[]) : searchRows<Row>(result, what).rows;
}

function named(rows: Row[], extra: (row: Row) => Row = () => ({})): Array<Row & { id: number; name: string }> {
  return rows
    .filter((row) => typeof row.Id === "number")
    .map((row) => ({ id: row.Id as number, name: String(row.Name ?? ""), ...extra(row) }));
}

export async function runOpsReadiness(reader: StrivenReadApi): Promise<{ checks: Check[]; report: Record<string, unknown> }> {
  const checks: Check[] = [];
  const report: Record<string, unknown> = { generatedAt: new Date().toISOString() };

  async function check<T>(name: string, critical: boolean, fn: () => Promise<{ value: T; note?: string | undefined; ok?: boolean }>): Promise<T | undefined> {
    try {
      const { value, note, ok } = await fn();
      checks.push({ name, ok: ok ?? true, critical, ...(note ? { note } : {}) });
      return value;
    } catch (error) {
      const status = errorStatus(error);
      checks.push({
        name,
        ok: false,
        critical,
        ...(status === undefined ? {} : { status }),
        note: status === undefined ? "request failed (shape or network)" : "Striven refused",
      });
      report[`error:${name}`] = error instanceof Error ? error.message : String(error);
      return undefined;
    }
  }
  const missingNote = (missing: string[]) => (missing.length ? `missing fields: ${missing.join(", ")}` : undefined);

  // Task types: fill jobTaskTypeIds and serviceTaskTypeId.
  const taskTypes = await check("task types readable", true, async () => {
    const rows = asRows(await reader.get<unknown>("/v2/tasks/types"), "task types");
    return { value: named(rows, (row) => (typeof row.Active === "boolean" ? { active: row.Active } : {})) };
  });
  if (taskTypes) report.taskTypes = taskTypes;

  // Mark-done custom fields: completeJob sends none, so a required one would block it.
  if (taskTypes) {
    const required: Record<string, string[]> = {};
    await check("mark-done custom fields readable per task type", false, async () => {
      for (const type of taskTypes.filter((t) => t.active !== false).slice(0, 40)) {
        const rows = asRows(await reader.get<unknown>(`/v2/tasks/types/${type.id}/mark-done-custom-fields`), "mark-done fields");
        const names = rows.filter((row) => row.IsRequired === true).map((row) => String(row.FieldName ?? row.Id));
        if (names.length) required[String(type.id)] = names;
      }
      return { value: undefined };
    });
    report.markDoneRequiredFields = required;
  }

  // Employees: fill technicians[].employeeId. Names and IDs only.
  const employees = await check("employees readable", true, async () => {
    const rows = asRows(await reader.get<unknown>("/v1/employees"), "employees");
    return { value: named(rows, (row) => (row.IsSystemUser === true ? { systemUser: true } : {})) };
  });
  if (employees) report.employees = employees.sort((a, b) => a.name.localeCompare(b.name));

  // Opportunity types: fill quoteOpportunityTypeId.
  const oppTypes = await check("opportunity types readable", true, async () => {
    const rows = asRows(await reader.get<unknown>("/v1/opportunities/types"), "opportunity types");
    return { value: named(rows) };
  });
  if (oppTypes) report.opportunityTypes = oppTypes;

  // Customers: the call matcher searches by phone and reads Id/Name.
  await check("customers/search readable with Id and Name", true, async () => {
    const { rows } = searchRows<Row>(await reader.search<unknown>("/v1/customers/search", { PageIndex: 0, PageSize: 1 }), "customer search");
    const missing = rows[0] ? hasKeys(rows[0], ["Id", "Name"]) : [];
    return { value: undefined, ok: missing.length === 0, note: rows[0] ? missingNote(missing) : "no customers to inspect" };
  });

  // Tasks: dispatch searches tasks and reads detail fields.
  const firstTask = await check("tasks/search readable", true, async () => {
    const { rows } = searchRows<Row>(await reader.search<unknown>("/v2/tasks/search", { PageIndex: 0, PageSize: 1 }), "task search");
    return { value: rows[0] };
  });
  const taskId = typeof firstTask?.Id === "number" ? firstTask.Id : undefined;
  if (taskId !== undefined) {
    await check("tasks/{id} readable with dispatch fields", true, async () => {
      const task = await reader.get<Row>(`/v2/tasks/${taskId}`);
      const missing = hasKeys(task, ["Id", "Title", "Type", "Status"]);
      const statusOk = typeof (task.Status as { Name?: unknown } | undefined)?.Name === "string";
      if (!statusOk) missing.push("Status.Name");
      return { value: undefined, ok: missing.length === 0, note: missingNote(missing) };
    });
    await check("task assignments readable", true, async () => {
      const list = await reader.get<unknown>(`/v2/tasks/${taskId}/assignments`);
      return { value: undefined, ok: Array.isArray(list), note: Array.isArray(list) ? undefined : "not a list" };
    });
    await check("task checklist readable", true, async () => {
      const list = await reader.get<unknown>(`/v2/tasks/${taskId}/checklist-items`);
      const rows = Array.isArray(list) ? (list as Row[]) : [];
      const missing = rows[0] ? hasKeys(rows[0], ["Id", "Name"]) : [];
      return { value: undefined, ok: Array.isArray(list) && missing.length === 0, note: Array.isArray(list) ? missingNote(missing) : "not a list" };
    });
  } else {
    checks.push({ name: "tasks/{id} readable with dispatch fields", ok: false, critical: true, note: "skipped: no task to read" });
  }

  // Task statuses seen across recent tasks: dispatch hides done/complete/cancel/closed.
  await check("task statuses sampled", false, async () => {
    const { rows } = await allPages<Row>(reader, "/v2/tasks/search", {}, "task search");
    const counts: Record<string, { ids: number[]; count: number }> = {};
    for (const row of rows.slice(0, 2000)) {
      const status = row.Status as { Id?: unknown; Name?: unknown } | undefined;
      const name = String(status?.Name ?? "(none)");
      const entry = (counts[name] ??= { ids: [], count: 0 });
      entry.count += 1;
      if (typeof status?.Id === "number" && !entry.ids.includes(status.Id)) entry.ids.push(status.Id);
    }
    report.taskStatuses = counts;
    return { value: undefined };
  });

  // The board's filters: task types and statuses as plain ID lists.
  if (taskTypes?.length) {
    const typeId = taskTypes.find((t) => t.active !== false && t.id > 0)?.id;
    if (typeId !== undefined) {
      await check("tasks/search filters by Type ID list", true, async () => {
        const { rows } = searchRows<Row>(await reader.search<unknown>("/v2/tasks/search", { Type: [typeId], PageIndex: 0, PageSize: 50 }), "task search");
        const wrong = rows.filter((row) => (row.Type as { Id?: unknown } | undefined)?.Id !== typeId).length;
        return { value: undefined, ok: wrong === 0, note: wrong ? `${wrong} of ${rows.length} rows had another type` : rows.length ? undefined : "no rows to confirm" };
      });
    }
    const statuses = report.taskStatuses as Record<string, { ids: number[] }> | undefined;
    const openId = statuses?.Open?.ids[0];
    if (openId !== undefined) {
      await check("tasks/search filters by Status ID list", true, async () => {
        const { rows } = searchRows<Row>(await reader.search<unknown>("/v2/tasks/search", { Status: [openId], PageIndex: 0, PageSize: 50 }), "task search");
        const wrong = rows.filter((row) => (row.Status as { Id?: unknown } | undefined)?.Id !== openId).length;
        return { value: undefined, ok: wrong === 0, note: wrong ? `${wrong} of ${rows.length} rows had another status` : undefined };
      });
    }
  }

  // Usage evidence for filling the config: how much each task type is used, who is assigned
  // to its recent tasks (field technicians show up on install and service types), and how
  // many opportunities each type has. Counts and IDs only; no customer data is kept.
  if (taskTypes?.length) {
    const usage: Array<{ id: number; name: string; active: boolean; total: number | null; latestCreated: string | null }> = [];
    const assignees: Record<string, Record<string, number>> = {};
    // How recent tasks are assigned: to employees, to another kind of assignee, or to no one.
    const assignmentKinds: Record<string, Record<string, number>> = {};
    await check("task type usage and recent assignees", false, async () => {
      const failed: number[] = [];
      for (const type of taskTypes.filter((t) => t.id > 0)) {
        let found: { rows: Row[]; totalCount: number | undefined };
        try {
          found = searchRows<Row>(
            await reader.search<unknown>("/v2/tasks/search", { Type: [type.id], SortExpression: "DateCreated", SortOrder: 2, PageIndex: 0, PageSize: 20 }),
            "task search",
          );
        } catch (error) {
          failed.push(type.id);
          report[`error:task type ${type.id}`] = error instanceof Error ? error.message : String(error);
          continue;
        }
        const { rows, totalCount } = found;
        usage.push({ id: type.id, name: type.name, active: type.active !== false, total: totalCount ?? null, latestCreated: typeof rows[0]?.DateCreated === "string" ? rows[0].DateCreated.slice(0, 10) : null });
        if (type.active === false) continue;
        const counts: Record<string, number> = {};
        const kinds: Record<string, number> = {};
        for (const row of rows) {
          if (typeof row.Id !== "number") continue;
          const list = await reader.get<unknown>(`/v2/tasks/${row.Id}/assignments`);
          const entries = Array.isArray(list) ? (list as Row[]) : [];
          if (entries.length === 0) kinds.none = (kinds.none ?? 0) + 1;
          for (const a of entries) {
            const kind = String(a.Type ?? "unknown").toLowerCase();
            kinds[kind] = (kinds[kind] ?? 0) + 1;
            if (kind === "employee" && typeof a.Id === "number") counts[String(a.Id)] = (counts[String(a.Id)] ?? 0) + 1;
          }
        }
        if (Object.keys(counts).length) assignees[String(type.id)] = counts;
        assignmentKinds[String(type.id)] = kinds;
      }
      return { value: undefined, ok: failed.length === 0, note: failed.length ? `${failed.length} types could not be read` : undefined };
    });
    report.taskTypeUsage = usage;
    report.recentAssigneesByTaskType = assignees;
    report.recentAssignmentKindsByTaskType = assignmentKinds;
  }
  if (oppTypes?.length) {
    const counts: Array<{ id: number; name: string; total: number | null }> = [];
    await check("opportunity type usage", false, async () => {
      let failed = 0;
      for (const type of oppTypes) {
        try {
          const { totalCount } = searchRows<Row>(await reader.search<unknown>("/v1/opportunities/search", { OpportunityTypeId: type.id, PageIndex: 0, PageSize: 1 }), "opportunity search");
          counts.push({ id: type.id, name: type.name, total: totalCount ?? null });
        } catch (error) {
          failed += 1;
          report[`error:opportunity type ${type.id}`] = error instanceof Error ? error.message : String(error);
        }
      }
      return { value: undefined, ok: failed === 0, note: failed ? `${failed} types could not be read` : undefined };
    });
    report.opportunityTypeUsage = counts;
  }

  // Items: price lists search by ItemNumber and re-read the full item before saving.
  const firstItem = await check("items/search readable", true, async () => {
    const { rows } = searchRows<Row>(await reader.search<unknown>("/v1/items/search", { PageIndex: 0, PageSize: 1 }), "item search");
    return { value: rows[0] };
  });
  const itemId = typeof firstItem?.Id === "number" ? firstItem.Id : undefined;
  if (itemId !== undefined) {
    await check("items/{id} readable with price fields", true, async () => {
      const item = await reader.get<Row>(`/v1/items/${itemId}`);
      const missing = hasKeys(item, ["Id", "Name", "ItemNumber", "ItemType", "Cost", "Price"]);
      report.itemFieldNames = Object.keys(item).sort();
      return { value: undefined, ok: missing.length === 0, note: missingNote(missing) };
    });
  }

  // Invoices: the owner view ages open balances.
  await check("invoices/search readable with open balance fields", true, async () => {
    const { rows } = searchRows<Row>(await reader.search<unknown>("/v1/invoices/search", { WithOpenBalanceOnly: true, PageIndex: 0, PageSize: 1 }), "invoice search");
    const missing = rows[0] ? hasKeys(rows[0], ["Id", "Customer", "DueDate", "OpenBalance"]) : [];
    return { value: undefined, ok: missing.length === 0, note: rows[0] ? missingNote(missing) : "no open invoices to inspect" };
  });

  // If an ops config exists, check that every configured ID is real.
  const configPath = process.env.OPS_CONFIG ?? "tenant-manifest/ops.config.json";
  if (existsSync(configPath)) {
    const config = await loadOpsConfig(configPath);
    const typeIds = new Set((taskTypes ?? []).map((t) => t.id));
    const employeeIds = new Set((employees ?? []).map((e) => e.id));
    const oppIds = new Set((oppTypes ?? []).map((t) => t.id));
    checks.push({ name: "configured job task types exist", ok: config.jobTaskTypeIds.every((id) => typeIds.has(id)), critical: true });
    if (config.serviceTaskTypeId != null) checks.push({ name: "configured service task type exists", ok: typeIds.has(config.serviceTaskTypeId), critical: true });
    if (config.quoteOpportunityTypeId != null) checks.push({ name: "configured quote opportunity type exists", ok: oppIds.has(config.quoteOpportunityTypeId), critical: true });
    checks.push({ name: "every technician is a real employee", ok: config.technicians.every((t) => employeeIds.has(t.employeeId)), critical: true });
  } else {
    checks.push({ name: "ops config present", ok: false, critical: false, note: "not yet created; fill it from this report" });
  }

  return { checks, report };
}

async function main(): Promise<void> {
  const app = loadConfig();
  const meter = new ApiMeter();
  const tokens = new StrivenTokenManager(app.strivenBaseUrl, app.strivenClientId, app.strivenClientSecret);
  const outPath = process.env.READINESS_OUT ?? "out/ops-readiness.json";

  let authOk = true;
  try {
    await tokens.getAccessToken();
  } catch (error) {
    authOk = false;
    console.log(`FAIL  auth${errorStatus(error) ? ` (HTTP ${errorStatus(error)})` : ""}`);
  }

  const { checks, report } = authOk
    ? await runOpsReadiness(new PascalCaseReader(new StrivenReadOnlyClient(app.strivenBaseUrl, tokens, meter)))
    : { checks: [], report: {} };
  checks.unshift({ name: "auth", ok: authOk, critical: true });

  for (const item of checks) {
    const status = item.status ? ` (HTTP ${item.status})` : "";
    console.log(`${item.ok ? "PASS" : item.critical ? "FAIL" : "WARN"}  ${item.name}${status}`);
  }
  const ready = checks.every((item) => item.ok || !item.critical);
  console.log(ready ? "READY: the operations app can read everything it needs." : "NOT READY: see failed checks.");

  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, `${JSON.stringify({ ready, checks, ...report }, null, 2)}\n`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error: unknown) => {
    const safe = error instanceof StrivenHttpError ? `HTTP ${error.status}` : error instanceof Error ? error.message : "error";
    console.log(`Readiness check crashed: ${safe}`);
    process.exitCode = 1;
  });
}
