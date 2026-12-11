import type { Catalog, Facility, Scale } from "../catalog/loans.js";
import { byTime, contains, fields, id, intersects, interval, list, order, unique, type Interval } from "../catalog/schema.js";
import type { Handoff } from "../custody/inspection.js";

interface Placement extends Interval {
  bay: string;
}
export interface Request {
  id: string;
  book: string;
  options: Placement[];
  handling: "ordinary" | "reserved";
}
export interface WeighingStep {
  book: string;
  crate: string;
  scale: string;
  receipt?: string;
}
export interface Attempt {
  placement: Placement;
  status: "scheduled" | "unknown_bay" | "wrong_destination" | "outside_availability" |
    "mass" | "duration" | "too_early" | "occupied" | "scale_absent" | "scale_mismatch" |
    "scale_mass" | "scale_occupied";
}
export interface Decision {
  request: string;
  book: string;
  state: "scheduled" | "not_ready" | "unknown_loan" | "no_candidate";
  attempts: Attempt[];
  chosen?: Placement;
  scale?: string;
}
export interface StepFinding {
  book: string;
  crate: string;
  scale: string;
  state: "recorded" | "incomplete" | "incompatible" | "unscheduled";
  receipt?: string;
}
export interface PendingWeighing {
  book: string;
  crate: string;
  scale: string;
  reason: "unsigned_step" | "incompatible_step";
}
export interface WeighingReview {
  steps: StepFinding[];
  pending: PendingWeighing[];
}

function option(raw: unknown): Placement {
  const entry = fields(raw, ["bay", "from", "to"], "receiving option");
  return { bay: id(entry.bay, "bay"), ...interval(entry.from, entry.to, "receiving slot") };
}

function request(raw: unknown): Request {
  const row = fields(raw, ["id", "book", "options", "handling"], "receiving request");
  if (row.handling !== "ordinary" && row.handling !== "reserved") {
    throw new Error("unknown receiving class");
  }
  const options = list(row.options, 400, option).sort((a, b) => byTime(a, b) || order(a.bay, b.bay));
  if (options.length === 0) {
    throw new Error("receiving request has no options");
  }
  unique(options, item => [item.bay, item.from, item.to].join("/"), "slot");
  return { id: id(row.id, "request"), book: id(row.book, "book"), options, handling: row.handling };
}

function requests(raw: unknown): Request[] {
  const input = fields(raw, ["requests", "unavailable", "weighings"], "receiving plan");
  const parsed = list(input.requests, 1500, request);
  unique(parsed, item => item.id, "receiving request");
  unique(parsed, item => item.book, "loan request");
  return parsed.sort((a, b) => Number(b.handling === "reserved") - Number(a.handling === "reserved") || order(a.id, b.id));
}

/**
 * The plan designates which crates are to be weighed, on which shared scale,
 * and which receipt is to carry that proof. A designation without a receipt
 * is not yet complete: the crate stays on the supplementary-evidence list.
 * The scale is committed for the whole handling slot, because that is when
 * the crate is on it.
 */
export function designatedWeighings(raw: unknown, catalog: Catalog): WeighingStep[] {
  const data = fields(raw, ["requests", "unavailable", "weighings"], "receiving plan");
  const steps = list(data.weighings ?? [], 3000, entry => {
    const row = fields(entry, ["book", "crate", "scale", "receipt"], "designated weighing");
    const step: WeighingStep = { book: id(row.book, "weighing book"), crate: id(row.crate, "weighing crate"),
      scale: id(row.scale, "weighing scale") };
    return row.receipt === undefined ? step : { ...step, receipt: id(row.receipt, "weighing receipt") };
  });
  unique(steps, item => item.book + "/" + item.crate, "designated weighing");
  for (const step of steps) {
    const contract = catalog.loans.get(step.book);
    if (!contract) {
      throw new Error("designated weighing for unknown book " + step.book);
    }
    if (!contract.pieces.some(piece => piece.crate === step.crate)) {
      throw new Error("designated weighing for a crate outside the book");
    }
    if (!catalog.scales.has(step.scale)) {
      throw new Error("designated weighing on an unregistered scale");
    }
  }
  return steps.sort((a, b) => order(a.book, b.book) || order(a.crate, b.crate));
}

function blockedRanges(raw: unknown, catalog: Catalog) {
  const data = fields(raw, ["requests", "unavailable", "weighings"], "receiving plan");
  const calendar = new Map<string, Interval[]>();
  for (const item of list(data.unavailable, 2500, option)) {
    if (!catalog.facilities.has(item.bay)) {
      throw new Error("closure for unknown bay " + item.bay);
    }
    const current = calendar.get(item.bay) ?? [];
    current.push(item);
    calendar.set(item.bay, current);
  }
  return calendar;
}

function disposition(
  placement: Placement, bay: Facility | undefined, mass: number,
  after: number, duration: number, receiver: string, blocked: Interval[],
): Attempt["status"] {
  if (!bay) {
    return "unknown_bay";
  }
  if (bay.owner !== receiver) {
    return "wrong_destination";
  }
  if (!bay.windows.some(window => contains(window, placement))) {
    return "outside_availability";
  }
  if (mass > bay.maximumMass) {
    return "mass";
  }
  if (placement.to - placement.from < duration) {
    return "duration";
  }
  if (placement.from < after) {
    return "too_early";
  }
  if (blocked.some(range => intersects(range, placement))) {
    return "occupied";
  }
  return "scheduled";
}

interface Owed {
  step: WeighingStep;
  total: number;
}

/**
 * Approving a room is not enough. Every crate that needs an electronic
 * weighing proof must use the one scale serving the chosen bay, fit its
 * capacity, and find that scale free for the handling slot. Only then may
 * the slot be promised.
 */
