import assert from "node:assert/strict";
import { test } from "node:test";
import { issue } from "../src/dispatch/archive.js";
import { reconcileLedger } from "../src/dispatch/ledger.js";
import { conditionLog, saveCondition } from "../src/custody/condition-log.js";
import { issueUnloading, unloading, verifyUnloading } from "../src/custody/unloading.js";
import { fixture } from "./fixtures.js";

test("unloading confirms only the actual crate in the assigned slot", async t => {
  const f = await fixture();
  t.after(f.close);
  const report = f.path("report.json");
  const ready = await issue(f.inputs, 37, report);
  const expected = {
    receipt: "Delivered", book: "Slate", crate: "BoxN", bay: "Main", receiver: "Atrium",
    proof: f.slate.proof, minute: 55, mass: 1000, result: "unloaded",
  };
  const bad = [
    { ...expected, receipt: "WrongBay", bay: "Small" },
    { ...expected, receipt: "LateCrate", minute: 63 },
    { ...expected, receipt: "WrongVersion", proof: f.stamp.proof },
    { ...expected, receipt: "WrongMass", mass: 499 },
  ];
  const content = { format: "loan-unloading/1", handoff: ready.checksum, receipts: [expected, ...bad] };
  await f.json("receiving.json", content);
  const packets = f.path("receiving.json");
  const proof = f.path("unloading.json");
  const audited = await issueUnloading(report, packets, 80, proof);
  assert.deepEqual(audited.audit.confirmed.map(row => [row.book, row.state]), [
    ["Slate", "unloaded"], ["Stamp", "missing"],
  ]);
  assert.deepEqual(audited.audit.ignored.map(item => item.reason), [
    "outside_receiving_slot", "wrong_destination", "mass_mismatch", "wrong_book_proof",
  ]);
  assert.equal((await verifyUnloading(report, packets, proof)).verified, true);
  content.receipts.push({ ...expected, result: "declined" });
  await f.json("receiving.json", content);
  assert.equal((await unloading(report, packets, 80)).confirmed[0].state, "conflict");
  await assert.rejects(() => verifyUnloading(report, packets, proof), /cannot be replayed/);
});

test("condition journal rejects a custody stage from the wrong curator", async t => {
  const f = await fixture();
  t.after(f.close);
  const report = f.path("report.json");
  const ready = await issue(f.inputs, 35, report);
  const item = { book: "Slate", object: "Dish", reason: "表面纹理复核",
    condition: "clear", observed: 13, received: 16, stage: "before_loading" };
  const diary = {
    format: "loan-condition-diary/1", handoff: ready.checksum,
    teams: [{ curator: "Aurora", museum: "North" }, { curator: "Sol", museum: "Atrium" }],
    observations: [
      { ...item, curator: "Aurora", id: "Initial" },
      { ...item, curator: "Aurora", id: "WrongFinal", stage: "at_receiving", observed: 54, received: 55 },
      { ...item, curator: "Sol", id: "Final", stage: "at_receiving", condition: "review", observed: 56, received: 58 },
      { ...item, curator: "Sol", id: "OtherItem", object: "Unknown" },
    ],
  };
  await f.json("diary.json", diary);
  const src = f.path("diary.json");
  const intermediate = await conditionLog(report, src, 56);
  assert.deepEqual(intermediate.books[0].objects.find(row => row.object === "Dish"), {
    object: "Dish", state: "missing_final", initial: "Initial",
  });
  const { audit } = await saveCondition(report, src, 60, f.path("condition-audit.json"));
  assert.deepEqual(audit.books[0].objects.find(row => row.object === "Dish"), {
    object: "Dish", state: "changed", initial: "Initial", final: "Final",
  });
  assert.deepEqual(audit.rejected.map(row => row.reason), ["foreign_curator", "unknown_object"]);
});

test("bay ledger identifies unentered and conflicting allocations against the signed handoff", async t => {
  const f = await fixture();
  t.after(f.close);
  const path = f.path("report.json");
  const signed = await issue(f.inputs, 37, path);
  await f.json("ledger.json", {
    handoff: signed.checksum, minute: 38,
    bookings: [
      { bay: "Main", book: "Slate", from: 51, to: 63 },
      { bay: "Main", book: "Unplanned", from: 60, to: 70 },
      { bay: "Main", book: "Third", from: 69, to: 80 },
    ],
  });
  const ledger = await reconcileLedger(path, f.path("ledger.json"));
  assert.deepEqual(ledger.rows.map(row => [row.book, row.state]), [
    ["Slate", "matches"], ["Stamp", "unentered"], ["Third", "unallocated"], ["Unplanned", "unallocated"],
  ]);
  assert.deepEqual(ledger.parallel, [
    { bay: "Main", from: 51, to: 80, books: ["Slate", "Unplanned", "Third"] },
  ]);
  await f.json("ledger.json", { handoff: signed.checksum, minute: 36, bookings: [] });
  await assert.rejects(() => reconcileLedger(path, f.path("ledger.json")), /different handoff or time/);
});
