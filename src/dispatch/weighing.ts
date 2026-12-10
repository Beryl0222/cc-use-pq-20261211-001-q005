import type { Catalog } from "../catalog/loans.js";
import { fields, id, list, natural, positive, sha, unique } from "../catalog/schema.js";
import type { Handoff } from "../custody/inspection.js";

/**
 * A single certified bench is shared by every receiving bay. Its designated
 * steps are what the lender and receiver agreed to observe; a certificate is
 * only usable when it carries those steps for the exact sealed book.
 */
export interface WeighingStep {
  step: string;
  minute: number;
}

export interface WeighingRecord {
  book: string;
  crate: string;
  scale: string;
  proof: string;
  mass: number;
  steps: WeighingStep[];
}

export type WeighingReason =
  "weighing_missing" | "weighing_incomplete" | "weighing_unexpected" | "weighing_sequence" |
  "weighing_foreign_scale" | "weighing_stale" | "weighing_mass" | "weighing_overweight";

export interface PendingEvidence {
  book: string;
  object?: string;
  crate: string;
  reason: string;
  missing?: string[];
}

function step(raw: unknown): WeighingStep {
  const row = fields(raw, ["step", "minute"], "weighing step");
  return { step: id(row.step, "weighing step"), minute: natural(row.minute, "weighing minute") };
}

function record(raw: unknown): WeighingRecord {
  const row = fields(raw, ["book", "crate", "scale", "proof", "mass", "steps"], "weighing record");
  const steps = list(row.steps, 12, step);
  if (steps.length === 0) {
    throw new Error("weighing record has no steps");
  }
  unique(steps, item => item.step, "weighing step");
  return { book: id(row.book, "weighing book"), crate: id(row.crate, "weighing crate"),
    scale: id(row.scale, "weighing scale"), proof: sha(row.proof, "weighing book proof"),
    mass: positive(row.mass, "weighed mass"), steps };
}

function records(raw: unknown): WeighingRecord[] {
  const input = fields(raw, ["requests", "unavailable", "weighing"], "receiving plan");
  const rows = input.weighing === undefined ? [] : list(input.weighing, 3000, record);
  unique(rows, item => item.book + "/" + item.crate, "weighing record");
  return rows;
}

function gap(reason: WeighingReason, missing: readonly string[] = []): { reason: WeighingReason; missing?: string[] } {
  return missing.length > 0 ? { reason, missing: [...missing] } : { reason };
}

function audit(record: WeighingRecord | undefined, handoff: Handoff, crate: { crate: string; total: number },
  catalog: Catalog): { reason?: WeighingReason; missing?: string[] } {
  const bench = catalog.scale!;
  if (!record) {
    return { reason: "weighing_missing" };
  }
  const observed = record.steps.map(item => item.step);
  const designated = bench.steps;
  if (record.scale !== bench.scale) {
    return { reason: "weighing_foreign_scale" };
  }
  if (record.proof !== handoff.proof) {
    return { reason: "weighing_stale" };
  }
  if (record.mass !== crate.total) {
    return { reason: "weighing_mass" };
  }
  if (crate.total > bench.maximumMass) {
    return { reason: "weighing_overweight" };
  }
  const missing = designated.filter(name => !observed.includes(name));
  if (missing.length > 0) {
    return gap("weighing_incomplete", missing);
  }
  const extra = observed.filter(name => !designated.includes(name));
  if (extra.length > 0) {
    return gap("weighing_unexpected", extra);
  }
  if (designated.some((name, index) => observed[index] !== name)) {
    return gap("weighing_sequence");
  }
  return {};
}

/**
 * Every crate needs a complete certificate before its book may take a slot.
 * A plan that carries certificates without a certified bench is a
 * misconfiguration rather than silently ignored evidence.
 */
export function weighingGaps(raw: unknown, catalog: Catalog, findings: readonly Handoff[]): PendingEvidence[] {
  const rows = records(raw);
  if (!catalog.scale) {
    if (rows.length > 0) {
      throw new Error("weighing records require a certified scale");
    }
    return [];
  }
  const index = new Map(rows.map(item => [item.book + "/" + item.crate, item]));
  const gaps: PendingEvidence[] = [];
  for (const handoff of findings) {
    // Only books that already pass arrival and content checks can be held
    // back purely by weighing; the rest are reported by their own state.
    if (handoff.state !== "ready" && handoff.state !== "receipts_held") {
      continue;
    }
    for (const crate of handoff.crates) {
      const found = audit(index.get(handoff.book + "/" + crate.crate), handoff, crate, catalog);
      if (found.reason !== undefined) {
        gaps.push({ book: handoff.book, crate: crate.crate, reason: found.reason,
          ...(found.missing ? { missing: found.missing } : {}) });
      }
    }
  }
  return gaps;
}

function sortKey(row: PendingEvidence) {
  return [row.book, row.crate, row.object ?? "", row.reason].join("/");
}

/** Combine weighing, receipt and object gaps into one list of items awaiting proof. */
export function pendingEvidence(findings: readonly Handoff[], weighing: readonly PendingEvidence[]): PendingEvidence[] {
  const pending: PendingEvidence[] = [...weighing];
  for (const handoff of findings) {
    // A book that never arrived, arrived late or has contradictory copies is
    // not waiting on a piece of proof; those states are reported in checked.
    if (handoff.state !== "ready" && handoff.state !== "receipts_held" && handoff.state !== "objects_held") {
      continue;
    }
    for (const crate of handoff.crates) {
      if (crate.inspection.state !== "confirmed") {
        pending.push({ book: handoff.book, crate: crate.crate, reason: "receipt_" + crate.inspection.state });
      }
    }
    for (const item of handoff.items) {
      if (item.state !== "accepted") {
        pending.push({ book: handoff.book, object: item.object, crate: item.crate, reason: "object_" + item.state });
      }
    }
    for (const piece of handoff.unlisted) {
      pending.push({ book: handoff.book, object: piece.object, crate: piece.crate, reason: "object_unlisted" });
    }
  }
  return pending.sort((a, b) => sortKey(a) < sortKey(b) ? -1 : sortKey(a) > sortKey(b) ? 1 : 0);
}
