// Runs ProteinMPNN with @molgpu/nn on the page's GPUDevice and keeps every
// tensor the views draw (weights, encoder layers, log-probabilities and the
// recorded forward pass) alive on the GPU until the runtime is destroyed.
import {
  type GpuTensor,
  layoutFromSteps,
  type ModelLayout,
  NnRuntime,
  parseSafetensors,
  PROTEIN_MPNN_ALPHABET,
  ProteinMpnn,
  type ProteinMpnnEncoding,
  type ProteinMpnnInput,
  proteinMpnnInput,
  ProteinMpnnTrace,
  type Tensor,
} from "@molgpu/nn";
import {
  type ResidueProfile,
  residueProfile,
  residueProfileColumns,
  residueScoreColumns,
  type StructureData,
  withAttributes,
} from "@molgpu/table";
import { oneHot, type ResidueNeighborhood } from "./flow.ts";
import { type MsaProfile, msaProfile } from "./msa.ts";
import { type EsmScores, esmScores } from "./esm-scores.ts";

/** The letters an ESM masked-marginal scan scores: the 20 standard amino acids. */
const DMS_LETTERS = PROTEIN_MPNN_ALPHABET.slice(0, 20);

/** A GPU matrix a heatmap can bind, with its display scale. */
export interface MatrixView {
  readonly label: string;
  /** Checkpoint tensor name; absent for matrices derived from weights. */
  readonly name?: string;
  readonly tensor: GpuTensor;
  /** CPU copy of the values, for readouts. */
  readonly values: Float32Array;
  /** Largest |value|, for the diverging palette. */
  readonly scale: number;
}

/** One [L, 21] distribution per model position: a GPU strip of log-probabilities and its profile. */
export interface Decoded {
  readonly tensor: GpuTensor;
  readonly profile: ResidueProfile;
}

export interface MpnnRun {
  readonly runtime: NnRuntime;
  readonly input: ProteinMpnnInput;
  readonly encoding: ProteinMpnnEncoding;
  /** Decoder with no sequence: P(aa | backbone). */
  readonly structureOnly: Decoded;
  /** Decoder seeing every other native residue: P(aa | backbone, rest of sequence). */
  readonly conditional: Decoded;
  /** Precomputed MSA frequencies at every model position, when the fixture covers the structure. */
  readonly msa: (Decoded & MsaProfile) | null;
  /** Precomputed ESM-2 masked-marginal substitution scores, when the fixture covers the structure. */
  readonly esm: EsmScores | null;
  /**
   * The structure with each profile's residue columns (residueProfileColumns):
   * `mpnn:*` structure-only, `mpnn-conditional:*` conditional and `msa:*`, plus
   * the ESM scan's `esm:s-<letter>` columns (residueScoreColumns) when present.
   */
  readonly profiled: StructureData;
  /** Matrices in forward order, as the traced pass read them. */
  readonly layout: ModelLayout;
  /** Every 2-D checkpoint weight in forward order, after amino-acid similarity maps derived on the GPU. */
  readonly matrices: readonly MatrixView[];
  /** The conditional forward pass (encode, then decode seeing the native sequence), step by step. */
  readonly trace: ProteinMpnnTrace;
  /** [L, 21] one-hot native sequence on the GPU, the decoder's sequence input. */
  readonly oneHot: GpuTensor;
  /** CPU copy of each trace step's [L, C] values. */
  readonly traceValues: readonly Float32Array[];
  /** Display scale per trace step: the 98th percentile of |value|. */
  readonly traceScales: readonly number[];
  /** Model position of each structure residue row, or -1. */
  readonly position: Int32Array;
  /** Fraction of positions whose structure-only argmax is the native residue. */
  readonly recovery: number;
  readonly milliseconds: number;
  /**
   * Residue i's cached neighbourhood, or null until `loadNeighborhood(i)`
   * resolves. The hovered-residue views read the K neighbours and K × 400 RBF
   * for one residue from the GPU on demand, never the whole graph.
   */
  neighborhood(i: number): ResidueNeighborhood | null;
  /** Read residue i's neighbour and RBF slices from the GPU and cache them. */
  loadNeighborhood(i: number): Promise<ResidueNeighborhood>;
}

const maxAbs = (values: ArrayLike<number>) => {
  let max = 0;
  for (let i = 0; i < values.length; i++) {
    max = Math.max(max, Math.abs(values[i]));
  }
  return max || 1;
};

/** Display titles of the trace's stages. */
export const STAGE_TITLES = {
  features: "Edge features",
  encoder: "Encoder",
  sequence: "Sequence",
  decoder: "Decoder",
  output: "Output",
} as const;

let weights: Promise<Map<string, Tensor>> | null = null;
const loadWeights = (url: string) =>
  weights ??= fetch(url).then(async (response) => {
    if (!response.ok) throw new Error(`weights: HTTP ${response.status}`);
    return parseSafetensors(new Uint8Array(await response.arrayBuffer()));
  });

