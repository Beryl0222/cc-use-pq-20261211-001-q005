import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { issue } from "../src/dispatch/archive.js";
import { weighingReview } from "../src/dispatch/receiving.js";
import { issueWeighing, verifyWeighing, weighing } from "../src/custody/weighing.js";
import { catalog as catalogOf } from "../src/catalog/loans.js";
import { catalog, fixture, plan } from "./fixtures.js";
import { canonical } from "../src/catalog/schema.js";
import { hash } from "../src/wire/frame.js";

async function resign(file: string, change: (report: Record<string, unknown>) => void) {
  const envelope = JSON.parse(await readFile(file, "utf8"));
  change(envelope.report);
  envelope.checksum = hash(canonical(envelope.report));
  await writeFile(file, JSON.stringify(envelope));
  return envelope.checksum as string;
}

test("the shared scale is committed per handling slot, not merely per room", async t => {
  const f = await fixture();
  t.after(f.close);
  const report = await issue(f.inputs, 35, f.path("report.json"));
  assert.deepEqual(report.report.schedule.map(row => [row.book, row.chosen!.from, row.scale]), [
    ["Slate", 51, "Bench"], ["Stamp", 63, "Bench"],
  ]);
  assert.deepEqual(report.report.weighing.steps.map(row => [row.book, row.crate, row.state]), [
    ["Slate", "BoxN", "recorded"], ["Stamp", "BoxE", "recorded"],
  ]);
  assert.deepEqual(report.report.weighing.pending, []);

  // The small room is free at [50,62) and the large crate is in the other
  // room at [51,63). Approving only the rooms would accept the first option;
  // the one shared scale refuses it, so only the later option remains.
  const spec = plan();
  spec.requests[1].options = [{ bay: "Small", from: 50, to: 62 }, { bay: "Main", from: 63, to: 75 }];
  await f.json("plan.json", spec);
  const shifted = await issue(f.inputs, 35, f.path("shifted.json"));
  assert.deepEqual(shifted.report.schedule[1].attempts.map(row => row.status), ["scale_occupied", "scheduled"]);
  assert.equal(shifted.report.schedule[1].chosen!.from, 63);
});

test("a scale that cannot carry the whole crate refuses the slot", async t => {
  const f = await fixture();
  t.after(f.close);
  const scope = catalog();
  scope.facilities[1].maximumMass = 1200;
  scope.scales[0].maximumMass = 600;
  await f.json("catalog.json", scope);
  const report = await issue(f.inputs, 35, f.path("report.json"));
  assert.deepEqual(report.report.schedule[0].attempts.map(row => row.status), [
    "wrong_destination", "scale_mass", "scale_mass",
  ]);
  assert.equal(report.report.schedule[0].state, "no_candidate");
  assert.deepEqual(report.report.weighing.steps.map(row => [row.crate, row.state]), [
    ["BoxN", "unscheduled"], ["BoxE", "recorded"],
  ]);
});

test("a weighing step that is not yet accompanied by a receipt stays pending", async t => {
  const f = await fixture();
  t.after(f.close);
  const spec = plan();
  delete (spec.weighings[1] as { receipt?: string }).receipt;
  await f.json("plan.json", spec);
  const report = await issue(f.inputs, 35, f.path("report.json"));
  assert.deepEqual(report.report.weighing.steps.map(row => [row.crate, row.state]), [
    ["BoxN", "recorded"], ["BoxE", "incomplete"],
  ]);
  assert.deepEqual(report.report.weighing.pending, [
    { book: "Stamp", crate: "BoxE", scale: "Bench", reason: "unsigned_step" },
  ]);
});

test("a designated step on a scale the room does not serve is left for supplement", async () => {
  const scope = catalog();
  scope.facilities[1].scale = "Other";
  scope.scales.push({ scale: "Other", maximumMass: 1600 });
  const findings = [
    { book: "Stamp", lender: "East", receiver: "Atrium", state: "ready" as const,
      items: [{ object: "StampA", state: "accepted" as const, crate: "BoxE", observedMass: 500 }],
      crates: [{ crate: "BoxE", total: 500, inspection: { state: "confirmed" as const, witness: [] } }],
      unlisted: [] },
  ];
  const spec = plan();
  spec.weighings[1] = { book: "Stamp", crate: "BoxE", scale: "Bench", receipt: "WeighStamp" };
  const decisions = [{ request: "StampDelivery", book: "Stamp", state: "scheduled" as const,
    attempts: [], chosen: { bay: "Small", from: 63, to: 75 }, scale: "Other" }];
  assert.deepEqual(weighingReview(spec, catalogOf(scope), findings, decisions).pending, [
    { book: "Stamp", crate: "BoxE", scale: "Bench", reason: "incompatible_step" },
  ]);
});

