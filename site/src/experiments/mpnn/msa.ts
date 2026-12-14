// Precomputed MSA amino-acid frequencies (scripts/msa-profiles.ts) as a
// residue profile over ProteinMPNN's model positions.
import { PROTEIN_MPNN_ALPHABET, type ProteinMpnnInput } from "@molgpu/nn";
import {
  type ResidueProfile,
  residueProfile,
  type StructureData,
} from "@molgpu/table";
import fixture from "../../../assets/mpnn/msa-profiles.json" with {
  type: "json",
};

/** An MSA profile and the alignment it summarizes. */
export interface MsaProfile {
  readonly profile: ResidueProfile;
  /** Aligned UniRef sequences, summed over the structure's entities. */
  readonly sequences: number;
  /** Effective sequences after 80% identity weighting, per entity. */
  readonly neff: readonly number[];
}

/**
 * Join fixture rows to model positions through each protein chain's entity
 * and `labelSeq` (1-based SEQRES position). Returns null unless every model
 * position has a row, so the MSA strip lines up with the model's strips.
 */
export function msaProfile(
  entry: string,
  data: StructureData,
  input: ProteinMpnnInput,
): MsaProfile | null {
  const { residues, chains } = data.topology;
  const used = fixture.profiles.filter((p) => p.entry === entry);
  const a = PROTEIN_MPNN_ALPHABET.length;
  const values = new Float32Array(input.residues.length * a);
  const ok = used.length > 0 &&
    [...input.residues].every((row, i) => {
      const entity = chains.entityId?.[residues.chain[row]];
      const p = used.find((p) => p.entity === entity);
      const at = residues.labelSeq[row] - 1;
      const frequencies = p?.frequencies[at];
      // The structure's residue must be the query letter the MSA aligned.
      if (
        !p || !frequencies ||
        p.sequence[at] !== PROTEIN_MPNN_ALPHABET[input.sequence[i]]
      ) return false;
      // The fixture's 20 standard letters are ProteinMPNN's first 20; X stays 0.
      frequencies.forEach((count, j) =>
        values[i * a + j] = count / fixture.scale
      );
      return true;
    });
  if (!ok) return null;
  return {
    profile: residueProfile(data, {
      alphabet: PROTEIN_MPNN_ALPHABET,
      residues: input.residues,
      native: input.sequence,
      values,
      units: "probability",
      provenance: "imported:colabfold-uniref",
    }),
    sequences: used.reduce((n, p) => n + p.sequences, 0),
    neff: used.map((p) => p.neff),
  };
}