export async function runProteinMpnn(
  device: GPUDevice,
  data: StructureData,
  weightsUrl: string,
  entry: string,
): Promise<MpnnRun> {
  const cpuWeights = await loadWeights(weightsUrl);
  const started = performance.now();
  const runtime = new NnRuntime(device);
  try {
    const gpuWeights = runtime.uploadWeights(cpuWeights);
    const model = new ProteinMpnn(runtime, gpuWeights);
    const input = proteinMpnnInput(data);
    if (input.sequence.length < 2) {
      throw new Error("ProteinMPNN needs at least two protein residues");
    }
    const trace = new ProteinMpnnTrace(runtime);
    // Featurize on the GPU: kNN, RBF and positional one-hot build as WGSL
    // kernels and feed the encoder with no per-edge RBF upload (molgpu-sept-8ph).
    const encoding = model.encodeGpu(input, { trace });
    const decode = async (visible: "none" | "all-but-self") => {
      // Only the conditional decode is recorded, so the trace is one full pass.
      const tensor = model.decode(encoding, visible, input.sequence, {
        trace: visible === "all-but-self" ? trace : undefined,
      });
      return {
        tensor,
        profile: residueProfile(data, {
          alphabet: PROTEIN_MPNN_ALPHABET,
          residues: input.residues,
          native: input.sequence,
          values: await runtime.read(tensor) as Float32Array,
          units: "log-probability",
          provenance: "gpu:proteinmpnn-v_48_020",
        }),
      };
    };
    const structureOnly = await decode("none");
    const conditional = await decode("all-but-self");
    const esm = esmScores(entry, data, input);
    const found = msaProfile(entry, data, input);
    // Log-probabilities, as the heatmap's probability palette reads them.
    const msa = found && {
      ...found,
      tensor: runtime.upload(
        {
          shape: [input.sequence.length, PROTEIN_MPNN_ALPHABET.length],
          data: found.profile.probabilities.map((p) =>
            Math.log(Math.max(p, 1e-12))
          ),
        },
        "msa",
      ),
    };

    const traceValues = await trace.read();
    const traceScales = traceValues.map((values) => {
      const sorted = Float32Array.from(values, Math.abs).sort();
      return sorted[Math.floor(0.98 * (sorted.length - 1))] || 1;
    });

    // safetensors stores names alphabetically; the trace gives forward order.
    const layout = layoutFromSteps(
      trace.steps,
      cpuWeights,
      (stage, layer) => {
        const title = STAGE_TITLES[stage as keyof typeof STAGE_TITLES];
        return layer >= 0 ? `${title} ${layer + 1}` : title;
      },
    );
    const matrices: MatrixView[] = [];
    for (const { name } of layout.stages.flatMap((s) => s.matrices)) {
      const weight = cpuWeights.get(name)!;
      matrices.push({
        label: `${name} [${weight.shape.join(" × ")}]`,
        name,
        tensor: gpuWeights.get(name)!,
        values: weight.data,
        scale: maxAbs(weight.data),
      });
    }
    // Amino-acid similarity, computed by the runtime from the same buffers.
    for (
      const [name, label] of [
        ["W_s.weight", "W_s · W_sᵀ: input embedding similarity [21 × 21]"],
        [
          "W_out.weight",
          "W_out · W_outᵀ: output projection similarity [21 × 21]",
        ],
      ]
    ) {
      const w = gpuWeights.get(name)!;
      const gram = runtime.linear(w, w);
      const values = await runtime.read(gram) as Float32Array;
      matrices.unshift({ label, tensor: gram, values, scale: maxAbs(values) });
    }

    const position = new Int32Array(data.topology.residues.count).fill(-1);
    input.residues.forEach((row, i) => position[row] = i);
    let native = 0;
    const l = input.sequence.length, a = PROTEIN_MPNN_ALPHABET.length;
    for (let i = 0; i < l; i++) {
      const row = structureOnly.profile.probabilities.subarray(
        i * a,
        i * a + a,
      );
      if (row.indexOf(Math.max(...row)) === input.sequence[i]) native++;
    }

    // Hovered-residue neighbourhoods, read from the GPU graph buffers on
    // demand: K neighbour indices and one residue's K × 400 RBF slice, cached
    // and deduplicated per residue, so no full L × K × 400 round-trip happens.
    const { k } = encoding;
    const rbfWidth = encoding.rbf.shape[2];
    const neighborhoods = new Map<number, ResidueNeighborhood>();
    const pending = new Map<number, Promise<ResidueNeighborhood>>();
    const loadNeighborhood = (i: number): Promise<ResidueNeighborhood> => {
      const cached = neighborhoods.get(i);
      if (cached) return Promise.resolve(cached);
      let inflight = pending.get(i);
      if (!inflight) {
        inflight = (async () => {
          const [neighbors, rbf] = await Promise.all([
            runtime.readRange(encoding.neighbors, i * k, k),
            runtime.readRange(encoding.rbf, i * k * rbfWidth, k * rbfWidth),
          ]);
          const hood: ResidueNeighborhood = {
            neighbors: neighbors as Uint32Array,
            rbf: rbf as Float32Array,
          };
          neighborhoods.set(i, hood);
          pending.delete(i);
          return hood;
        })();
        pending.set(i, inflight);
      }
      return inflight;
    };

    return {
      runtime,
      input,
      encoding,
      structureOnly,
      conditional,
      msa,
      esm,
      profiled: withAttributes(data, {
        ...residueProfileColumns(data, structureOnly.profile, "mpnn"),
        ...residueProfileColumns(data, conditional.profile, "mpnn-conditional"),
        ...(msa ? residueProfileColumns(data, msa.profile, "msa") : {}),
        ...(esm
          ? residueScoreColumns(data, esm.scores, "esm", {
            letters: DMS_LETTERS,
          })
          : {}),
      }),
      layout,
      matrices,
      trace,
      oneHot: runtime.upload(
        {
          shape: [input.sequence.length, PROTEIN_MPNN_ALPHABET.length],
          data: oneHot(input.sequence),
        },
        "one-hot",
      ),
      traceValues,
      traceScales,
      position,
      recovery: native / l,
      milliseconds: performance.now() - started,
      neighborhood: (i: number) => neighborhoods.get(i) ?? null,
      loadNeighborhood,
    };
  } catch (error) {
    runtime.destroy();
    throw error;
  }
}
