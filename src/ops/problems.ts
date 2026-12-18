import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { PROBLEM_OUTCOMES, type AuditEntry } from "../striven/write-gate.js";

export interface Problem extends AuditEntry {
  key: string;
}

const PLAIN: Record<string, string> = {
  REJECTED: "Striven refused this change.",
  AMBIGUOUS: "Unclear whether Striven saved this. Check Striven before trying again.",
  BLOCKED: "The app stopped this change before sending it.",
};

export function explain(problem: AuditEntry): string {
  return PLAIN[problem.outcome] ?? problem.outcome;
}

async function lines(path: string): Promise<unknown[]> {
  if (!existsSync(path)) return [];
  const out: unknown[] = [];
  for (const line of (await readFile(path, "utf8")).split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // A torn last line from a crash is skipped, not fatal.
    }
  }
  return out;
}

/** Striven changes that need a person, from the audit ledger, until someone marks them dealt with. */
export class ProblemInbox {
  constructor(
    private readonly ledgerPath: string,
    private readonly ackPath: string,
  ) {}

  static keyOf(entry: AuditEntry): string {
    return `${entry.at}|${entry.idempotencyKey}`;
  }

  async open(limit = 200): Promise<Problem[]> {
    const acked = new Set((await lines(this.ackPath)).map((a) => (a as { key?: string }).key));
    const problems: Problem[] = [];
    for (const raw of await lines(this.ledgerPath)) {
      const entry = raw as AuditEntry;
      if (!PROBLEM_OUTCOMES.has(entry.outcome)) continue;
      const key = ProblemInbox.keyOf(entry);
      if (!acked.has(key)) problems.push({ ...entry, key });
    }
    return problems.reverse().slice(0, limit);
  }

  async acknowledge(key: string, by: string, note: string): Promise<void> {
    if (!(await this.open(10_000)).some((p) => p.key === key)) throw new Error("That problem is not open.");
    await mkdir(dirname(this.ackPath), { recursive: true });
    await appendFile(this.ackPath, `${JSON.stringify({ key, by, note: note.slice(0, 500), at: new Date().toISOString() })}\n`, "utf8");
  }
}
