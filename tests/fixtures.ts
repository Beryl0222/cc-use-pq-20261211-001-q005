import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Inputs } from "../src/dispatch/archive.js";
import { contents } from "../src/wire/book.js";
import { encodeFrame, hash } from "../src/wire/frame.js";

export function piece(object: string, crate: string, seal: string, number = 1) {
  return { type: "piece", number, object, crate, seal, mass: 500, condition: "clear",
    note: '瓷盘与𠀀字 "蓝册"\n已登记' };
}

export function source(book: string, lender: string, earliest: number, entries: unknown[]) {
  const proof = contents(entries.map(entry => hash(JSON.stringify(entry))));
  return {
    proof,
    file: Buffer.concat([
      encodeFrame({ type: "open", book, lender, received: earliest }),
      ...entries.map(encodeFrame),
      encodeFrame({ type: "close", count: entries.length, contents: proof }),
    ]),
  };
}

export function catalog() {
  return {
    version: 1,
    edition: "Winter",
    loans: [
      {
        book: "Slate", lender: "North", receiver: "Atrium", from: 5, to: 34, deposit: 8,
        pieces: [
          { object: "Dish", crate: "BoxN", mass: 500, tolerance: 15, display: "Daily" },
          { object: "Brick", crate: "BoxN", mass: 500, tolerance: 15, display: "Brickwork" },
        ],
      },
      {
        book: "Stamp", lender: "East", receiver: "Atrium", from: 6, to: 54, deposit: 12,
        pieces: [{ object: "StampA", crate: "BoxE", mass: 500, tolerance: 4, display: "Letters" }],
      },
    ],
    crates: [
      { crate: "BoxN", seal: "TieN", owner: "North", capacity: 1100 },
      { crate: "BoxE", seal: "TieE", owner: "East", capacity: 700 },
    ],
    facilities: [
      { owner: "Atrium", bay: "Main", maximumMass: 2000, windows: [{ from: 45, to: 110 }] },
      { owner: "Atrium", bay: "Small", maximumMass: 700, windows: [{ from: 45, to: 110 }] },
      { owner: "Another", bay: "Outside", maximumMass: 4000, windows: [{ from: 10, to: 100 }] },
    ],
  };
}

/**
 * The same halls, but with the one certified bench every crate passes over.
 * Certificates are designated in three steps, so a record missing any of them
 * stays pending instead of being usable.
 */
export function scaled() {
  const value = catalog();
  return { ...value, scale: { scale: "Bench", maximumMass: 2000, steps: ["empty", "loaded", "sealed"] } };
}

/** The designated three-step certificate for one crate on the shared bench. */
export function weighing(book: string, crate: string, proof: string, mass: number, scale = "Bench") {
  return {
    book, crate, scale, proof, mass,
    steps: [
      { step: "empty", minute: 46 },
      { step: "loaded", minute: 47 },
      { step: "sealed", minute: 48 },
    ],
  };
}

export function plan() {
  return {
    requests: [
      { id: "SlateDelivery", book: "Slate", handling: "reserved", options: [
        { bay: "Outside", from: 42, to: 55 },
        { bay: "Small", from: 47, to: 60 },
        { bay: "Main", from: 51, to: 63 },
      ] },
      { id: "StampDelivery", book: "Stamp", handling: "ordinary", options: [
        { bay: "Main", from: 59, to: 71 },
        { bay: "Main", from: 63, to: 75 },
      ] },
    ],
    unavailable: [],
  };
}

/** A receiving plan that also carries the certified weighing records. */
export function withWeighing(spec: ReturnType<typeof plan>, records: unknown[]) {
  return { ...spec, weighing: records };
}

export function receipt(receipt: string, book: string, crate: string, seal: string, proof: string) {
  return { receipt, book, crate, museum: "Atrium", seal, proof, minute: 29, state: "confirmed" };
}

export async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "loan-fixture-"));
  const path = (name: string) => join(root, name);
  const json = async (name: string, data: unknown) => writeFile(path(name), JSON.stringify(data));
  const slate = source("Slate", "North", 16, [piece("Dish", "BoxN", "TieN"), piece("Brick", "BoxN", "TieN", 2)]);
  const stamp = source("Stamp", "East", 23, [piece("StampA", "BoxE", "TieE")]);
  const checks = [receipt("NorthAccepted", "Slate", "BoxN", "TieN", slate.proof),
    receipt("EastAccepted", "Stamp", "BoxE", "TieE", stamp.proof)];
  await writeFile(path("north.book"), slate.file);
  await writeFile(path("east.book"), stamp.file);
  await json("inventory.json", { streams: [{ source: "NorthShelf", file: "north.book" },
    { source: "EastShelf", file: "east.book" }] });
  await json("catalog.json", catalog());
  await json("receipts.json", { receipts: checks });
  await json("plan.json", plan());
  const inputs: Inputs = { catalog: path("catalog.json"), receipts: path("receipts.json"),
    inventory: path("inventory.json"), plan: path("plan.json"), width: 128 };
  return { path, inputs, json, slate, stamp, checks,
    close: () => rm(root, { recursive: true, force: true }) };
}
