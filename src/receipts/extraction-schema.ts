import { z } from "zod";

/**
 * What the model may report from a receipt photo. Every field is nullable:
 * the model must return null rather than guess anything it cannot read.
 * Deterministic code (validate.ts) decides what the numbers mean.
 */
export const ReceiptExtractionSchema = z.object({
  legible: z.boolean().describe("False if the photo is too blurry, cut off or dark to read the totals."),
  is_receipt: z.boolean().describe("False if the image is not a purchase receipt or invoice."),
  vendor_name: z.string().nullable().describe("Store or supplier name as printed."),
  vendor_address: z.string().nullable(),
  receipt_date: z
    .string()
    .nullable()
    .describe("Purchase date as YYYY-MM-DD. Null if not printed or not readable."),
  reference_number: z
    .string()
    .nullable()
    .describe("Receipt, transaction or invoice number as printed."),
  currency: z.string().nullable().describe("ISO 4217 code if printed or clearly implied, e.g. CAD."),
  subtotal: z.number().nullable().describe("Amount before tax."),
  tax_total: z.number().nullable().describe("Sum of all tax lines (GST, HST, PST, QST)."),
  tax_lines: z.array(
    z.object({
      label: z.string().describe("Tax label as printed, e.g. HST 13%."),
      amount: z.number(),
    }),
  ),
  total: z.number().nullable().describe("Final amount charged, including tax."),
  payment_method: z
    .enum(["credit_card", "debit", "cash", "cheque", "account", "other"])
    .nullable(),
  card_last4: z.string().nullable().describe("Last 4 digits of the card if printed; never a full number."),
  line_items: z.array(
    z.object({
      description: z.string(),
      amount: z.number().nullable(),
    }),
  ),
  notes: z
    .string()
    .nullable()
    .describe("Anything a bookkeeper should know: handwritten edits, refunds, partial payments."),
});

export type ReceiptExtraction = z.infer<typeof ReceiptExtractionSchema>;
