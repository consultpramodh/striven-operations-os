import type { LeadExtraction } from "./schema.js";

export type LeadSource = "phone" | "voicemail" | "web-form" | "email";
export type LeadState = "NEW" | "NEEDS_REVIEW" | "ACTIONED" | "CLOSED" | "AMBIGUOUS";

export interface CustomerRef {
  id: number;
  name: string;
  phone?: string;
}

export interface CustomerMatch {
  status: "MATCHED" | "CONFIRMED" | "CANDIDATES" | "NOT_FOUND";
  customer?: CustomerRef;
  candidates: CustomerRef[];
  how: "phone" | "name" | "person" | "none";
}

export interface LeadAction {
  kind: "service-task" | "opportunity" | "customer";
  outcome: string;
  strivenId?: number;
  at: string;
  by: string;
}

export interface LeadRecord {
  id: string;
  source: LeadSource;
  receivedAt: string;
  text: string;
  extraction: LeadExtraction | null;
  match: CustomerMatch;
  state: LeadState;
  actions: LeadAction[];
  history: Array<{ at: string; by: string; note: string }>;
}

export const SAFETY_GUIDANCE =
  "Safety: if they smell gas or a CO alarm is sounding, tell them to leave the house now and call the gas utility's emergency line or 911 from outside. Do not book this as a normal visit.";
