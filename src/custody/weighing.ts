import { archived, writeOnce } from "../dispatch/archive.js";
import { canonical, fields, id, list, natural, order, positive, sha } from "../catalog/schema.js";
import { hash } from "../wire/frame.js";
import { readJson } from "../wire/intake-files.js";

export interface WeighingReceiptRow {
  receipt: string;
  book: string;
  crate: string;
  scale: string;
  proof: string;
  minute: number;
  mass: number;
  result: "weighed" | "declined";
}

export interface WeighingRecord {
  book: string;
  crate: string;
  scale: string;
  from: number;
  to: number;
  state: "recorded" | "deferred" | "missing" | "conflict";
  receipt?: string;
  reportedMass?: number;
}

export interface Collision {
  scale: string;
  books: string[];
  from: number;
  to: number;
}

function row(raw: unknown): WeighingReceiptRow {
  const data = fields(raw, ["receipt", "book", "crate", "scale", "proof", "minute", "mass", "result"], "weighing receipt");
  if (data.result !== "weighed" && data.result !== "declined") {
    throw new Error("invalid weighing disposition");
  }
  return { receipt: id(data.receipt, "weighing receipt"), book: id(data.book, "weighing book"),
    crate: id(data.crate, "weighing crate"), scale: id(data.scale, "weighing scale"),
    proof: sha(data.proof, "book proof"), minute: natural(data.minute, "weighing minute"),
    mass: positive(data.mass, "observed crate mass"), result: data.result };
}

function reduceReceipts(raw: unknown, asOf: number) {
  const data = fields(raw, ["format", "handoff", "receipts"], "field weighings");
  if (data.format !== "loan-weighing/1") {
    throw new Error("field weighing collection format is unknown");
  }
  const grouped = new Map<string, WeighingReceiptRow[]>();
  for (const item of list(data.receipts, 20_000, row).filter(item => item.minute <= asOf)) {
    const name = item.scale + "/" + item.receipt;
    const entries = grouped.get(name) ?? [];
    entries.push(item);
    grouped.set(name, entries);
  }
  const candidates: WeighingReceiptRow[] = [];
  const conflicts = new Set<string>();
  for (const entries of grouped.values()) {
    const first = entries[0];
    if (entries.some(item => canonical(item) !== canonical(first))) {
      for (const item of entries) {
        conflicts.add(item.book + "/" + item.crate);
      }
    } else {
      candidates.push(first);
    }
  }
  return { handoff: sha(data.handoff, "handoff report"), candidates, conflicts };
}

interface Committed {
  book: string;
  crate: string;
  scale: string;
  from: number;
  to: number;
  proof: string;
  total: number;
}

/**
 * The signed report already froze which crates were promised the shared
 * scale, for which handling slot and against which book proof. Field
 * receipts are read only against that commitment.
 */
function commitments(archive: Awaited<ReturnType<typeof archived>>): Committed[] {
  const schedule = new Map(archive.report.schedule.filter(item => item.chosen)
    .map(item => [item.book, item]));
  const findings = new Map(archive.report.checked.map(item => [item.book, item]));
  const steps = new Map(archive.report.weighing.steps.map(item => [item.book + "/" + item.crate, item]));
  const output: Committed[] = [];
  for (const [book, decision] of schedule) {
    const finding = findings.get(book);
    const slot = decision.chosen!;
    for (const crate of finding?.crates ?? []) {
      const step = steps.get(book + "/" + crate.crate);
      if (!step || step.state === "incompatible" || step.state === "unscheduled") {
        continue;
      }
      output.push({ book, crate: crate.crate, scale: step.scale, from: slot.from, to: slot.to,
        proof: finding!.proof ?? "", total: crate.total });
    }
  }
  return output.sort((a, b) => order(a.book, b.book) || order(a.crate, b.crate));
}

function overlaps(a: { from: number; to: number }, b: { from: number; to: number }) {
  return a.from < b.to && b.from < a.to;
}

/**
 * Two commitments double-book the shared scale when their slots overlap and
 * both crates were actually weighed inside that overlap. A fulfilled
 * appointment is not erased: both field receipts remain on the record and
 * the overlap is reported beside them.
 */
