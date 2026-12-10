import { canonical, fields, id, list, natural, order, sha } from "../catalog/schema.js";

export interface Receipt {
  receipt: string;
  book: string;
  crate: string;
  museum: string;
  seal: string;
  proof: string;
  minute: number;
  state: "confirmed" | "held";
}

export type Decision = {
  state: "missing" | "conflicting" | "held" | "confirmed";
  witness: string[];
};

function receipt(raw: unknown): Receipt {
  const row = fields(raw, ["receipt", "book", "crate", "museum", "seal", "proof", "minute", "state"], "receipt");
  if (row.state !== "confirmed" && row.state !== "held") {
    throw new Error("invalid crate inspection disposition");
  }
  return { receipt: id(row.receipt, "receipt"), book: id(row.book, "book"), crate: id(row.crate, "crate"),
    museum: id(row.museum, "museum"), seal: id(row.seal, "seal"), proof: sha(row.proof, "book proof"),
    minute: natural(row.minute, "confirmation minute"), state: row.state };
}

export function receipts(raw: unknown): Receipt[] {
  const input = fields(raw, ["receipts"], "receipt list");
  return list(input.receipts, 20_000, receipt);
}

function grouping<T>(items: Iterable<T>, key: (item: T) => string): Map<string, T[]> {
  const result = new Map<string, T[]>();
  for (const item of items) {
    const name = key(item);
    const prior = result.get(name) ?? [];
    prior.push(item);
    result.set(name, prior);
  }
  return result;
}

export class ReceiptIndex {
  private readonly byCrate: Map<string, Receipt[]>;
  private readonly conflicting: Set<string>;

  constructor(rows: readonly Receipt[], cutoff: number) {
    const visible = rows.filter(item => item.minute <= cutoff);
    const byReceipt = grouping(visible, item => item.museum + "/" + item.receipt);
    this.conflicting = new Set();
    for (const [key, copies] of byReceipt) {
      if (copies.slice(1).some(item => canonical(item) !== canonical(copies[0]))) {
        this.conflicting.add(key);
      }
    }
    this.byCrate = grouping(visible, item => item.book + "/" + item.crate);
  }

  check(book: string, crate: string, seal: string, museum: string, proof: string, arrived: number): Decision {
    const visible = (this.byCrate.get(book + "/" + crate) ?? []).filter(item =>
      item.museum === museum && item.minute >= arrived && item.seal === seal && item.proof === proof);
    if (visible.length === 0) {
      return { state: "missing", witness: [] };
    }
    const latest = visible.reduce((best, item) => Math.max(best, item.minute), arrived);
    const selected = visible.filter(item => item.minute === latest);
    const witness = [...new Set(selected.map(item => item.receipt))].sort(order);
    if (selected.some(item => this.conflicting.has(item.museum + "/" + item.receipt)) ||
        selected.some(item => item.state !== selected[0].state)) {
      return { state: "conflicting", witness };
    }
    return { state: selected[0].state, witness };
  }
}
