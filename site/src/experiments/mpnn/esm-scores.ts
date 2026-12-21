// Precomputed ESM-2 masked-marginal substitution scores
// (scripts/esm_masked_marginals.py) as wild-type-relative residue scores over
// ProteinMPNN's model positions. These are log-ratios (log P(substitution) -
// log P(wild type)) that do not sum to 1, so they are a @molgpu/table
// residueScores value (units "delta"), not a residueProfile.
import { PROTEIN_MPNN_ALPHABET, type ProteinMpnnInput } from "@molgpu/nn";
import {
  type ResidueScores,
  residueScores,
  type StructureData,
} from "@molgpu/table";
import fixture from "../../../assets/mpnn/1crn-esm-dms.json" with {
  type: "json",
};

/** An ESM masked-marginal scan and its display scale. */
export interface EsmScores {
  readonly scores: ResidueScores;
  readonly model: string;
  /** The largest |delta|, for a diverging ramp centred on the wild type. */
  readonly scale: number;
}

/**
 * Join the fixture's per-SEQRES-position scores to model positions through
 * `labelSeq`, checking each residue is the letter the scan scored. Returns null
 * unless every model position has a row, so the colouring lines up.
 */
export function esmScores(
  entry: string,
  data: StructureData,
  input: ProteinMpnnInput,
): EsmScores | null {
  if (fixture.entry !== entry) return null;
  const { residues } = data.topology;
  const alphabet = fixture.alphabet; // the 20 standard letters
  const a = alphabet.length;
  const values = new Float32Array(input.residues.length * a);
  const ok = [...input.residues].every((row, i) => {
    const at = residues.labelSeq[row] - 1;
    const scores = fixture.scores[at];
    // The structure's residue must be the letter the scan scored.
    if (
      !scores ||
      fixture.sequence[at] !== PROTEIN_MPNN_ALPHABET[input.sequence[i]]
    ) return false;
    scores.forEach((v, j) => values[i * a + j] = v);
    return true;
  });
  if (!ok) return null;
  const native = Uint8Array.from(
    input.residues,
    (_row, i) => alphabet.indexOf(PROTEIN_MPNN_ALPHABET[input.sequence[i]]),
  );
  let scale = 1e-6;
  for (const v of values) scale = Math.max(scale, Math.abs(v));
  return {
    scores: residueScores(data, {
      alphabet,
      residues: input.residues,
      native,
      values,
      units: "delta",
      provenance: "imported:esm2-masked-marginal",
    }),
    model: fixture.model,
    scale,
  };
}
