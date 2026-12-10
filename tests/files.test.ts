import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, symlink, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { archived, issue, preview } from "../src/dispatch/archive.js";
import { fixture } from "./fixtures.js";

test("read width must be positive and is bounded", async t => {
  const data = await fixture();
  t.after(data.close);
  await assert.rejects(() => preview({ ...data.inputs, width: 0 }, 40), /positive/);
  await assert.rejects(() => preview({ ...data.inputs, width: 70_000 }, 40), /width/);
  const min = await preview({ ...data.inputs, width: 1 }, 40);
  const max = await preview({ ...data.inputs, width: 65_536 }, 40);
  assert.deepEqual(min, max);
});

test("duplicate aliases and unregistered source identities cannot be double counted", async t => {
  const data = await fixture();
  t.after(data.close);
  await symlink("north.book", data.path("alias.book"));
  await data.json("inventory.json", { streams: [
    { source: "One", file: "north.book" },
    { source: "Two", file: "alias.book" },
  ] });
  await assert.rejects(() => preview(data.inputs, 40), /same source file/);
  await data.json("inventory.json", { streams: [{ source: "One", file: data.path("north.book") }] });
  await assert.rejects(() => preview(data.inputs, 40), /must be relative/);
  await data.json("inventory.json", { streams: [
    { source: "One", file: "north.book" },
    { source: "One", file: "east.book" },
  ] });
  await assert.rejects(() => preview(data.inputs, 40), /duplicate source/);
});

test("CLI rejects unexpected flags and can issue and re-open a signed handoff", async t => {
  const data = await fixture();
  t.after(data.close);
  const args = ["dist/src/cli.js", "issue", "--catalog", data.inputs.catalog, "--receipts",
    data.inputs.receipts, "--inventory", data.inputs.inventory, "--plan", data.inputs.plan,
    "--at", "35", "--report", data.path("out.json"), "--width", "1"];
  const invalid = spawnSync(process.execPath, [...args, "--unknown", "x"], { encoding: "utf8" });
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /unrecognized/);
  const signed = spawnSync(process.execPath, args, { encoding: "utf8" });
  assert.equal(signed.status, 0);
  const proof = await archived(data.path("out.json"));
  assert.equal(proof.report.cutoff, 35);
  assert.equal(JSON.parse(signed.stdout).checksum, proof.checksum);
});

test("an inconsistent archive is rejected before using its stale evidence", async t => {
  const data = await fixture();
  t.after(data.close);
  const file = data.path("archive.json");
  await issue(data.inputs, 35, file);
  const envelope = JSON.parse(await readFile(file, "utf8"));
  envelope.report.checked[0].state = "receipts_held";
  await writeFile(file, JSON.stringify(envelope));
  await assert.rejects(() => archived(file), /checksum/);
});