test("field weighings are read against the committed scale and never hide a fulfilled appointment", async t => {
  const f = await fixture();
  t.after(f.close);
  const report = f.path("report.json");
  const signed = await issue(f.inputs, 35, report);
  const slate = { receipt: "WeighSlateNow", book: "Slate", crate: "BoxN", scale: "Bench",
    proof: f.slate.proof, minute: 55, mass: 1000, result: "weighed" };
  const stamp = { receipt: "WeighStampNow", book: "Stamp", crate: "BoxE", scale: "Bench",
    proof: f.stamp.proof, minute: 65, mass: 500, result: "weighed" };
  const bad = [
    { ...slate, receipt: "WrongScale", scale: "Other" },
    { ...slate, receipt: "WrongProof", proof: f.stamp.proof },
    { ...slate, receipt: "Outside", minute: 50 },
    { ...slate, receipt: "WrongMass", mass: 999 },
    { ...slate, receipt: "Uncommitted", book: "Ghost" },
  ];
  await f.json("field.json", { format: "loan-weighing/1", handoff: signed.checksum,
    receipts: [slate, stamp, ...bad] });
  const source = f.path("field.json");
  const audit = await issueWeighing(report, source, 80, f.path("weighing.json"));
  assert.deepEqual(audit.audit.records.map(row => [row.book, row.state]), [
    ["Slate", "recorded"], ["Stamp", "recorded"],
  ]);
  assert.deepEqual(audit.audit.doubleBooked, []);
  assert.deepEqual(audit.audit.ignored.map(row => row.reason), [
    "outside_handling_slot", "no_committed_weighing", "mass_mismatch", "wrong_book_proof", "wrong_scale",
  ]);
  assert.equal((await verifyWeighing(report, source, f.path("weighing.json"))).verified, true);
  await f.json("field.json", { format: "loan-weighing/1", handoff: signed.checksum,
    receipts: [slate, { ...stamp, result: "declined" }] });
  await assert.rejects(() => verifyWeighing(report, source, f.path("weighing.json")), /cannot be replayed/);
});

test("a handoff signed when only rooms were approved exposes the double-booked scale", async t => {
  const f = await fixture();
  t.after(f.close);
  const report = f.path("report.json");
  await issue(f.inputs, 35, report);
  // Re-create the older view: both crates were promised overlapping slots in
  // their own rooms, so the shared scale was promised twice.
  const checksum = await resign(report, value => {
    (value.schedule as Array<Record<string, unknown>>)[0].chosen = { bay: "Small", from: 47, to: 59 };
    (value.schedule as Array<Record<string, unknown>>)[1].chosen = { bay: "Main", from: 51, to: 63 };
  });
  const slate = { receipt: "SlateOnBench", book: "Slate", crate: "BoxN", scale: "Bench",
    proof: f.slate.proof, minute: 55, mass: 1000, result: "weighed" };
  const stamp = { receipt: "StampOnBench", book: "Stamp", crate: "BoxE", scale: "Bench",
    proof: f.stamp.proof, minute: 55, mass: 500, result: "weighed" };
  await f.json("field.json", { format: "loan-weighing/1", handoff: checksum,
    receipts: [slate, stamp] });
  const audit = await weighing(report, f.path("field.json"), 80);
  assert.deepEqual(audit.doubleBooked, [
    { scale: "Bench", books: ["Slate", "Stamp"], from: 51, to: 59 },
  ]);
  assert.deepEqual(audit.records.map(row => [row.book, row.state]), [
    ["Slate", "conflict"], ["Stamp", "conflict"],
  ]);
  // Both fulfilled reservations are still readable on the record.
  assert.deepEqual(audit.records.map(row => [row.book, row.scale, row.from, row.to]), [
    ["Slate", "Bench", 47, 59], ["Stamp", "Bench", 51, 63],
  ]);
  assert.deepEqual(audit.ignored, []);
});
