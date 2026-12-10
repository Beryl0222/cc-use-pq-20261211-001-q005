import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { preview, issue, trace, verify } from "../src/dispatch/archive.js";
import { catalog, fixture, piece, plan, receipt, source } from "./fixtures.js";
import { compareHandoffs } from "../src/dispatch/revisions.js";

test("one-byte archive and wider replay preserve eligibility, slots and actual bytes", async t => {
  const data = await fixture();
  t.after(data.close);
  const archive = data.path("archive.json");
  const frozen = await issue({ ...data.inputs, width: 1 }, 35, archive);
  assert.deepEqual(frozen.report.checked.map(row => row.state), ["ready", "ready"]);
  assert.deepEqual(frozen.report.checked[0].crates, [
    { crate: "BoxN", total: 1000, inspection: { state: "confirmed", witness: ["NorthAccepted"] } },
  ]);
  assert.deepEqual(frozen.report.schedule.map(row => row.attempts.map(item => item.status)), [
    ["wrong_destination", "mass", "scheduled"], ["occupied", "scheduled"],
  ]);
  assert.equal(frozen.report.schedule[0].chosen!.from, 51);
  assert.equal(frozen.report.schedule[1].chosen!.from, 63);
  assert.equal((await verify({ ...data.inputs, width: 8192 }, archive)).checksum, frozen.checksum);
  const evidence = await trace(archive, data.inputs.inventory, "Slate", "Dish");
  const original = await readFile(data.path("north.book"));
  assert.deepEqual(Buffer.from(evidence.originalBase64, "base64"), original.subarray(evidence.span.start, evidence.span.end));
  await assert.rejects(() => issue(data.inputs, 35, archive), /EEXIST/);
  assert.equal((await verify(data.inputs, archive)).verified, true);
});

test("lost or late crate confirmation does not consume a bay", async t => {
  const data = await fixture();
  t.after(data.close);
  const [north, east] = data.checks;
  await data.json("receipts.json", { receipts: [{ ...north, minute: 37 }, east] });
  const early = await preview(data.inputs, 35);
  assert.equal(early.checked[0].state, "receipts_held");
  assert.equal(early.checked[0].crates[0].inspection.state, "missing");
  assert.equal(early.schedule[0].state, "not_ready");
  assert.equal(early.schedule[0].attempts.length, 0);
  assert.equal(early.schedule[1].chosen!.from, 59);
  const after = await preview(data.inputs, 39);
  assert.equal(after.checked[0].state, "ready");
  assert.equal(after.schedule[1].chosen!.from, 63);
});

test("contradictory same-minute receipts do not displace independent arrivals", async t => {
  const data = await fixture();
  t.after(data.close);
  const [north, east] = data.checks;
  await data.json("receipts.json", { receipts: [north, east,
    { ...north, receipt: "LaterHold", state: "held" }] });
  const report = await preview(data.inputs, 30);
  assert.equal(report.checked[0].state, "receipts_held");
  assert.deepEqual(report.checked[0].crates[0].inspection, {
    state: "conflicting", witness: ["LaterHold", "NorthAccepted"],
  });
  assert.equal(report.checked[1].state, "ready");
  assert.equal(report.schedule[1].chosen!.from, 59);
  await data.json("receipts.json", { receipts: [north, east,
    { ...north, receipt: "LaterClear", minute: 30 }] });
  const settled = await preview(data.inputs, 30);
  assert.deepEqual(settled.checked[0].crates[0].inspection, { state: "confirmed", witness: ["LaterClear"] });
});

test("a changed book cannot reuse older confirmation even when box and seal match", async t => {
  const data = await fixture();
  t.after(data.close);
  const update = source("Slate", "North", 16, [
    { ...piece("Dish", "BoxN", "TieN"), mass: 511 }, piece("Brick", "BoxN", "TieN", 2),
  ]);
  await writeFile(data.path("north.book"), update.file);
  const held = await preview(data.inputs, 35);
  assert.equal(held.checked[0].state, "receipts_held");
  assert.equal(held.checked[0].crates[0].total, 1011);
  assert.equal(held.checked[0].items[1].state, "accepted");
  await data.json("receipts.json", { receipts: [...data.checks,
    receipt("NewNorth", "Slate", "BoxN", "TieN", update.proof)] });
  const ready = await preview(data.inputs, 35);
  assert.equal(ready.checked[0].state, "ready");
  assert.deepEqual(ready.checked[0].crates[0].inspection.witness, ["NewNorth"]);
});

