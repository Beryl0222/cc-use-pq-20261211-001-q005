import { createHash } from "node:crypto";
import { open, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fields, id, list, natural, order, unique } from "../catalog/schema.js";
import { BookIntake, type Book, type IntakeFault } from "./book.js";
import { FrameReader, hash, type Span } from "./frame.js";

const maxInput = 8 * 1024 * 1024;
interface StreamFile {
  source: string;
  file: string;
}
export interface FileStamp {
  source: string;
  size: number;
  digest: string;
}

async function restricted(directory: string, location: string) {
  if (isAbsolute(location)) {
    throw new Error("stream path must be relative");
  }
  const absolute = await realpath(resolve(directory, location));
  const back = relative(directory, absolute);
  if (!back || back === ".." || back.startsWith("../") || isAbsolute(back)) {
    throw new Error("stream outside the inventory directory");
  }
  return absolute;
}

export async function readJson(location: string) {
  const file = await open(location, "r");
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > maxInput) {
      throw new Error("JSON input is not a bounded regular file");
    }
    const raw = await file.readFile();
    if (raw.length !== stat.size) {
      throw new Error("JSON input changed during read");
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)) as unknown;
  } finally {
    await file.close();
  }
}

async function inventory(file: string) {
  const document = fields(await readJson(file), ["streams"], "stream inventory");
  const entries = list(document.streams, 80, raw => {
    const row = fields(raw, ["source", "file"], "stream path");
    if (typeof row.file !== "string" || row.file.length > 640 || row.file.includes("\0")) {
      throw new Error("invalid relative source path");
    }
    return { source: id(row.source, "source"), file: row.file };
  });
  unique(entries, row => row.source, "source");
  const directory = await realpath(dirname(file));
  return { directory, entries: entries.sort((a, b) => order(a.source, b.source)) };
}

async function readStream(directory: string, entry: StreamFile, width: number) {
  const file = await open(await restricted(directory, entry.file), "r");
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || before.size > BigInt(maxInput)) {
      throw new Error("stream exceeds file bound");
    }
    const digest = createHash("sha256");
    const intake = new BookIntake();
    const reader = new FrameReader(entry.source, item => intake.receive(item));
    const buffer = Buffer.alloc(width);
    let size = 0;
    while (size < Number(before.size)) {
      const { bytesRead } = await file.read(buffer, 0, Math.min(width, Number(before.size) - size), size);
      if (bytesRead === 0) {
        throw new Error("short read in source file");
      }
      const part = buffer.subarray(0, bytesRead);
      size += bytesRead;
      reader.push(part);
      digest.update(part);
    }
    const after = await file.stat({ bigint: true });
    if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
      throw new Error("source changed during read");
    }
    reader.finish();
    intake.finish();
    return { stamp: { source: entry.source, size, digest: digest.digest("hex") },
      books: intake.books, faults: intake.faults };
  } finally {
    await file.close();
  }
}

export async function collectBooks(file: string, width: number) {
  if (natural(width, "read width", 65_536) === 0) {
    throw new Error("read width must be positive");
  }
  const { directory, entries } = await inventory(file);
  const books: Book[] = [];
  const faults: IntakeFault[] = [];
  const stamps: FileStamp[] = [];
  const files = new Set<string>();
  for (const entry of entries) {
    const target = await restricted(directory, entry.file);
    if (files.has(target)) {
      throw new Error("same source file is listed more than once");
    }
    files.add(target);
    const result = await readStream(directory, entry, width);
    books.push(...result.books);
    faults.push(...result.faults);
    stamps.push(result.stamp);
  }
  return { books, faults, stamps };
}

export async function evidence(file: string, stamp: FileStamp, span: Span) {
  const { directory, entries } = await inventory(file);
  const entry = entries.find(item => item.source === span.source);
  if (!entry || span.source !== stamp.source ||
      !Number.isInteger(span.start) || !Number.isInteger(span.end) ||
      span.start < 0 || span.end <= span.start || span.end > stamp.size) {
    throw new Error("invalid recorded evidence range");
  }
  const source = await open(await restricted(directory, entry.file), "r");
  try {
    const stat = await source.stat();
    if (!stat.isFile() || stat.size !== stamp.size || stat.size > maxInput) {
      throw new Error("source does not match report");
    }
    const bytes = await source.readFile();
    if (bytes.length !== stamp.size || hash(bytes) !== stamp.digest) {
      throw new Error("source does not match report");
    }
    return bytes.subarray(span.start, span.end).toString("base64");
  } finally {
    await source.close();
  }
}
