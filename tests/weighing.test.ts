import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { archived, issue, preview, verify } from "../src/dispatch/archive.js";
import { canonical } from "../src/catalog/schema.js";
import { hash } from "../src/wire/frame.js";
import { reconcileLedger } from "../src/dispatch/ledger.js";
import { fixture, plan, scaled, weighing, withWeighing } from "./fixtures.js";

async function benchFixture(t: TestContext) {
  const f = await fixture();
  t.after(f.close);
  await f.json("catalog.json", scaled());
  return f;
}

test("two bays sharing one bench cannot promise it to two crates at once", async t => {
  const f = await benchFixture(t);
  const scope = scaled();
  scope.facilities[1].maximumMass = 2000;
  await f.json("catalog.json", scope);
  const spec = withWeighing(plan(), [
    weighing("Slate", "BoxN", f.slate.proof, 1000),
    weighing("Stamp", "BoxE", f.stamp.proof, 500),
  ]);
  await f.json("plan.json", spec);
  const report = await preview(f.inputs, 47);
  assert.deepEqual(report.schedule.map(row => [row.book, row.state]), [["Slate", "scheduled"], ["Stamp", "scheduled"]]);
  assert.deepEqual(report.schedule[1].attempts.map(item => item.status), ["scale_busy", "scheduled"]);
  assert.deepEqual(report.schedule[0].chosen, { bay: "Small", from: 47, to: 60 });
  assert.deepEqual(report.schedule[1].chosen, { bay: "Main", from: 63, to: 75 });
  assert.deepEqual(report.pending, []);
});

test("a crate only leaves the pending list once its designated weighing steps are complete", async t => {
  const f = await benchFixture(t);
  const short = weighing("Stamp", "BoxE", f.stamp.proof, 500);
  short.steps = short.steps.slice(0, 2);
  let spec = withWeighing(plan(), [weighing("Slate", "BoxN", f.slate.proof, 1000), short]);
  await f.json("plan.json", spec);
  const report = await preview(f.inputs, 47);
  assert.deepEqual(report.pending, [
    { book: "Stamp", crate: "BoxE", reason: "weighing_incomplete", missing: ["sealed"] },
  ]);
  assert.deepEqual(report.schedule.map(row => [row.book, row.state]),
    [["Slate", "scheduled"], ["Stamp", "evidence_pending"]]);
  assert.equal(report.schedule[1].attempts.length, 0);
  spec = withWeighing(plan(), [
    weighing("Slate", "BoxN", f.slate.proof, 1000), weighing("Stamp", "BoxE", f.stamp.proof, 500),
  ]);
  await f.json("plan.json", spec);
  const settled = await preview(f.inputs, 47);
  assert.deepEqual(settled.pending, []);
  assert.equal(settled.schedule[1].state, "scheduled");
});

test("without a certificate an otherwise ready book stays pending", async t => {
  const f = await benchFixture(t);
  const report = await preview(f.inputs, 47);
  assert.deepEqual(report.pending.map(row => [row.book, row.reason]), [
    ["Slate", "weighing_missing"], ["Stamp", "weighing_missing"],
  ]);
  assert.deepEqual(report.schedule.map(row => row.state), ["evidence_pending", "evidence_pending"]);
});

test("stale or foreign weighing evidence cannot release a booked crate", async t => {
  const f = await benchFixture(t);
  const spec = withWeighing(plan(), [
    weighing("Slate", "BoxN", f.stamp.proof, 1000),
    weighing("Stamp", "BoxE", f.stamp.proof, 500, "Elsewhere"),
  ]);
  await f.json("plan.json", spec);
  const report = await preview(f.inputs, 47);
  assert.deepEqual(report.pending, [
    { book: "Slate", crate: "BoxN", reason: "weighing_stale" },
    { book: "Stamp", crate: "BoxE", reason: "weighing_foreign_scale" },
  ]);
});

test("a signed schedule replays and its ledger row stays truthful while the scale clash is exposed", async t => {
  const f = await benchFixture(t);
  const spec = withWeighing(plan(), [weighing("Slate", "BoxN", f.slate.proof, 1000), weighing("Stamp", "BoxE", f.stamp.proof, 500)]);
  await f.json("plan.json", spec);
  const signed = await issue(f.inputs, 47, f.path("signed.json"));
  assert.equal((await verify(f.inputs, f.path("signed.json"))).checksum, signed.checksum);
  await f.json("ledger.json", {
    handoff: signed.checksum, minute: 60,
    bookings: [
      { bay: "Small", book: "Slate", from: 47, to: 60 },
      { bay: "Main", book: "Stamp", from: 63, to: 75 },
      { bay: "Main", book: "Extra", from: 58, to: 64 },
    ],
  });
  const ledger = await reconcileLedger(f.path("signed.json"), f.path("ledger.json"));
  assert.deepEqual(ledger.rows.map(row => [row.book, row.state]),
    [["Extra", "unallocated"], ["Slate", "different_slot"], ["Stamp", "matches"]]);
  assert.equal(ledger.rows[2].wanted!.bay, "Main");
  assert.equal(ledger.rows[2].wanted!.from, 63);
  assert.deepEqual(ledger.scale, [
    { books: ["Extra", "Slate"], bays: ["Main", "Small"], from: 58, to: 60 },
    { books: ["Extra", "Stamp"], bays: ["Main"], from: 63, to: 64 },
  ]);
});

