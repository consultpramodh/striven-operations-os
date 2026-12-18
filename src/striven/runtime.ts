import { join } from "node:path";
import type { AppConfig } from "../config/env.js";
import { StrivenTokenManager } from "./auth.js";
import { PascalCaseReader, type StrivenReadApi } from "./casing.js";
import { StrivenReadOnlyClient } from "./client.js";
import { ApiMeter } from "./metrics.js";
import { AuditLedger, StrivenWriteGate, switchesFromEnv } from "./write-gate.js";

export interface StrivenRuntime {
  reader: StrivenReadApi;
  gate: StrivenWriteGate;
  meter: ApiMeter;
}

/** One reader and one write gate per process, sharing a token and an audit ledger. */
export function createStrivenRuntime(app: AppConfig, dataDir: string, env: NodeJS.ProcessEnv = process.env): StrivenRuntime {
  const meter = new ApiMeter();
  const tokens = new StrivenTokenManager(app.strivenBaseUrl, app.strivenClientId, app.strivenClientSecret);
  const reader = new PascalCaseReader(new StrivenReadOnlyClient(app.strivenBaseUrl, tokens, meter));
  const gate = new StrivenWriteGate(
    app.strivenBaseUrl,
    tokens,
    meter,
    switchesFromEnv(env),
    new AuditLedger(join(dataDir, "audit-ledger.jsonl")),
  );
  return { reader, gate, meter };
}
