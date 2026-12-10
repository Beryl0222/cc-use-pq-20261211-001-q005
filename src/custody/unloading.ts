import { archived, writeOnce } from "../dispatch/archive.js";
import { canonical, fields, id, list, natural, order, positive, sha } from "../catalog/schema.js";
import { hash } from "../wire/frame.js";
import { readJson } from "../wire/intake-files.js";

export interface UnloadingReceipt {
  receipt: string;
  book: string;
  crate: string;
  bay: string;
  receiver: string;
  proof: string;
  minute: number;
  mass: number;
  result: "unloaded" | "declined";
}

export interface UnloadingFinding {
  book: string;
  crate: string;
  receivingBay: string;
  state: "unloaded" | "deferred" | "missing" | "conflict";
  receipt?: string;
  reportedMass?: number;
}

function receipt(raw: unknown): UnloadingReceipt {
  const data = fields(raw, ["receipt", "book", "crate", "bay", "receiver", "proof", "minute", "mass", "result"], "unloading receipt");
  if (data.result !== "unloaded" && data.result !== "declined") {
    throw new Error("invalid unloading disposition");
  }
  return { receipt: id(data.receipt, "unloading receipt"), book: id(data.book, "book"), crate: id(data.crate, "crate"),
    bay: id(data.bay, "bay"), receiver: id(data.receiver, "receiver"), proof: sha(data.proof, "book proof"),
    minute: natural(data.minute, "unloading minute"), mass: positive(data.mass, "observed crate mass"), result: data.result };
}

function reduceReceipts(raw: unknown, asOf: number) {
  const data = fields(raw, ["format", "handoff", "receipts"], "unloading arrivals");
  if (data.format !== "loan-unloading/1") {
    throw new Error("unloading collection format is unknown");
  }
  const grouped = new Map<string, UnloadingReceipt[]>();
  for (const row of list(data.receipts, 10_000, receipt).filter(row => row.minute <= asOf)) {
    const list = grouped.get(row.receiver + "/" + row.receipt) ?? [];
    list.push(row);
    grouped.set(row.receiver + "/" + row.receipt, list);
  }
  const candidates: UnloadingReceipt[] = [];
  const conflicts = new Set<string>();
  for (const values of grouped.values()) {
    const first = values[0];
    if (values.some(row => canonical(row) !== canonical(first))) {
      for (const row of values) {
        conflicts.add(row.book + "/" + row.crate);
      }
    } else {
      candidates.push(first);
    }
  }
  return { handoff: sha(data.handoff, "handoff report"), candidates, conflicts };
}

export async function unloading(reportFile: string, receiptsFile: string, cutoff: number) {
  natural(cutoff, "unloading cutoff");
  const [archive, input] = await Promise.all([archived(reportFile), readJson(receiptsFile)]);
  if (cutoff < archive.report.cutoff) {
    throw new Error("unloading cutoff precedes the original handoff decision");
  }
  const { handoff, candidates, conflicts } = reduceReceipts(input, cutoff);
  if (handoff !== archive.checksum) {
    throw new Error("unloading collection references another handoff");
  }
  const decision = new Map(archive.report.schedule.filter(item => item.chosen).map(item => [item.book, item.chosen!]));
  const arrived = new Map<string, UnloadingReceipt[]>();
  const ignored: Array<{ receipt: string; reason: string }> = [];
  for (const row of candidates) {
    const chosen = decision.get(row.book);
    const plan = archive.report.checked.find(item => item.book === row.book);
    let reason = "";
    if (!chosen || !plan) {
      reason = "no_scheduled_handoff";
    } else if (row.bay !== chosen.bay || row.receiver !== plan.receiver) {
      reason = "wrong_destination";
    } else if (row.minute < chosen.from || row.minute >= chosen.to) {
      reason = "outside_receiving_slot";
    } else if (row.proof !== plan.proof) {
      reason = "wrong_book_proof";
    } else {
      const crate = plan.crates.find(item => item.crate === row.crate);
      if (!crate) {
        reason = "unregistered_crate";
      } else if (row.mass !== crate.total) {
        reason = "mass_mismatch";
      }
    }
    if (reason) {
      ignored.push({ receipt: row.receipt, reason });
    } else {
      const key = row.book + "/" + row.crate;
      const current = arrived.get(key) ?? [];
      current.push(row);
      arrived.set(key, current);
    }
  }
  const confirmed: UnloadingFinding[] = [];
  for (const plan of archive.report.checked) {
    const placement = decision.get(plan.book);
    if (!placement) {
      continue;
    }
    for (const crate of plan.crates) {
      const key = plan.book + "/" + crate.crate;
      const entries = (arrived.get(key) ?? []).sort((a, b) => a.minute - b.minute || order(a.receipt, b.receipt));
      const initial = { book: plan.book, crate: crate.crate, receivingBay: placement.bay };
      if (conflicts.has(key) || entries.some(row => row.result !== entries[0].result)) {
        confirmed.push({ ...initial, state: "conflict" });
      } else if (entries.length === 0) {
        confirmed.push({ ...initial, state: "missing" });
      } else {
        const [first] = entries;
        confirmed.push({ ...initial, state: first.result === "unloaded" ? "unloaded" : "deferred", receipt: first.receipt,
          reportedMass: first.mass });
      }
    }
  }
  return { format: "loan-unloading-audit/1", cutoff, handoff, receipts: hash(canonical(input)), confirmed,
    ignored: ignored.sort((a, b) => order(a.receipt, b.receipt) || order(a.reason, b.reason)) };
}

export async function issueUnloading(report: string, receipts: string, cutoff: number, destination: string) {
  const audit = await unloading(report, receipts, cutoff);
  const envelope = { checksum: hash(canonical(audit)), audit };
  await writeOnce(destination, envelope);
  return envelope;
}

export async function verifyUnloading(report: string, receipts: string, destination: string) {
  const saved = fields(await readJson(destination), ["checksum", "audit"], "unloading archive");
  const fingerprint = sha(saved.checksum, "unloading checksum");
  if (hash(canonical(saved.audit)) !== fingerprint) {
    throw new Error("unloading audit checksum does not match");
  }
  const audit = fields(saved.audit, ["format", "cutoff", "handoff", "receipts", "confirmed", "ignored"], "unloading audit");
  if (audit.format !== "loan-unloading-audit/1") {
    throw new Error("unknown unloading audit");
  }
  const reproduced = await unloading(report, receipts, natural(audit.cutoff, "archived minute"));
  if (hash(canonical(reproduced)) !== fingerprint) {
    throw new Error("unloading audit cannot be replayed with the supplied receipts");
  }
  return { verified: true, checksum: fingerprint };
}
