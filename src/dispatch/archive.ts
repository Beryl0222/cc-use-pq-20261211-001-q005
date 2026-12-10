import { randomUUID } from "node:crypto";
import { link, open, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { catalog } from "../catalog/loans.js";
import { canonical, fields, natural, sha } from "../catalog/schema.js";
import { inspect } from "../custody/inspection.js";
import { receipts, ReceiptIndex } from "../custody/receipts.js";
import { hash } from "../wire/frame.js";
import { collectBooks, evidence, readJson } from "../wire/intake-files.js";
import { receivingPlan } from "./receiving.js";
import { pendingEvidence, weighingGaps } from "./weighing.js";

export interface Inputs {
  catalog: string;
  receipts: string;
  inventory: string;
  plan: string;
  width: number;
}

const digest = (value: unknown) => hash(canonical(value));

export async function preview(input: Inputs, cutoff: number) {
  natural(cutoff, "report minute");
  const [catalogInput, receiptInput, planInput, source] = await Promise.all([
    readJson(input.catalog), readJson(input.receipts), readJson(input.plan), collectBooks(input.inventory, input.width),
  ]);
  const scope = catalog(catalogInput);
  const findings = inspect(scope, source.books, new ReceiptIndex(receipts(receiptInput), cutoff), cutoff, source.faults);
  const weighing = weighingGaps(planInput, scope, findings.checked);
  const pending = pendingEvidence(findings.checked, weighing);
  return { format: "loan-handoff/1", edition: scope.edition, cutoff,
    inputs: { catalog: digest(catalogInput), receipts: digest(receiptInput), plan: digest(planInput) },
    ...(scope.scale ? { scale: { scale: scope.scale.scale, maximumMass: scope.scale.maximumMass } } : {}),
    streams: source.stamps, ...findings, pending,
    schedule: receivingPlan(planInput, scope, findings.checked, cutoff, pending) };
}

type Report = Awaited<ReturnType<typeof preview>>;
interface Envelope {
  report: Report;
  checksum: string;
}

export async function writeOnce(file: string, value: unknown) {
  const tmp = join(dirname(file), "." + basename(file) + "." + randomUUID());
  const handle = await open(tmp, "wx", 0o600);
  try {
    try {
      await handle.writeFile(JSON.stringify(value, null, 2) + "\n");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await link(tmp, file);
  } finally {
    await unlink(tmp);
  }
}

export async function issue(input: Inputs, cutoff: number, file: string): Promise<Envelope> {
  const report = await preview(input, cutoff);
  const envelope = { report, checksum: digest(report) };
  await writeOnce(file, envelope);
  return envelope;
}

export async function archived(file: string): Promise<Envelope> {
  const value = fields(await readJson(file), ["report", "checksum"], "archived envelope");
  const checksum = sha(value.checksum, "report checksum");
  const report = fields(value.report, ["format", "edition", "cutoff", "inputs", "streams", "checked",
    "other", "faults", "pending", "schedule", "scale"], "archived report");
  if (report.format !== "loan-handoff/1" || digest(report) !== checksum ||
      !Array.isArray(report.streams) || !Array.isArray(report.checked) || !Array.isArray(report.schedule)) {
    throw new Error("archive payload or checksum does not match");
  }
  natural(report.cutoff, "archived minute");
  // Reports issued before weighing was modelled carry no pending list. The
  // checksum above still covers the bytes exactly as signed; the returned view
  // simply adds the empty list so callers need no special case.
  const frozen = report.pending === undefined ? { ...report, pending: [] } : report;
  if (!Array.isArray(frozen.pending)) {
    throw new Error("archive payload or checksum does not match");
  }
  return { report: frozen as unknown as Report, checksum };
}

export async function verify(input: Inputs, file: string) {
  const { report, checksum } = await archived(file);
  const current = await preview(input, report.cutoff);
  if (digest(current) !== checksum) {
    throw new Error("frozen report cannot be reproduced from those inputs");
  }
  return { verified: true, checksum };
}

export async function trace(file: string, inventory: string, book: string, object: string) {
  const { report } = await archived(file);
  const item = report.checked.find(row => row.book === book)?.items.find(row => row.object === object);
  if (!item?.span) {
    throw new Error("report has no original item evidence");
  }
  const stamp = report.streams.find(row => row.source === item.span!.source);
  if (!stamp) {
    throw new Error("report has no source stamp");
  }
  return { book, object, finding: item.state, span: item.span,
    originalBase64: await evidence(inventory, stamp, item.span) };
}
