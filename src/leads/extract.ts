import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { LeadExtractionSchema, type LeadExtraction } from "./schema.js";

export interface LeadExtractor {
  extract(text: string, source: string): Promise<LeadExtraction>;
}

const SYSTEM_PROMPT = `You read incoming messages for a fireplace, stove and hearth dealer in Canada: call transcripts, voicemails, web forms and emails.
Report only what the message says. Leave a field null when it is not stated; never guess a name, number or address.
intent: service = something they own needs repair or maintenance; quote = they want to buy or install something; parts = they want a part or accessory; billing = invoices or payments.
urgency: urgent = no heat, safety, or a firm deadline within 2 days; soon = within 2 weeks; routine = anything else.
Set safety_concern for any mention of gas smell, carbon monoxide alarm, smoke inside, flames outside the appliance, or a cracked firebox or glass.`;

export class ClaudeLeadExtractor implements LeadExtractor {
  private readonly client: Anthropic;
  constructor(
    private readonly model = process.env.LEADS_MODEL ?? "claude-opus-5-5",
    client?: Anthropic,
  ) {
    this.client = client ?? new Anthropic();
  }

  async extract(text: string, source: string): Promise<LeadExtraction> {
    const response = await this.client.beta.messages.parse({
      model: this.model,
      max_tokens: 4000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: "low", format: betaZodOutputFormat(LeadExtractionSchema) },
      system: SYSTEM_PROMPT,
      messages: [{ role: "user", content: `Source: ${source}\n\n<message>\n${text}\n</message>` }],
    });
    if (response.stop_reason === "refusal") throw new Error("The model declined to read this message.");
    if (response.stop_reason === "max_tokens") throw new Error("Reading the message was cut off.");
    if (!response.parsed_output) throw new Error("Reading the message returned no structured output.");
    return response.parsed_output;
  }
}
