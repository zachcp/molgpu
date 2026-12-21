// Per-residue substitution scores (L x A) keyed to structure residue rows.
import { isStructureIdentity } from "./structure.ts";
import type {
  AttributeColumnInput,
  AttributeProvenance,
  StructureData,
} from "./structure-types.ts";

/**
 * Units of a score matrix. `delta` is a wild-type-relative log-ratio
 * (log P(substitution) - log P(wild type)): exactly 0 at the wild-type letter,
 * positive where a substitution is favoured and negative where it is depleted,
 * as deep mutational scans and ESM masked-marginal scores give. `score` is any
 * finite value where larger means a more favoured substitution, with no fixed
 * zero.
 */
export type ResidueScoreUnits = "delta" | "score";

/** A signed score for every letter at each of a structure's residues. */
export interface ResidueScoresInput {
  /** One letter per column, in column order, such as "ACDEFGHIKLMNPQRSTVWY". */
  readonly alphabet: string;
  /** Structure residue row of each position; rows are distinct. */
  readonly residues: Uint32Array;
  /** Alphabet index of the wild-type (reference) letter at each position. */
  readonly native: Uint8Array;
  /** [positions, alphabet.length] row-major finite scores in `units`. */
  readonly values: Float32Array;
  readonly units: ResidueScoreUnits;
  /** Where the scores came from, such as `imported:dms` or `gpu:esm2-masked`. */
  readonly provenance: AttributeProvenance;
}

/** A validated score matrix for one structure topology. */
export interface ResidueScores extends ResidueScoresInput {
  readonly identity: StructureData["identity"];
}

const PROVENANCE =
  /^(user|(?:imported|computed|gpu):[A-Za-z0-9][A-Za-z0-9._-]*)$/;
const PREFIX = /^[a-z][a-z0-9-]*$/;
// fp32 storage of a delta whose wild-type entry is 0 by construction.
const ZERO_TOLERANCE = 1e-4;

const fail = (path: string, message: string): never => {
  throw new TypeError(`residueScores ${path}: ${message}`);
};

/**
 * Validate a score matrix against `data`'s topology. Positions name residue
 * rows directly; a sequence-indexed producer maps through `labelSeq` (SEQRES
 * numbering) of the entity's chains. `delta` scores must be exactly 0 at each
 * position's wild-type letter, the convention that makes them wild-type
 * relative; `score` scores need only be finite.
 */
export function residueScores(
  data: StructureData,
  input: ResidueScoresInput,
): ResidueScores {
  if (!isStructureIdentity(data.identity)) {
    fail("data", "expected a structure created by @molgpu/table");
  }
  const { alphabet, residues, native, values, units, provenance } = input;
  const letters = [...alphabet];
  if (
    letters.length < 2 || letters.length > 255 ||
    new Set(letters).size !== letters.length
  ) {
    fail("alphabet", "expected 2 to 255 distinct letters");
  }
  const a = letters.length;
  if (!PROVENANCE.test(provenance)) fail("provenance", "invalid provenance");
  if (units !== "delta" && units !== "score") {
    fail("units", "expected delta or score");
  }
  if (!(residues instanceof Uint32Array) || !residues.length) {
    fail("residues", "expected a non-empty Uint32Array");
  }
  const n = residues.length;
  if (!(native instanceof Uint8Array) || native.length !== n) {
    fail("native", `expected Uint8Array[${n}]`);
  }
  if (!(values instanceof Float32Array) || values.length !== n * a) {
    fail("values", `expected Float32Array[${n * a}]`);
  }
  const seen = new Set<number>();
  for (let i = 0; i < n; i++) {
    const row = residues[i];
    if (row >= data.topology.residues.count) {
      fail(`residues[${i}]`, "row outside the structure");
    }
    if (seen.has(row)) fail(`residues[${i}]`, `duplicate row ${row}`);
    seen.add(row);
    if (native[i] >= a) fail(`native[${i}]`, "index outside the alphabet");
    for (let j = 0; j < a; j++) {
      if (!Number.isFinite(values[i * a + j])) {
        fail(`values[${i * a + j}]`, "expected a finite number");
      }
    }
    if (
      units === "delta" && Math.abs(values[i * a + native[i]]) > ZERO_TOLERANCE
    ) {
      fail(`values row ${i}`, "delta must be 0 at the wild-type letter");
    }
  }
  return Object.freeze({
    identity: data.identity,
    alphabet,
    residues: residues.slice(),
    native: native.slice(),
    values: values.slice(),
    units,
    provenance,
  });
}

/**
 * Residue-domain columns for `withAttributes`, named `<prefix>:<column>`:
 * `covered` (code, 1 where the matrix has a position), `best` (the largest
 * score among a position's non-wild-type letters: the most favoured
 * substitution) and `s-<letter>` for each requested letter. Uncovered residues
 * read 0.
 */
export function residueScoreColumns(
  data: StructureData,
  scores: ResidueScores,
  prefix: string,
  options: { readonly letters?: string } = {},
): Record<string, AttributeColumnInput> {
  if (data.identity !== scores.identity) {
    fail("data", "scores belong to another structure topology");
  }
  if (!PREFIX.test(prefix)) fail("prefix", "expected a lower-case namespace");
  const letters = [...scores.alphabet];
  const a = letters.length;
  const count = data.topology.residues.count;
  const covered = new Uint8Array(count);
  const best = new Float32Array(count);
  const chosen = [...new Set(options.letters ?? "")].map((letter) => {
    const index = letters.indexOf(letter);
    if (index < 0) fail("letters", `${letter} is not in the alphabet`);
    return { letter, index, values: new Float32Array(count) };
  });
  scores.residues.forEach((row, i) => {
    const s = scores.values.subarray(i * a, i * a + a);
    let top = -Infinity;
    for (let j = 0; j < a; j++) {
      if (j !== scores.native[i] && s[j] > top) top = s[j];
    }
    covered[row] = 1;
    best[row] = Number.isFinite(top) ? top : 0;
    for (const c of chosen) c.values[row] = s[c.index];
  });
  const provenance = scores.provenance;
  const scalar = (values: Float32Array): AttributeColumnInput => ({
    domain: "residue",
    kind: "scalar",
    values,
    provenance,
  });
  return {
    [`${prefix}:covered`]: {
      domain: "residue",
      kind: "code",
      values: covered,
      provenance,
    },
    [`${prefix}:best`]: scalar(best),
    ...Object.fromEntries(
      chosen.map((c) => [`${prefix}:s-${c.letter}`, scalar(c.values)]),
    ),
  };
}