test("a changed certificate cannot release a crate on a replayed report", async t => {
  const f = await benchFixture(t);
  const spec = withWeighing(plan(), [weighing("Slate", "BoxN", f.slate.proof, 1000), weighing("Stamp", "BoxE", f.stamp.proof, 500)]);
  await f.json("plan.json", spec);
  const file = f.path("signed.json");
  await issue(f.inputs, 47, file);
  const changed = scaled();
  changed.scale.steps = ["empty", "loaded"];
  await f.json("catalog.json", changed);
  await assert.rejects(() => verify(f.inputs, file), /cannot be reproduced/);
});

test("a certificate is tied to the exact sealed book, not just the crate", async t => {
  const f = await benchFixture(t);
  const spec = withWeighing(plan(), [weighing("Slate", "BoxN", f.slate.proof, 1011), weighing("Stamp", "BoxE", f.stamp.proof, 500)]);
  await f.json("plan.json", spec);
  const report = await preview(f.inputs, 47);
  assert.deepEqual(report.pending, [
    { book: "Slate", crate: "BoxN", reason: "weighing_mass" },
  ]);
});

test("a handoff signed before weighing existed stays readable and its bookings stay truthful", async t => {  const f = await fixture();
  t.after(f.close);
  const signed = await issue(f.inputs, 37, f.path("signed.json"));
  const envelope = JSON.parse(await readFile(f.path("signed.json"), "utf8"));
  delete envelope.report.pending;
  envelope.checksum = hash(canonical(envelope.report));
  await writeFile(f.path("legacy.json"), JSON.stringify(envelope));
  const read = await archived(f.path("legacy.json"));
  assert.deepEqual(read.report.pending, []);
  assert.deepEqual(read.report.schedule.map(row => [row.book, row.chosen!.bay]),
    [["Slate", "Main"], ["Stamp", "Main"]]);
  await f.json("ledger.json", {
    handoff: signed.checksum, minute: 40,
    bookings: [
      { bay: "Main", book: "Slate", from: 51, to: 63 },
      { bay: "Main", book: "Stamp", from: 63, to: 75 },
    ],
  });
  const ledger = await reconcileLedger(f.path("signed.json"), f.path("ledger.json"));
  assert.deepEqual(ledger.rows.map(row => [row.book, row.state]), [["Slate", "matches"], ["Stamp", "matches"]]);
  assert.deepEqual(ledger.scale, []);
});

test("a reserved booking takes the bench first and leaves the ordinary one pending", async t => {
  const f = await benchFixture(t);
  await f.json("plan.json", withWeighing(plan(), [
    weighing("Slate", "BoxN", f.slate.proof, 1000), weighing("Stamp", "BoxE", f.stamp.proof, 500),
  ]));
  const before = await preview(f.inputs, 47);
  assert.deepEqual(before.schedule.map(row => [row.book, row.chosen!.from]), [["Slate", 51], ["Stamp", 63]]);
  // With Slate's only hall now the later Main slot and Stamp uncertified,
  // Slate still reserves first and Stamp waits for its certificate.
  const adjusted = withWeighing(plan(), [weighing("Slate", "BoxN", f.slate.proof, 1000)]);
  adjusted.requests[0].options = [{ bay: "Main", from: 59, to: 71 }];
  await f.json("plan.json", adjusted);
  const after = await preview(f.inputs, 47);
  assert.deepEqual(after.pending.map(row => [row.book, row.crate, row.reason]),
    [["Stamp", "BoxE", "weighing_missing"]]);
  assert.deepEqual(after.schedule.map(row => [row.book, row.state]),
    [["Slate", "scheduled"], ["Stamp", "evidence_pending"]]);
  assert.deepEqual(after.schedule[0].chosen, { bay: "Main", from: 59, to: 71 });
});

test("certificates without a declared certified scale are a configuration error", async t => {
  const f = await fixture();
  t.after(f.close);
  await f.json("plan.json", withWeighing(plan(), [weighing("Slate", "BoxN", f.slate.proof, 1000)]));
  await assert.rejects(() => preview(f.inputs, 47), /require a certified scale/);
});
