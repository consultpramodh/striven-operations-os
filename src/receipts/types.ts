import type { ReceiptExtraction } from "./extraction-schema.js";

/**
 * Lifecycle of one receipt. Every receipt needs a manager's approval before
 * anything is written to Striven (bills are risk class R4: financial).
 *
 *   SUBMITTED -> NEEDS_REVIEW | READY -> APPROVED -> POSTED
 *                                    \-> REJECTED
 *   APPROVED -> AMBIGUOUS  (Striven did not answer clearly; check Striven by hand)
 */
export type ReceiptState =
  | "SUBMITTED"
  | "NEEDS_REVIEW"
  | "READY"
  | "APPROVED"
  | "POSTED"
  | "AMBIGUOUS"
  | "REJECTED";

export type IssueSeverity = "block" | "review";

export interface ReceiptIssue {
  code: string;
  severity: IssueSeverity;
  message: string;
}

export type VendorMatchStatus =
  | "CONFIRMED" // a person picked or configured this vendor
  | "EXACT" // exactly one Striven vendor has the same normalized name
  | "CANDIDATES" // similar vendors found; a manager must pick one
  | "AMBIGUOUS" // several vendors share the same normalized name
  | "NOT_FOUND";

export interface VendorRef {
  id: number;
  name: string;
}

export interface VendorMatch {
  status: VendorMatchStatus;
  searchedName: string | null;
  vendor?: VendorRef;
  candidates: VendorRef[];
  source: "alias" | "striven-search" | "manager" | "none";
}

export interface ReceiptImage {
  storedPath: string;
  sha256: string;
  mediaType: "image/jpeg" | "image/png" | "image/webp" | "image/gif";
  bytes: number;
}

/** Values a manager has corrected by hand. They win over the extraction. */
export interface ManagerCorrections {
  receiptDate?: string;
  total?: number;
  subtotal?: number;
  taxTotal?: number;
  referenceNumber?: string;
}

export interface HistoryEntry {
  at: string;
  by: string;
  from: ReceiptState | null;
  to: ReceiptState;
  note?: string;
}

export interface PostingRecord {
  idempotencyKey: string;
  attemptedAt: string;
  outcome: string;
  billId?: number;
  detail?: string;
}

export interface ReceiptRecord {
  id: string;
  state: ReceiptState;
  submittedBy: string;
  submittedAt: string;
  note?: string;
  image: ReceiptImage;
  extraction?: ReceiptExtraction;
  extractionModel?: string;
  corrections: ManagerCorrections;
  vendorMatch?: VendorMatch;
  issues: ReceiptIssue[];
  approval?: { by: string; at: string };
  posting?: PostingRecord;
  history: HistoryEntry[];
}

/** The figures a bill is built from, after manager corrections are applied. */
export interface EffectiveReceipt {
  vendorName: string | null;
  receiptDate: string | null;
  referenceNumber: string | null;
  currency: string | null;
  subtotal: number | null;
  taxTotal: number | null;
  total: number | null;
}
