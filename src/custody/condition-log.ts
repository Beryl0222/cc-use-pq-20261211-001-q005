import { archived, writeOnce } from "../dispatch/archive.js";
import { canonical, fields, id, list, natural, order, sha } from "../catalog/schema.js";
import { hash } from "../wire/frame.js";
import { readJson } from "../wire/intake-files.js";

type Condition = "clear" | "review";
interface Check {
  id: string;
  book: string;
  object: string;
  curator: string;
  stage: "before_loading" | "at_receiving";
  condition: Condition;
  observed: number;
  received: number;
  reason: string;
}

interface Comparison {
  object: string;
  state: "ready" | "missing_initial" | "missing_final" | "changed" | "contested" | "hold";
  initial?: string;
  final?: string;
}
interface Log {
  examiners: Map<string, string>;
  checks: Check[];
  report: string;
}

function check(raw: unknown): Check {
  const row = fields(raw, ["id", "book", "object", "curator", "stage", "condition", "observed", "received", "reason"], "condition observation");
  if (row.stage !== "before_loading" && row.stage !== "at_receiving") {
    throw new Error("unknown condition observation stage");
  }
  if (row.condition !== "clear" && row.condition !== "review") {
    throw new Error("unknown condition observation disposition");
  }
  if (typeof row.reason !== "string" || Buffer.byteLength(row.reason) > 1500 || !row.reason.trim()) {
    throw new Error("condition observation requires a description");
  }
  const observed = natural(row.observed, "observation time");
  const received = natural(row.received, "observation receipt");
  if (received < observed) {
    throw new Error("condition observation has future observation time");
  }
  return { id: id(row.id, "condition receipt"), book: id(row.book, "book"), object: id(row.object, "object"),
    curator: id(row.curator, "curator"), stage: row.stage, condition: row.condition,
    observed, received, reason: row.reason.normalize("NFC") };
}

function log(raw: unknown): Log {
  const item = fields(raw, ["format", "handoff", "observations", "teams"], "condition diary");
  if (item.format !== "loan-condition-diary/1") {
    throw new Error("unknown condition diary version");
  }
  const entries = list(item.teams, 500, raw => {
    const row = fields(raw, ["curator", "museum"], "examiner");
    return [id(row.curator, "curator"), id(row.museum, "museum")] as const;
  });
  const examiners = new Map(entries);
  if (examiners.size !== entries.length) {
    throw new Error("curator declared twice");
  }
  return { examiners, checks: list(item.observations, 20_000, check),
    report: sha(item.handoff, "handoff report") };
}

type Handoff = Awaited<ReturnType<typeof archived>>["report"]["checked"][number];

function key(row: Pick<Check, "book" | "object">) {
  return row.book + "/" + row.object;
}

function index(log: Log, cutoff: number, records: Map<string, Handoff>) {
  const seen = new Map<string, Check[]>();
  for (const row of log.checks) {
    if (row.received <= cutoff) {
      const token = row.curator + "/" + row.id;
      const items = seen.get(token) ?? [];
      items.push(row);
      seen.set(token, items);
    }
  }
  const usable = new Map<string, Check[]>();
  const conflicts = new Set<string>();
  const rejected = [];
  for (const [token, entries] of seen) {
    const first = entries[0];
    const record = records.get(first.book);
    if (!record?.items.some(row => row.object === first.object)) {
      rejected.push({ receipt: token, reason: "unknown_object" });
      continue;
    }
    if (entries.some(value => canonical(value) !== canonical(first))) {
      for (const row of entries) {
        conflicts.add(key(row));
      }
      rejected.push({ receipt: token, reason: "altered_receipt" });
      continue;
    }
    const museum = log.examiners.get(first.curator);
    const expected = first.stage === "before_loading" ? record.lender : record.receiver;
    if (museum !== expected) {
      rejected.push({ receipt: token, reason: "foreign_curator" });
      continue;
    }
    if (record.received === undefined ||
        (first.stage === "before_loading" ? first.observed >= record.received : first.observed < record.received)) {
      rejected.push({ receipt: token, reason: "wrong_observation_stage" });
      continue;
    }
    const name = key(first);
    const list = usable.get(name) ?? [];
    list.push(first);
    usable.set(name, list);
  }
  return { usable, conflicts, rejected };
}

function mostRecent(items: Check[], stage: Check["stage"]) {
  const stageChecks = items.filter(row => row.stage === stage)
    .sort((a, b) => b.observed - a.observed || order(a.id, b.id));
  const newest = stageChecks[0];
  const conflict = newest !== undefined && stageChecks.some(row =>
    row.observed === newest.observed && row.condition !== newest.condition);
  return { newest, conflict };
}

function compare(object: string, items: Check[], disputed: boolean): Comparison {
  const initial = mostRecent(items, "before_loading");
  const final = mostRecent(items, "at_receiving");
  if (disputed || initial.conflict || final.conflict) {
    return { object, state: "contested" };
  }
  if (!initial.newest) {
    return { object, state: "missing_initial" };
  }
  if (!final.newest) {
    return { object, state: "missing_final", initial: initial.newest.id };
  }
  return { object, state: initial.newest.condition !== final.newest.condition ? "changed"
    : final.newest.condition === "clear" ? "ready" : "hold",
  initial: initial.newest.id, final: final.newest.id };
}

export async function conditionLog(report: string, diary: string, cutoff: number) {
  const [source, data] = await Promise.all([archived(report), readJson(diary)]);
  const current = log(data);
  if (current.report !== source.checksum || natural(cutoff, "condition cutoff") < source.report.cutoff) {
    throw new Error("condition diary does not match the receiving report");
  }
  const records = new Map(source.report.checked.map(item => [item.book, item]));
  const { usable, conflicts, rejected } = index(current, cutoff, records);
  const books = [...records.values()].map(record => ({
    book: record.book, objects: record.items.map(item => {
      const token = key({ book: record.book, object: item.object });
      return compare(item.object, usable.get(token) ?? [], conflicts.has(token));
    }),
  }));
  return { format: "loan-condition-audit/1", handoff: source.checksum, cutoff,
    input: hash(canonical(data)), books, rejected: rejected.sort((a, b) => order(a.receipt, b.receipt)) };
}

export async function saveCondition(report: string, diary: string, cutoff: number, file: string) {
  const audit = await conditionLog(report, diary, cutoff);
  const envelope = { checksum: hash(canonical(audit)), audit };
  await writeOnce(file, envelope);
  return envelope;
}