function scaleStatus(
  owed: readonly Owed[], placement: Placement, bay: Facility, scales: ReadonlyMap<string, Scale>,
  taken: ReadonlyMap<string, readonly Interval[]>,
): Attempt["status"] | undefined {
  if (owed.length === 0) {
    return undefined;
  }
  if (!bay.scale) {
    return "scale_absent";
  }
  for (const item of owed) {
    if (item.step.scale !== bay.scale) {
      return "scale_mismatch";
    }
    const scale = scales.get(item.step.scale);
    if (!scale || item.total > scale.maximumMass) {
      return "scale_mass";
    }
  }
  // Crates of one book arrive together and share a single handling operation,
  // so they are weighed one after another rather than double-booked.
  const slots = new Set(owed.map(item => item.step.scale));
  for (const scale of slots) {
    if ((taken.get(scale) ?? []).some(range => intersects(range, placement))) {
      return "scale_occupied";
    }
  }
  return undefined;
}

export function receivingPlan(raw: unknown, catalog: Catalog, findings: Handoff[], cutoff: number) {
  const pending = requests(raw);
  const designated = designatedWeighings(raw, catalog);
  const calendar = blockedRanges(raw, catalog);
  const scales = new Map<string, Interval[]>();
  const ready = new Map(findings.map(item => [item.book, item]));
  const decisions: Decision[] = [];
  for (const item of pending) {
    const record = ready.get(item.book);
    const contract = catalog.loans.get(item.book);
    const base = { request: item.id, book: item.book, attempts: [] as Attempt[] };
    if (!record || !contract || record.state !== "ready") {
      decisions.push({ ...base, state: record ? "not_ready" : "unknown_loan" });
      continue;
    }
    const totals = new Map(record.crates.map(crate => [crate.crate, crate.total]));
    const owed: Owed[] = designated.filter(step => step.book === item.book)
      .map(step => ({ step, total: totals.get(step.crate) ?? 0 }));
    const mass = record.items.reduce((sum, piece) => sum + (piece.observedMass ?? 0), 0);
    let chosen: Placement | undefined;
    for (const placement of item.options) {
      const bay = catalog.facilities.get(placement.bay);
      const blocked = calendar.get(placement.bay) ?? [];
      let status = disposition(placement, bay, mass, Math.max(cutoff, record.received!), contract.deposit, contract.receiver, blocked);
      if (status === "scheduled" && bay) {
        status = scaleStatus(owed, placement, bay, catalog.scales, scales) ?? status;
      }
      base.attempts.push({ placement, status });
      if (status === "scheduled") {
        calendar.set(placement.bay, [...blocked, placement]);
        for (const scale of new Set(owed.map(entry => entry.step.scale))) {
          scales.set(scale, [...(scales.get(scale) ?? []), placement]);
        }
        chosen = placement;
        break;
      }
    }
    if (!chosen) {
      decisions.push({ ...base, state: "no_candidate" });
      continue;
    }
    const scale = catalog.facilities.get(chosen.bay)!.scale;
    decisions.push(scale === undefined ? { ...base, state: "scheduled", chosen }
      : { ...base, state: "scheduled", chosen, scale });
  }
  return decisions;
}

/**
 * A designated step is usable only when the signed slot uses its scale. It is
 * complete only when its receipt reference is present. Everything else is
 * left for supplementary evidence instead of being treated as weighed.
 */
export function weighingReview(
  raw: unknown, catalog: Catalog, findings: Handoff[], decisions: readonly Decision[],
): WeighingReview {
  const designated = designatedWeighings(raw, catalog);
  const scheduled = new Map(decisions.filter(item => item.state === "scheduled").map(item => [item.book, item]));
  const checked = new Map(findings.map(item => [item.book, item]));
  const steps: StepFinding[] = designated.map(step => {
    const base = { book: step.book, crate: step.crate, scale: step.scale };
    const decision = scheduled.get(step.book);
    if (!decision?.chosen) {
      return { ...base, state: "unscheduled", ...(step.receipt ? { receipt: step.receipt } : {}) };
    }
    const bay = catalog.facilities.get(decision.chosen.bay)!;
    const total = checked.get(step.book)?.crates.find(crate => crate.crate === step.crate)?.total ?? 0;
    const scale = catalog.scales.get(step.scale);
    const compatible = bay.scale === step.scale && scale !== undefined && total <= scale.maximumMass;
    const state = compatible ? (step.receipt === undefined ? "incomplete" : "recorded") : "incompatible";
    return { ...base, state, ...(step.receipt ? { receipt: step.receipt } : {}) };
  });
  const pending: PendingWeighing[] = [];
  for (const decision of decisions) {
    if (decision.state !== "scheduled" || !decision.chosen) {
      continue;
    }
    const bay = catalog.facilities.get(decision.chosen.bay)!;
    for (const crate of checked.get(decision.book)?.crates ?? []) {
      const step = designated.find(item => item.book === decision.book && item.crate === crate.crate);
      if (!step) {
        continue;
      }
      const scale = catalog.scales.get(step.scale);
      if (bay.scale !== step.scale || !scale || crate.total > scale.maximumMass) {
        pending.push({ book: decision.book, crate: crate.crate, scale: step.scale, reason: "incompatible_step" });
      } else if (step.receipt === undefined) {
        pending.push({ book: decision.book, crate: crate.crate, scale: step.scale, reason: "unsigned_step" });
      }
    }
  }
  return { steps, pending: pending.sort((a, b) => order(a.book, b.book) || order(a.crate, b.crate)) };
}
