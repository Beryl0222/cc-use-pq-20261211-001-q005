import type { Catalog, Facility } from "../catalog/loans.js";
import { byTime, contains, fields, id, intersects, interval, list, order, unique, type Interval } from "../catalog/schema.js";
import type { Handoff } from "../custody/inspection.js";
import type { PendingEvidence } from "./weighing.js";
import { pendingEvidence, weighingGaps } from "./weighing.js";

interface Placement extends Interval {
  bay: string;
}
export interface Request {
  id: string;
  book: string;
  options: Placement[];
  handling: "ordinary" | "reserved";
}
export interface Attempt {
  placement: Placement;
  status: "scheduled" | "unknown_bay" | "wrong_destination" | "outside_availability" |
    "mass" | "duration" | "too_early" | "occupied" | "scale_busy";
}
export interface Decision {
  request: string;
  book: string;
  state: "scheduled" | "not_ready" | "evidence_pending" | "unknown_loan" | "no_candidate";
  attempts: Attempt[];
  chosen?: Placement;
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
  const input = fields(raw, ["requests", "unavailable", "weighing"], "receiving plan");
  const parsed = list(input.requests, 1500, request);
  unique(parsed, item => item.id, "receiving request");
  unique(parsed, item => item.book, "loan request");
  return parsed.sort((a, b) => Number(b.handling === "reserved") - Number(a.handling === "reserved") || order(a.id, b.id));
}

function blockedRanges(raw: unknown, catalog: Catalog) {
  const data = fields(raw, ["requests", "unavailable", "weighing"], "receiving plan");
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
  scale: Interval[] | undefined,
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
  if (scale && scale.some(range => intersects(range, placement))) {
    return "scale_busy";
  }
  return "scheduled";
}

export function receivingPlan(
  raw: unknown, catalog: Catalog, findings: Handoff[], cutoff: number,
  pending: readonly PendingEvidence[] = pendingEvidence(findings, weighingGaps(raw, catalog, findings)),
) {
  const held = new Set(pending.map(item => item.book));
  const pendingRequests = requests(raw);
  const calendar = blockedRanges(raw, catalog);
  const bench: Interval[] = [];
  const ready = new Map(findings.map(item => [item.book, item]));
  const decisions: Decision[] = [];
  for (const item of pendingRequests) {
    const record = ready.get(item.book);
    const contract = catalog.loans.get(item.book);
    const base = { request: item.id, book: item.book, attempts: [] as Attempt[] };
    if (!record || !contract || record.state !== "ready") {
      decisions.push({ ...base, state: record ? "not_ready" : "unknown_loan" });
      continue;
    }
    if (held.has(item.book)) {
      decisions.push({ ...base, state: "evidence_pending" });
      continue;
    }
    const mass = record.items.reduce((sum, piece) => sum + (piece.observedMass ?? 0), 0);
    let chosen: Placement | undefined;
    for (const placement of item.options) {
      const bay = catalog.facilities.get(placement.bay);
      const blocked = calendar.get(placement.bay) ?? [];
      const status = disposition(placement, bay, mass, Math.max(cutoff, record.received!), contract.deposit,
        contract.receiver, blocked, catalog.scale ? bench : undefined);
      base.attempts.push({ placement, status });
      if (status === "scheduled") {
        calendar.set(placement.bay, [...blocked, placement]);
        bench.push(placement);
        chosen = placement;
        break;
      }
    }
    decisions.push(chosen ? { ...base, state: "scheduled", chosen } : { ...base, state: "no_candidate" });
  }
  return decisions;
}
