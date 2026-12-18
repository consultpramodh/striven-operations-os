import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { ReceiptExtractionSchema, type ReceiptExtraction } from "./extraction-schema.js";
import type { ReceiptImage } from "./types.js";

export interface ReceiptExtractor {
  readonly model: string;
  extract(image: ReceiptImage, data: Buffer): Promise<ReceiptExtraction>;
}

const SYSTEM_PROMPT = `You read photos of purchase receipts and supplier invoices for a fireplace and hearth retailer in Canada.
Report only what is printed on the receipt. When a value is missing, cut off, smudged or ambiguous, return null for it: a bookkeeper will fill it in. Never estimate or calculate a value that is not printed.
Amounts are plain numbers without currency symbols. Report a card number only as its last 4 digits.`;

export class ExtractionRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExtractionRefusedError";
  }
}

/** Reads a receipt photo with Claude and returns schema-validated fields. */
export class ClaudeReceiptExtractor implements ReceiptExtractor {
  readonly model: string;
  private readonly client: Anthropic;

  constructor(options: { model?: string; client?: Anthropic } = {}) {
    this.model = options.model ?? "claude-opus-5-5";
    this.client = options.client ?? new Anthropic();
  }

  async extract(image: ReceiptImage, data: Buffer): Promise<ReceiptExtraction> {
    const response = await this.client.beta.messages.parse({
      model: this.model,
      max_tokens: 16000,
      // If the model declines, the API retries the same request on a fallback model.
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: "medium", format: betaZodOutputFormat(ReceiptExtractionSchema) },
      system: SYSTEM_PROMPT,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "image",
              source: { type: "base64", media_type: image.mediaType, data: data.toString("base64") },
            },
            { type: "text", text: "Extract the receipt fields." },
          ],
        },
      ],
    });

    if (response.stop_reason === "refusal") {
      throw new ExtractionRefusedError("The model declined to read this image.");
    }
    if (response.stop_reason === "max_tokens") {
      throw new Error("Receipt extraction was cut off before it finished.");
    }
    if (!response.parsed_output) {
      throw new Error("Receipt extraction returned no structured output.");
    }
    return response.parsed_output;
  }
}
