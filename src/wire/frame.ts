import { createHash } from "node:crypto";

export interface Span {
  source: string;
  start: number;
  end: number;
}

export interface WireRecord {
  kind: "record";
  span: Span;
  payload: unknown;
  digest: string;
}

export interface WireFault {
  kind: "fault";
  span: Span;
  reason: "header" | "size" | "truncated" | "delimiter" | "payload";
}

export type WireItem = WireRecord | WireFault;
const maxPayload = 32_768;
const maxHeader = 5;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function hash(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * An ASCII byte count, colon, exact UTF-8 JSON bytes and a line feed.
 * We can skip a size-known frame without interpreting newlines in its payload.
 * After an unknown header we discard through the next LF, not a guessed colon.
 */
export class FrameReader {
  private startsAt = 0;
  private offset = 0;
  private count = 0;
  private digits = 0;
  private leadingZero = false;
  private body?: Buffer;
  private written = 0;
  private discard?: "header" | "size" | "delimiter";
  private skip = 0;
  private finished = false;

  constructor(readonly source: string, private readonly emit: (item: WireItem) => void) {}

  push(part: Uint8Array) {
    if (this.finished) {
      throw new Error("frame reader already finished");
    }
    for (const byte of part) {
      this.offset += 1;
      if (this.discard) {
        this.advanceDiscard(byte);
      } else if (this.body) {
        this.readBody(byte);
      } else {
        this.readHeader(byte);
      }
    }
  }

  finish() {
    if (this.finished) {
      return;
    }
    this.finished = true;
    if (this.offset > this.startsAt) {
      this.fault(this.discard ?? "truncated");
    }
  }

  private readHeader(byte: number) {
    if (byte >= 48 && byte <= 57 && this.digits < maxHeader) {
      if (this.digits === 0) {
        this.leadingZero = byte === 48;
      }
      this.count = this.count * 10 + byte - 48;
      this.digits += 1;
      return;
    }
    if (byte === 58 && this.digits > 0 && this.count > 0 && !this.leadingZero) {
      if (this.count <= maxPayload) {
        this.body = Buffer.allocUnsafe(this.count);
      } else {
        this.discard = "size";
        this.skip = this.count;
      }
      return;
    }
    this.discard = "header";
    this.advanceDiscard(byte);
  }

  private advanceDiscard(byte: number) {
    if (this.skip > 0) {
      this.skip -= 1;
    } else if (byte === 10) {
      this.fault(this.discard!);
    }
  }

  private readBody(byte: number) {
    const body = this.body!;
    if (this.written < body.length) {
      body[this.written++] = byte;
      return;
    }
    if (byte !== 10) {
      this.discard = "delimiter";
      return;
    }
    let payload: unknown;
    try {
      payload = JSON.parse(utf8.decode(body));
    } catch {
      this.fault("payload");
      return;
    }
    this.emit({ kind: "record", span: this.span(), payload, digest: hash(body) });
    this.reset();
  }

  private span(): Span {
    return { source: this.source, start: this.startsAt, end: this.offset };
  }

  private fault(reason: WireFault["reason"]) {
    this.emit({ kind: "fault", span: this.span(), reason });
    this.reset();
  }

  private reset() {
    this.startsAt = this.offset;
    this.digits = 0;
    this.count = 0;
    this.body = undefined;
    this.written = 0;
    this.skip = 0;
    this.discard = undefined;
    this.leadingZero = false;
  }
}

export function encodeFrame(payload: unknown): Buffer {
  const json = JSON.stringify(payload);
  if (typeof json !== "string") {
    throw new Error("cannot encode an undefined frame");
  }
  const bytes = Buffer.from(json);
  if (bytes.length > maxPayload) {
    throw new Error("frame payload too large");
  }
  return Buffer.concat([Buffer.from(String(bytes.length) + ":"), bytes, Buffer.from("\n")]);
}
