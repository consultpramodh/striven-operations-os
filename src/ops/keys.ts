import { createHash } from "node:crypto";

/** A stable idempotency key: the same action on the same record always gets the same key. */
export function actionKey(...parts: Array<string | number>): string {
  return createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 24);
}
