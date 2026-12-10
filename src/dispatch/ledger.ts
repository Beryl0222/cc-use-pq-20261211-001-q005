import { archived, writeOnce } from "./archive.js";
import { canonical, fields, id, interval, list, natural, order, sha, unique } from "../catalog/schema.js";
import { hash } from "../wire/frame.js";
import { readJson } from "../wire/intake-files.js";

interface BayRow {
  bay: string;
  book: string;
  from: number;
  to: number;
}

function slot(raw: unknown): BayRow {
  const row = fields(raw, ["bay", "book", "from", "to"], "ledger booking");
  return { bay: id(row.bay, "ledger bay"), book: id(row.book, "ledger book"),
    ...interval(row.from, row.to, "ledger window") };
}

function compare(a: BayRow, b: BayRow) {
  return order(a.bay, b.bay) || a.from - b.from || a.to - b.to || order(a.book, b.book);
}

function slots(value: unknown) {
  const input = fields(value, ["bookings", "handoff", "minute"], "receiving ledger");
  const bookings = list(input.bookings, 2500, slot).sort(compare);
  unique(bookings, row => row.book, "ledger booking");
  return { bookings, handoff: sha(input.handoff, "handoff digest"), minute: natural(input.minute, "ledger minute") };
}

/**
 * Every handed-off crate is weighed on the one certified bench, whichever bay
 * it is delivered to. Two books promised overlapping slots therefore claim the
 * same bench at the same time. Bookings that were already carried out keep
 * their own row and stay exactly as recorded here; this list only exposes the
 * simultaneous claim so it can be resolved.
 */
function scaleConflicts(bookings: readonly BayRow[]) {
  const conflicts: Array<{ books: string[]; bays: string[]; from: number; to: number }> = [];
  for (let left = 0; left < bookings.length; left++) {
    for (let right = left + 1; right < bookings.length; right++) {
      const a = bookings[left];
      const b = bookings[right];
      if (a.book === b.book || !(a.from < b.to && b.from < a.to)) {
        continue;
      }
      conflicts.push({ books: [a.book, b.book].sort(order), bays: [...new Set([a.bay, b.bay])].sort(order),
        from: Math.max(a.from, b.from), to: Math.min(a.to, b.to) });
    }
  }
  return conflicts.sort((a, b) => a.from - b.from || a.to - b.to ||
    order(a.books.join("/"), b.books.join("/")));
}

export async function reconcileLedger(source: string, ledger: string) {
  const [issued, received] = await Promise.all([archived(source), readJson(ledger)]);
  const supplied = slots(received);
  if (supplied.handoff !== issued.checksum || supplied.minute < issued.report.cutoff) {
    throw new Error("ledger is bound to a different handoff or time");
  }
  const expected = new Map(issued.report.schedule.filter(item => item.chosen)
    .map(item => [item.book, { book: item.book, ...item.chosen! }]));
  const actual = new Map(supplied.bookings.map(item => [item.book, item]));
  const rows = [...new Set([...expected.keys(), ...actual.keys()])].sort(order).map(book => {
    const wanted = expected.get(book);
    const present = actual.get(book);
    if (!wanted) {
      return { book, state: "unallocated", present };
    }
    if (!present) {
      return { book, state: "unentered", wanted };
    }
    return canonical(wanted) === canonical(present)
      ? { book, state: "matches", wanted } : { book, state: "different_slot", wanted, present };
  });
  const parallel = [];
  for (let index = 1; index < supplied.bookings.length; index++) {
    const current = supplied.bookings[index];
    const previous = supplied.bookings[index - 1];
    const active = parallel[parallel.length - 1];
    if (current.bay !== previous.bay) {
      continue;
    }
    if (active && active.bay === current.bay && active.to > current.from) {
      active.to = Math.max(active.to, current.to);
      active.books.push(current.book);
    } else if (current.from < previous.to) {
      parallel.push({ bay: current.bay, from: previous.from, to: Math.max(previous.to, current.to),
        books: [previous.book, current.book] });
    }
  }
  return { format: "receiving-ledger/1", handoff: supplied.handoff, examinedAt: supplied.minute,
    received: hash(canonical(received)), rows, parallel,
    scale: issued.report.scale ? scaleConflicts(supplied.bookings) : [] };
}

export async function documentLedger(source: string, ledger: string, destination: string) {
  const report = await reconcileLedger(source, ledger);
  const envelope = { checksum: hash(canonical(report)), report };
  await writeOnce(destination, envelope);
  return envelope;
}
