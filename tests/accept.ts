import assert from "node:assert/strict";
import { appendFile } from "node:fs/promises";
import { issue, trace, verify } from "../src/dispatch/archive.js";
import { fixture } from "./fixtures.js";

const f = await fixture();
try {
  const archive = f.path("signed.json");
  const issued = await issue({ ...f.inputs, width: 1 }, 35, archive);
  assert.equal(issued.report.checked.filter(row => row.state === "ready").length, 2);
  assert.equal(issued.report.schedule.filter(row => row.state === "scheduled").length, 2);
  const dish = await trace(archive, f.inputs.inventory, "Slate", "Dish");
  assert.match(Buffer.from(dish.originalBase64, "base64").toString(), /瓷盘/);
  assert.equal((await verify(f.inputs, archive)).verified, true);
  await appendFile(f.path("north.book"), Buffer.from("incomplete"));
  await assert.rejects(() => verify(f.inputs, archive), /cannot be reproduced/);
  console.log(JSON.stringify({ ready: 2, scheduled: 2, replayVerified: true, substitutedOriginalRejected: true }));
} finally {
  await f.close();
}
