import assert from "node:assert/strict";
import { test } from "node:test";
import { BookIntake } from "../src/wire/book.js";
import { encodeFrame, FrameReader, type WireItem } from "../src/wire/frame.js";
import { piece, source } from "./fixtures.js";

function read(parts: readonly Uint8Array[]) {
  const events: WireItem[] = [];
  const reader = new FrameReader("Gallery", item => events.push(item));
  for (const part of parts) {
    reader.push(part);
  }
  reader.finish();
  return events;
}

function intake(parts: readonly Uint8Array[]) {
  const desk = new BookIntake();
  for (const item of read(parts)) {
    desk.receive(item);
  }
  desk.finish();
  return { books: desk.books, faults: desk.faults };
}

test("every one-cut split retains piece data, source intervals and closure", () => {
  const first = source("Slate", "North", 5, [piece("Dish", "BoxN", "TieN")]);
  const second = source("Stamp", "East", 6, [piece("StampA", "BoxE", "TieE")]);
  const bytes = Buffer.concat([first.file, second.file]);
  const complete = intake([bytes]);
  assert.deepEqual(complete.faults, []);
  assert.equal(complete.books.length, 2);
  assert.deepEqual(complete.books.map(row => row.span), [
    { source: "Gallery", start: 0, end: first.file.length },
    { source: "Gallery", start: first.file.length, end: bytes.length },
  ]);
  assert.equal(complete.books[0].proof, first.proof);
  assert.match(complete.books[0].pieces[0].note, /𠀀字 "蓝册"/);
  for (let split = 0; split <= bytes.length; split++) {
    assert.deepEqual(intake([bytes.subarray(0, split), bytes.subarray(split)]), complete);
  }
  assert.deepEqual(intake([...bytes].map(value => Buffer.from([value]))), complete);
});

test("valid JSON including internal newlines finishes at the declared byte length", () => {
  const json = Buffer.from('{\n"fragments":["片","页"],\n"complete":true\n}');
  const frame = Buffer.concat([Buffer.from(String(json.length) + ":"), json, Buffer.from("\n")]);
  const units = [...frame].map(value => Buffer.from([value]));
  const out = read(units);
  assert.equal(out.length, 1);
  assert.equal(out[0].kind, "record");
  if (out[0].kind !== "record") {
    throw new Error("expected parsed record");
  }
  assert.deepEqual(out[0].payload, { fragments: ["片", "页"], complete: true });
  assert.equal(out[0].span.end, frame.length);
});

test("invalid size, noncanonical header, bad JSON and bad UTF-8 have stable ranges", () => {
  const oversized = Buffer.concat([Buffer.from("32769:"), Buffer.alloc(32769, 10), Buffer.from("\n")]);
  const bad = [Buffer.from("02:{}\n"), oversized, Buffer.from("1:x\n"),
    Buffer.concat([Buffer.from("1:"), Buffer.from([255]), Buffer.from("\n")])];
  const good = encodeFrame("完");
  const bytes = Buffer.concat([...bad, good]);
  const results = read([bytes]);
  assert.deepEqual(results.map(row => row.kind === "fault" ? row.reason : "ok"), ["header", "size", "payload", "payload", "ok"]);
  let at = 0;
  for (const [i, content] of [...bad, good].entries()) {
    assert.deepEqual(results[i].span, { source: "Gallery", start: at, end: at + content.length });
    at += content.length;
  }
  assert.deepEqual(read([...bytes].map(value => Buffer.from([value]))), results);
});

test("delimiter mismatch and unfinished tail both report the bytes they consumed", () => {
  const broken = Buffer.from("2:{}trash\n");
  const good = encodeFrame({ id: "Tag" });
  const tail = Buffer.from("5:\"已");
  const output = read([Buffer.concat([broken, good, tail])]);
  assert.deepEqual(output.map(row => row.kind === "fault" ? row.reason : "ok"), ["delimiter", "ok", "truncated"]);
  assert.equal(output[0].span.end, broken.length);
  assert.equal(output[2].span.start, broken.length + good.length);
  assert.equal(output[2].span.end, broken.length + good.length + tail.length);
});

test("reader freezes at end and emits an unfinished frame only once", () => {
  const events: WireItem[] = [];
  const reader = new FrameReader("South", item => events.push(item));
  reader.push(Buffer.from("14:short"));
  reader.finish();
  reader.finish();
  assert.equal(events.length, 1);
  assert.throws(() => reader.push(Buffer.from("rest")), /finished/);
  assert.equal(events[0].span.start, 0);
  assert.equal(events[0].span.end, 8);
});

test("bad seal leaves the rest of the source available for a distinct book", () => {
  const before = [
    encodeFrame({ type: "open", book: "Slate", lender: "North", received: 3 }),
    encodeFrame(piece("Dish", "BoxN", "TieN")),
    encodeFrame({ type: "close", count: 1, contents: "a".repeat(64) }),
  ];
  const after = source("Stamp", "East", 6, [piece("StampA", "BoxE", "TieE")]).file;
  const result = intake([...before, after]);
  assert.deepEqual(result.books.map(row => row.book), ["Stamp"]);
  assert.deepEqual(result.faults.map(row => row.reason), ["book count or digest not verified"]);
  assert.equal(result.books[0].span.start, Buffer.concat(before).length);
});

test("losing one ordinal cannot make the remaining accepted pieces look like a full book", () => {
  const bad = source("Slate", "North", 12, [piece("Dish", "BoxN", "TieN", 2)]);
  const after = source("Stamp", "East", 15, [piece("StampA", "BoxE", "TieE")]);
  const result = intake([bad.file, after.file]);
  assert.deepEqual(result.books.map(row => row.book), ["Stamp"]);
  assert.deepEqual(result.faults.map(row => row.reason), ["out of order or repeated piece", "book count or digest not verified"]);
});

test("a subsequent open replaces an unfinished book and does not donate its close", () => {
  const unfinished = encodeFrame({ type: "open", book: "Slate", lender: "North", received: 9 });
  const other = source("Stamp", "East", 7, [piece("StampA", "BoxE", "TieE")]);
  const result = intake([unfinished, other.file]);
  assert.equal(result.books.length, 1);
  assert.equal(result.books[0].book, "Stamp");
  assert.equal(result.faults[0].reason, "new book before prior close");
  const partial = intake([unfinished]);
  assert.equal(partial.books.length, 0);
  assert.equal(partial.faults[0].reason, "book has no valid close");
});