test("mass tolerance and whole-crate capacity hold the right objects", async t => {
  const data = await fixture();
  t.after(data.close);
  const scope = catalog();
  scope.crates[0].capacity = 1000;
  await data.json("catalog.json", scope);
  const update = source("Slate", "North", 16, [
    { ...piece("Dish", "BoxN", "TieN"), mass: 515 }, { ...piece("Brick", "BoxN", "TieN", 2), mass: 516 },
  ]);
  await writeFile(data.path("north.book"), update.file);
  const result = await preview(data.inputs, 35);
  assert.equal(result.checked[0].state, "objects_held");
  assert.deepEqual(result.checked[0].items.map(row => [row.object, row.state]), [
    ["Brick", "mass"], ["Dish", "capacity"],
  ]);
  assert.equal(result.checked[1].state, "ready");
});

test("same book number in an unrelated lender cannot fill an expected booking", async t => {
  const data = await fixture();
  t.after(data.close);
  const wrong = source("Slate", "Another", 16, [piece("Dish", "BoxN", "TieN")]);
  await writeFile(data.path("north.book"), wrong.file);
  const output = await preview(data.inputs, 35);
  assert.equal(output.checked[0].state, "not_received");
  assert.deepEqual(output.other.map(row => [row.book, row.lender]), [["Slate", "Another"]]);
  assert.equal(output.checked[1].state, "ready");
});

test("late conflicting copies change the current view but an old signed report still reopens", async t => {
  const data = await fixture();
  t.after(data.close);
  const second = source("Slate", "North", 40, [piece("Dish", "BoxN", "TieN")]);
  await writeFile(data.path("north.book"), Buffer.concat([data.slate.file, second.file]));
  const old = data.path("old.json");
  const next = data.path("current.json");
  await issue(data.inputs, 35, old);
  await issue(data.inputs, 43, next);
  const discrepancy = await compareHandoffs(old, next);
  const slate = discrepancy.findings.find(row => row.book === "Slate")!;
  assert.equal(slate.detail!.findings.state, "duplicate_conflict");
  assert.equal(slate.prior!.findings.state, "ready");
  assert.ok(slate.changed!.includes("calendar"));
  assert.equal((await verify(data.inputs, old)).verified, true);
});

test("substituting raw material or plan cannot pass verification", async t => {
  const data = await fixture();
  t.after(data.close);
  const report = data.path("frozen.json");
  await issue(data.inputs, 35, report);
  await writeFile(data.path("north.book"), Buffer.concat([data.slate.file, Buffer.from("nonsense\n")]));
  await assert.rejects(() => verify(data.inputs, report), /cannot be reproduced/);
  await assert.rejects(() => trace(report, data.inputs.inventory, "Slate", "Dish"), /does not match/);
  await writeFile(data.path("north.book"), data.slate.file);
  const closure = { ...plan(), unavailable: [{ bay: "Main", from: 50, to: 63 }] };
  await data.json("plan.json", closure);
  await assert.rejects(() => verify(data.inputs, report), /cannot be reproduced/);
  const current = await preview(data.inputs, 35);
  assert.equal(current.schedule[0].attempts.at(-1)!.status, "occupied");
  assert.equal(current.schedule[1].chosen!.from, 63);
});

test("receiving bay requires enough time and both ends within availability", async t => {
  const data = await fixture();
  t.after(data.close);
  const options = [
    { bay: "Main", from: 44, to: 58 },
    { bay: "Main", from: 50, to: 57 },
    { bay: "Main", from: 51, to: 59 },
  ];
  const spec = plan();
  spec.requests[0].options = options;
  await data.json("plan.json", spec);
  const result = await preview(data.inputs, 47);
  assert.deepEqual(result.schedule[0].attempts.map(item => item.status), ["outside_availability", "duration", "scheduled"]);
  assert.equal(result.schedule[1].chosen!.from, 59);
});
