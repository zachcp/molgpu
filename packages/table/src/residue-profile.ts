// Per-residue letter distributions (L x A) keyed to structure residue rows.
import { isStructureIdentity } from "./structure.ts";
import type {
  AttributeColumnInput,
  AttributeProvenance,
  StructureData,
} from "./structure-types.ts";

/** Units a profile's input values are given in. */
export type ResidueProfileUnits = "probability" | "log-probability";

/** A distribution over `alphabet` at each of a structure's residues. */
export interface ResidueProfileInput {
  /** One letter per column, in column order, such as "ACDEFGHIKLMNPQRSTVWY". */
  readonly alphabet: string;
  /** Structure residue row of each position; rows are distinct. */
  readonly residues: Uint32Array;
  /** Alphabet index of the reference letter at each position (the native or query residue). */
  readonly native: Uint8Array;
  /** [positions, alphabet.length] row-major values in `units`; each row is one distribution. */
  readonly values: Float32Array;
  readonly units: ResidueProfileUnits;
  /** Where the distributions came from, such as `imported:colabfold-uniref` or `gpu:proteinmpnn`. */
  readonly provenance: AttributeProvenance;
}

/** A validated profile for one structure topology. `probabilities` replaces `values`. */
export interface ResidueProfile {
  readonly identity: StructureData["identity"];
  readonly alphabet: string;
  readonly residues: Uint32Array;
  readonly native: Uint8Array;
  /** [positions, alphabet.length] probabilities; each row sums to 1. */
  readonly probabilities: Float32Array;
  readonly provenance: AttributeProvenance;
}

const PROVENANCE =
  /^(user|(?:imported|computed|gpu):[A-Za-z0-9][A-Za-z0-9._-]*)$/;
const PREFIX = /^[a-z][a-z0-9-]*$/;
// Float32 exp of a log-softmax over 21 letters sums to 1 within about 1e-6.
const SUM_TOLERANCE = 1e-3;

const fail = (path: string, message: string): never => {
  throw new TypeError(`residueProfile ${path}: ${message}`);
};

/**
 * Validate a profile against `data`'s topology and convert it to
 * probabilities. Positions name residue rows directly; a producer indexed by
 * sequence maps through `labelSeq` (SEQRES numbering) of the entity's chains.
 */
export function residueProfile(
  data: StructureData,
  input: ResidueProfileInput,
): ResidueProfile {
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
  if (units !== "probability" && units !== "log-probability") {
    fail("units", "expected probability or log-probability");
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
  }
  const probabilities = new Float32Array(n * a);
  for (let i = 0; i < n; i++) {
    let sum = 0;
    for (let j = 0; j < a; j++) {
      const v = values[i * a + j];
      const p = units === "log-probability" ? Math.exp(v) : v;
      if (Number.isNaN(v) || !(p >= 0 && p <= 1)) {
        fail(`values[${i * a + j}]`, `expected a ${units}`);
      }
      probabilities[i * a + j] = p;
      sum += p;
    }
    if (Math.abs(sum - 1) > SUM_TOLERANCE) {
      fail(`values row ${i}`, `probabilities sum to ${sum}, expected 1`);
    }
  }
  return Object.freeze({
    identity: data.identity,
    alphabet,
    residues: residues.slice(),
    native: native.slice(),
    probabilities,
    provenance,
  });
}

/**
 * Residue-domain columns for `withAttributes`, named `<prefix>:<column>`:
 * `covered` (code, 1 where the profile has a position), `entropy` (Shannon
 * entropy divided by ln(alphabet size): 0 for a single letter, 1 for
 * uniform), `native` (probability of the reference letter) and `p-<letter>`
 * for each requested letter. Uncovered residues read 0.
 */
export function residueProfileColumns(
  data: StructureData,
  profile: ResidueProfile,
  prefix: string,
  options: { readonly letters?: string } = {},
): Record<string, AttributeColumnInput> {
  if (data.identity !== profile.identity) {
    fail("data", "profile belongs to another structure topology");
  }
  if (!PREFIX.test(prefix)) fail("prefix", "expected a lower-case namespace");
  const letters = [...profile.alphabet];
  const a = letters.length;
  const count = data.topology.residues.count;
  const covered = new Uint8Array(count);
  const entropy = new Float32Array(count);
  const native = new Float32Array(count);
  const chosen = [...new Set(options.letters ?? "")].map((letter) => {
    const index = letters.indexOf(letter);
    if (index < 0) fail("letters", `${letter} is not in the alphabet`);
    return { letter, index, values: new Float32Array(count) };
  });
  const scale = 1 / Math.log(a);
  profile.residues.forEach((row, i) => {
    const p = profile.probabilities.subarray(i * a, i * a + a);
    let h = 0;
    for (const q of p) if (q > 0) h -= q * Math.log(q);
    covered[row] = 1;
    entropy[row] = Math.min(1, h * scale);
    native[row] = p[profile.native[i]];
    for (const c of chosen) c.values[row] = p[c.index];
  });
  const provenance = profile.provenance;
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
    [`${prefix}:entropy`]: scalar(entropy),
    [`${prefix}:native`]: scalar(native),
    ...Object.fromEntries(
      chosen.map((c) => [`${prefix}:p-${c.letter}`, scalar(c.values)]),
    ),
  };
}
