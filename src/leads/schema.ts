import { z } from "zod";

/** What Claude may report about an incoming call, voicemail, web form or email. Nothing is inferred. */
export const LeadExtractionSchema = z.object({
  first_name: z.string().nullable(),
  last_name: z.string().nullable(),
  company: z.string().nullable().describe("Business name, only if the caller is calling for a business"),
  phone: z.string().nullable().describe("Callback number exactly as given"),
  email: z.string().nullable(),
  address: z.string().nullable().describe("Service address if given"),
  intent: z.enum(["service", "quote", "parts", "billing", "other"]),
  urgency: z.enum(["urgent", "soon", "routine"]),
  safety_concern: z
    .boolean()
    .describe("True if the message mentions a gas smell, carbon monoxide alarm, smoke in the house, fire outside the appliance or a cracked firebox"),
  summary: z.string().describe("Two sentences for the office: what they need and any deadline"),
  product_mentioned: z.string().nullable().describe("Appliance brand, model or type if mentioned"),
  preferred_times: z.string().nullable(),
});

export type LeadExtraction = z.infer<typeof LeadExtractionSchema>;
