// Renderer-free data for the left-to-right flow panels: what each column of
// the encoder and sequence flows shows for a structure and a hovered residue.
import { PROTEIN_MPNN_ALPHABET, type ProteinMpnnInput } from "@molgpu/nn";

/**
 * One residue's neighbour slice, read back from the GPU graph buffers on demand
 * (run.ts `loadNeighborhood`), so the hovered-residue views never materialize
 * the whole L × K × 400 graph on the CPU.
 */
export interface ResidueNeighborhood {
  /** The K neighbour model positions, nearest first. */
  readonly neighbors: Uint32Array;
  /** [K, 400] RBF edge features for this residue, row-major. */
  readonly rbf: Float32Array;
}

/** [L, 21] one-hot rows of a sequence of alphabet indices. */
export function oneHot(sequence: Uint8Array): Float32Array {
  const letters = PROTEIN_MPNN_ALPHABET.length;
  const out = new Float32Array(sequence.length * letters);
  sequence.forEach((a, i) => {
    if (a >= letters) throw new Error(`oneHot: letter ${a} at ${i}`);
    out[i * letters + a] = 1;
  });
  return out;
}

/** One edge of the model's neighbour graph, seen from residue i. */
export interface Neighbor {
  /** Model position of the neighbour. */
  readonly position: number;
  /** 0 for the nearest (residue i itself), up to K - 1. */
  readonly rank: number;
  /** CA–CA distance in Å. */
  readonly distance: number;
}

/**
 * Residue i's K neighbours, nearest first, as the encoder sees them, from its
 * on-demand neighbourhood slice. CA distances come from the CPU backbone, so
 * no distances are read back from the GPU.
 */
export function neighborsOf(
  input: ProteinMpnnInput,
  neighborhood: ResidueNeighborhood,
  i: number,
): Neighbor[] {
  const ca = (r: number, d: number) => input.backbone[12 * r + 3 + d];
  return Array.from(neighborhood.neighbors).map((position, rank) => ({
    position,
    rank,
    distance: Math.hypot(
      ca(i, 0) - ca(position, 0),
      ca(i, 1) - ca(position, 1),
      ca(i, 2) - ca(position, 2),
    ),
  }));
}
