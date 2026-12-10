import { byTime, fields, id, interval, list, natural, order, positive, unique, type Interval } from "./schema.js";

export interface ObjectPolicy {
  object: string;
  crate: string;
  mass: number;
  tolerance: number;
  display: string;
}

export interface Loan {
  book: string;
  lender: string;
  receiver: string;
  window: Interval;
  pieces: ObjectPolicy[];
  deposit: number;
}

export interface Crate {
  crate: string;
  seal: string;
  owner: string;
  capacity: number;
}

export interface Facility {
  owner: string;
  bay: string;
  maximumMass: number;
  windows: Interval[];
}

/**
 * The one certified bench shared by every receiving bay. Weighing a crate is
 * what turns the lender's declared mass into a receipt the receiver can keep,
 * so a handed-off crate occupies the bench for its whole receiving slot.
 */
export interface Scale {
  scale: string;
  maximumMass: number;
  steps: string[];
}

export interface Catalog {
  edition: string;
  loans: Map<string, Loan>;
  crates: Map<string, Crate>;
  facilities: Map<string, Facility>;
  scale?: Scale;
}

function objectPolicy(raw: unknown): ObjectPolicy {
  const row = fields(raw, ["object", "crate", "mass", "tolerance", "display"], "object policy");
  const mass = positive(row.mass, "registered mass");
  return { object: id(row.object, "object"), crate: id(row.crate, "crate"), mass,
    tolerance: natural(row.tolerance, "tolerance", mass), display: id(row.display, "display") };
}

function loan(raw: unknown): Loan {
  const row = fields(raw, ["book", "lender", "receiver", "from", "to", "pieces", "deposit"], "loan");
  const pieces = list(row.pieces, 2048, objectPolicy);
  if (pieces.length === 0) {
    throw new Error("loan without objects");
  }
  unique(pieces, item => item.object, "object within loan");
  return { book: id(row.book, "book"), lender: id(row.lender, "lender"), receiver: id(row.receiver, "receiver"),
    window: interval(row.from, row.to, "loan window"), pieces: pieces.sort((a, b) => order(a.object, b.object)),
    deposit: positive(row.deposit, "deposit duration") };
}

function crate(raw: unknown): Crate {
  const row = fields(raw, ["crate", "seal", "owner", "capacity"], "crate");
  return { crate: id(row.crate, "crate"), seal: id(row.seal, "seal"),
    owner: id(row.owner, "owner"), capacity: positive(row.capacity, "crate capacity") };
}

function facility(raw: unknown): Facility {
  const row = fields(raw, ["owner", "bay", "maximumMass", "windows"], "bay");
  const windows = list(row.windows, 500, raw => {
    const value = fields(raw, ["from", "to"], "availability");
    return interval(value.from, value.to, "availability");
  }).sort(byTime);
  for (let i = 1; i < windows.length; i++) {
    if (windows[i - 1].to > windows[i].from) {
      throw new Error("bay has overlapping availability");
    }
  }
  return { owner: id(row.owner, "owner"), bay: id(row.bay, "bay"),
    maximumMass: positive(row.maximumMass, "maximum receiving mass"), windows };
}

function scale(raw: unknown): Scale {
  const row = fields(raw, ["scale", "maximumMass", "steps"], "scale");
  const steps = list(row.steps, 24, value => id(value, "weighing step"));
  if (steps.length === 0) {
    throw new Error("scale without designated steps");
  }
  unique(steps, value => value, "weighing step");
  return { scale: id(row.scale, "scale"), maximumMass: positive(row.maximumMass, "scale capacity"), steps };
}

export function catalog(raw: unknown): Catalog {
  const row = fields(raw, ["version", "edition", "loans", "crates", "facilities", "scale"], "loan catalog");
  if (row.version !== 1) {
    throw new Error("unsupported catalog version");
  }
  const loans = unique(list(row.loans, 1000, loan), item => item.book, "book");
  const crates = unique(list(row.crates, 3000, crate), item => item.crate, "crate");
  const facilities = unique(list(row.facilities, 250, facility), item => item.bay, "bay");
  const bench = row.scale === undefined ? undefined : scale(row.scale);
  const objectOwners = new Map<string, string>();
  for (const item of loans.values()) {
    for (const policy of item.pieces) {
      const owner = objectOwners.get(policy.object);
      if (owner && owner !== item.lender) {
        throw new Error("object assigned to different lending museums");
      }
      objectOwners.set(policy.object, item.lender);
      if (crates.get(policy.crate)?.owner !== item.lender) {
        throw new Error("catalog assigns an object to a crate outside the lending museum");
      }
    }
  }
  return { edition: id(row.edition, "edition"), loans, crates, facilities,
    ...(bench ? { scale: bench } : {}) };
}
