import { archived } from "./archive.js";
import { canonical, order } from "../catalog/schema.js";

type History = Awaited<ReturnType<typeof archived>>;
type Record = History["report"]["checked"][number];

function compact(item: Record) {
  return {
    proof: item.proof ?? "",
    state: item.state,
    objectStates: item.items.map(row => [row.object, row.state, row.observedMass ?? null]),
    crateStates: item.crates.map(row => [row.crate, row.inspection.state, row.inspection.witness]),
  };
}

function indexed(archive: History) {
  const schedule = new Map(archive.report.schedule.map(item => [item.book, item]));
  const weighing = new Map<string, unknown[]>();
  for (const step of archive.report.weighing.steps) {
    weighing.set(step.book, [...(weighing.get(step.book) ?? []),
      [step.crate, step.scale, step.state, step.receipt ?? null]]);
  }
  return new Map(archive.report.checked.map(item => [item.book, {
    findings: compact(item),
    scheduled: schedule.get(item.book)?.chosen ?? null,
    weighing: weighing.get(item.book) ?? [],
  }]));
}

export async function compareHandoffs(before: string, after: string) {
  const [initial, next] = await Promise.all([archived(before), archived(after)]);
  if (initial.report.cutoff > next.report.cutoff) {
    throw new Error("new handoff precedes the original");
  }
  const previous = indexed(initial);
  const current = indexed(next);
  const findings = [...new Set([...previous.keys(), ...current.keys()])].sort(order).map(book => {
    const prior = previous.get(book) ?? null;
    const detail = current.get(book) ?? null;
    if (prior === null || detail === null) {
      return { book, state: prior ? "archived_only" : "current_only", prior, detail };
    }
    const changed = [];
    if (prior.findings.proof !== detail.findings.proof) {
      changed.push("book_proof");
    }
    if (prior.findings.state !== detail.findings.state) {
      changed.push("release_state");
    }
    if (canonical(prior.findings.objectStates) !== canonical(detail.findings.objectStates)) {
      changed.push("objects");
    }
    if (canonical(prior.findings.crateStates) !== canonical(detail.findings.crateStates)) {
      changed.push("warehouse_checks");
    }
    if (canonical(prior.scheduled) !== canonical(detail.scheduled)) {
      changed.push("calendar");
    }
    if (canonical(prior.weighing) !== canonical(detail.weighing)) {
      changed.push("weighing");
    }
    return { book, state: changed.length > 0 ? "changed" : "same", changed, prior, detail };
  });
  return { before: initial.checksum, after: next.checksum,
    catalogChanged: initial.report.inputs.catalog !== next.report.inputs.catalog, findings };
}