function collisions(committed: readonly Committed[], accepted: readonly WeighingReceiptRow[]) {
  const arrived = new Map<string, number[]>();
  for (const item of accepted) {
    const name = item.book + "/" + item.crate;
    arrived.set(name, [...(arrived.get(name) ?? []), item.minute]);
  }
  const output: Collision[] = [];
  for (let i = 0; i < committed.length; i++) {
    for (let j = i + 1; j < committed.length; j++) {
      const left = committed[i];
      const right = committed[j];
      if (left.book === right.book || left.scale !== right.scale || !overlaps(left, right)) {
        continue;
      }
      const from = Math.max(left.from, right.from);
      const to = Math.min(left.to, right.to);
      const present = (item: Committed) => (arrived.get(item.book + "/" + item.crate) ?? [])
        .some(minute => minute >= from && minute < to);
      if (present(left) && present(right)) {
        output.push({ scale: left.scale, books: [left.book, right.book].sort(order), from, to });
      }
    }
  }
  return output;
}

export async function weighing(reportFile: string, receiptsFile: string, cutoff: number) {
  natural(cutoff, "weighing cutoff");
  const [archive, input] = await Promise.all([archived(reportFile), readJson(receiptsFile)]);
  if (cutoff < archive.report.cutoff) {
    throw new Error("weighing cutoff precedes the original handoff decision");
  }
  const { handoff, candidates, conflicts } = reduceReceipts(input, cutoff);
  if (handoff !== archive.checksum) {
    throw new Error("field weighings reference another handoff");
  }
  const committed = commitments(archive);
  const expected = new Map(committed.map(item => [item.book + "/" + item.crate, item]));
  const accepted: WeighingReceiptRow[] = [];
  const ignored: Array<{ receipt: string; reason: string }> = [];
  for (const item of candidates) {
    const target = expected.get(item.book + "/" + item.crate);
    let reason = "";
    if (!target) {
      reason = "no_committed_weighing";
    } else if (item.scale !== target.scale) {
      reason = "wrong_scale";
    } else if (item.proof !== target.proof) {
      reason = "wrong_book_proof";
    } else if (item.minute < target.from || item.minute >= target.to) {
      reason = "outside_handling_slot";
    } else if (item.mass !== target.total) {
      reason = "mass_mismatch";
    }
    if (reason) {
      ignored.push({ receipt: item.receipt, reason });
    } else {
      accepted.push(item);
    }
  }
  const doubleBooked = collisions(committed, accepted);
  const contested = new Set(doubleBooked.flatMap(item => item.books));
  const arrived = new Map<string, WeighingReceiptRow[]>();
  for (const item of accepted) {
    const name = item.book + "/" + item.crate;
    arrived.set(name, [...(arrived.get(name) ?? []), item]);
  }
  const records: WeighingRecord[] = [];
  for (const target of committed) {
    const name = target.book + "/" + target.crate;
    const entries = (arrived.get(name) ?? []).sort((a, b) => a.minute - b.minute || order(a.receipt, b.receipt));
    const base = { book: target.book, crate: target.crate, scale: target.scale, from: target.from, to: target.to };
    if (conflicts.has(name) || contested.has(target.book) ||
        entries.some(item => item.result !== entries[0].result)) {
      records.push({ ...base, state: "conflict" });
    } else if (entries.length === 0) {
      records.push({ ...base, state: "missing" });
    } else {
      const [first] = entries;
      records.push({ ...base, state: first.result === "weighed" ? "recorded" : "deferred",
        receipt: first.receipt, reportedMass: first.mass });
    }
  }
  return { format: "loan-weighing-audit/1", cutoff, handoff, receipts: hash(canonical(input)),
    records,
    doubleBooked: doubleBooked.sort((a, b) => order(a.scale, b.scale) || a.from - b.from ||
      order(a.books.join("/"), b.books.join("/"))),
    ignored: ignored.sort((a, b) => order(a.receipt, b.receipt) || order(a.reason, b.reason)) };
}

export async function issueWeighing(report: string, receipts: string, cutoff: number, destination: string) {
  const audit = await weighing(report, receipts, cutoff);
  const envelope = { checksum: hash(canonical(audit)), audit };
  await writeOnce(destination, envelope);
  return envelope;
}

export async function verifyWeighing(report: string, receipts: string, destination: string) {
  const saved = fields(await readJson(destination), ["checksum", "audit"], "weighing archive");
  const fingerprint = sha(saved.checksum, "weighing checksum");
  if (hash(canonical(saved.audit)) !== fingerprint) {
    throw new Error("weighing audit checksum does not match");
  }
  const audit = fields(saved.audit, ["format", "cutoff", "handoff", "receipts", "records",
    "doubleBooked", "ignored"], "weighing audit");
  if (audit.format !== "loan-weighing-audit/1") {
    throw new Error("unknown weighing audit");
  }
  const reproduced = await weighing(report, receipts, natural(audit.cutoff, "archived minute"));
  if (hash(canonical(reproduced)) !== fingerprint) {
    throw new Error("weighing audit cannot be replayed with the supplied receipts");
  }
  return { verified: true, checksum: fingerprint };
}
