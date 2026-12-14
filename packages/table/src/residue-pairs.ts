// Pairwise residue statistics (L x L) keyed to structure residue rows.
import { isStructureIdentity } from "./structure.ts";
import type {
  AttributeColumnInput,
  AttributeProvenance,
  StructureData,
} from "./structure-types.ts";

/**
 * Units of a pair matrix: `probability` lies in [0, 1] (such as a predicted
 * contact probability); `score` is any finite value where larger means a
 * stronger pair (such as an APC-corrected coupling or attention weight).
 */
export type ResiduePairUnits = "probability" | "score";

/** A symmetric matrix over residue positions, in sequence order. */
export interface ResiduePairsInput {
  /** Structure residue row of each position, in sequence order; rows are distinct. */
  readonly residues: Uint32Array;
  /** [positions, positions] row-major, symmetric; NaN marks an unscored pair. */
  readonly values: Float32Array;
  readonly units: ResiduePairUnits;
  /** Where the matrix came from, such as `imported:pdnet` or `computed:mfdca`. */
  readonly provenance: AttributeProvenance;
}

/** A validated pair matrix for one structure topology. */
export interface ResiduePairs extends ResiduePairsInput {
  readonly identity: StructureData["identity"];
}

/** One ranked pair: positions `i < j`, their residue rows and the value. */
export interface ResiduePair {
  readonly i: number;
  readonly j: number;
  readonly a: number;
  readonly b: number;
  readonly value: number;
}

const PROVENANCE =
  /^(user|(?:imported|computed|gpu):[A-Za-z0-9][A-Za-z0-9._-]*)$/;
const PREFIX = /^[a-z][a-z0-9-]*$/;

const fail = (path: string, message: string): never => {
  throw new TypeError(`residuePairs ${path}: ${message}`);
};

/**
 * Validate a pair matrix against `data`'s topology. Positions name residue
 * rows directly; a sequence-indexed source joins through `labelSeq`.
 * Separation between two positions counts positions, so list a chain's
 * residues in sequence order.
 */
export function residuePairs(
  data: StructureData,
  input: ResiduePairsInput,
): ResiduePairs {
  if (!isStructureIdentity(data.identity)) {
    fail("data", "expected a structure created by @molgpu/table");
  }
  const { residues, values, units, provenance } = input;
  if (!PROVENANCE.test(provenance)) fail("provenance", "invalid provenance");
  if (units !== "probability" && units !== "score") {
    fail("units", "expected probability or score");
  }
  if (!(residues instanceof Uint32Array) || residues.length < 2) {
    fail("residues", "expected a Uint32Array of two or more rows");
  }
  const n = residues.length;
  if (!(values instanceof Float32Array) || values.length !== n * n) {
    fail("values", `expected Float32Array[${n * n}]`);
  }
  const seen = new Set<number>();
  residues.forEach((row, i) => {
    if (row >= data.topology.residues.count) {
      fail(`residues[${i}]`, "row outside the structure");
    }
    if (seen.has(row)) fail(`residues[${i}]`, `duplicate row ${row}`);
    seen.add(row);
  });
  for (let i = 0; i < n; i++) {
    for (let j = i; j < n; j++) {
      const v = values[i * n + j], w = values[j * n + i];
      if (!(v === w || (Number.isNaN(v) && Number.isNaN(w)))) {
        fail(`values[${i * n + j}]`, `not symmetric with [${j * n + i}]`);
      }
      if (
        !Number.isNaN(v) &&
        (units === "probability" ? !(v >= 0 && v <= 1) : !Number.isFinite(v))
      ) {
        fail(`values[${i * n + j}]`, `expected a ${units} or NaN`);
      }
    }
  }
  return Object.freeze({
    identity: data.identity,
    residues: residues.slice(),
    values: values.slice(),
    units,
    provenance,
  });
}

/**
 * The `count` highest-valued scored pairs at least `minSeparation` positions
 * apart (default 1), highest first; ties keep sequence order.
 */
export function topResiduePairs(
  pairs: ResiduePairs,
  count: number,
  options: { readonly minSeparation?: number } = {},
): ResiduePair[] {
  const { minSeparation = 1 } = options;
  const { residues, values } = pairs;
  const n = residues.length;
  const out: ResiduePair[] = [];
  for (let i = 0; i < n; i++) {
    for (let j = i + Math.max(1, minSeparation); j < n; j++) {
      const value = values[i * n + j];
      if (!Number.isNaN(value)) {
        out.push({ i, j, a: residues[i], b: residues[j], value });
      }
    }
  }
  // Array sort is stable, so equal values keep (i, j) order.
  return out.sort((x, y) => y.value - x.value).slice(0, Math.max(0, count));
}

/**
 * Residue-domain columns for `withAttributes`, named `<prefix>:<column>`:
 * `covered` (code, 1 where the matrix has a position), `max` (the largest
 * scored value in the residue's row at `minSeparation` or more) and, with
 * `query` (a residue row the matrix covers), `query` (each residue's value
 * paired with it). Uncovered or unscored residues read 0.
 */
export function residuePairColumns(
  data: StructureData,
  pairs: ResiduePairs,
  prefix: string,
  options: { readonly query?: number; readonly minSeparation?: number } = {},
): Record<string, AttributeColumnInput> {
  if (data.identity !== pairs.identity) {
    fail("data", "pairs belong to another structure topology");
  }
  if (!PREFIX.test(prefix)) fail("prefix", "expected a lower-case namespace");
  const { query, minSeparation = 1 } = options;
  const { residues, values, provenance } = pairs;
  const n = residues.length;
  const q = query === undefined ? -1 : residues.indexOf(query);
  if (query !== undefined && q < 0) {
    fail("query", `residue row ${query} is not in the matrix`);
  }
  const count = data.topology.residues.count;
  const covered = new Uint8Array(count);
  const max = new Float32Array(count);
  const paired = new Float32Array(count);
  for (let i = 0; i < n; i++) {
    let best = -Infinity;
    for (let j = 0; j < n; j++) {
      const v = values[i * n + j];
      if (Math.abs(i - j) >= Math.max(1, minSeparation) && v > best) best = v;
    }
    covered[residues[i]] = 1;
    max[residues[i]] = Number.isFinite(best) ? best : 0;
    const v = q < 0 ? NaN : values[q * n + i];
    paired[residues[i]] = Number.isNaN(v) ? 0 : v;
  }
  const scalar = (v: Float32Array): AttributeColumnInput => ({
    domain: "residue",
    kind: "scalar",
    values: v,
    provenance,
  });
  return {
    [`${prefix}:covered`]: {
      domain: "residue",
      kind: "code",
      values: covered,
      provenance,
    },
    [`${prefix}:max`]: scalar(max),
    ...(q < 0 ? {} : { [`${prefix}:query`]: scalar(paired) }),
  };
}
