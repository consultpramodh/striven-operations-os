/**
 * Alerts to people: a gas or CO call, or a Striven change that failed or is unclear.
 *
 * WebhookNotifier posts {"text": "..."} to an incoming-webhook URL, which Slack, Microsoft
 * Teams workflows and Google Chat all accept. Sending never throws and never blocks the
 * request that caused it: a failed alert is logged by status only.
 */
export interface Notifier {
  send(text: string): Promise<boolean>;
}

export class NullNotifier implements Notifier {
  readonly sent: string[] = [];
  async send(text: string): Promise<boolean> {
    this.sent.push(text);
    return false;
  }
}

export class WebhookNotifier implements Notifier {
  constructor(
    private readonly url: string,
    private readonly timeoutMs = 5_000,
  ) {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") throw new Error("ALERT_WEBHOOK_URL must be an https URL.");
  }

  async send(text: string): Promise<boolean> {
    try {
      const response = await fetch(this.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: text.slice(0, 3000) }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!response.ok) console.error(`[ops] alert webhook answered HTTP ${response.status}`);
      return response.ok;
    } catch {
      console.error("[ops] alert webhook could not be reached");
      return false;
    }
  }
}

export function notifierFromEnv(env: NodeJS.ProcessEnv = process.env): Notifier {
  return env.ALERT_WEBHOOK_URL ? new WebhookNotifier(env.ALERT_WEBHOOK_URL) : new NullNotifier();
}
