// ProteinMPNN's graph features built on the GPU: the same kNN graph, RBF edge
// features and positional one-hot that `proteinMpnnGraph` (features.ts) builds
// on the CPU, so the forward pass can featurize without a CPU round-trip or
// the per-edge RBF upload. features.ts stays the reference; run-gpu.ts checks
// these kernels against it. Pairs and sizes come from features.ts, so the two
// builders cannot drift.
import { ENTRY_WGSL, PRELUDE_WGSL } from "../../ops/common.ts";
import type { GpuTensor, NnRuntime } from "../../runtime.ts";
import type { ProteinMpnnInput } from "./input.ts";
import {
  PROTEIN_MPNN_ATOM_PAIRS,
  PROTEIN_MPNN_NEIGHBORS,
  PROTEIN_MPNN_POSITIONS,
  PROTEIN_MPNN_RBF_FEATURES,
} from "./features.ts";

const RBF = PROTEIN_MPNN_RBF_FEATURES / PROTEIN_MPNN_ATOM_PAIRS.length; // 16
const MAX_RELATIVE = (PROTEIN_MPNN_POSITIONS - 2) / 2; // 32
const ATOM_NAMES = ["N", "CA", "C", "O", "CB"];
const CA = ATOM_NAMES.indexOf("CA");
// Slot-index pairs recovered from the feature-order names, so the GPU and CPU
// pair tables are the same list.
const PAIRS = PROTEIN_MPNN_ATOM_PAIRS.map((name) =>
  name.split("-").map((atom) => ATOM_NAMES.indexOf(atom))
);

/** ProteinMPNN graph features on the GPU; the compute path reads these buffers. */
export interface ProteinMpnnGpuGraph {
  readonly length: number;
  readonly k: number;
  /** [L, K] neighbour residue per edge, nearest first (u32). */
  readonly neighbors: GpuTensor;
  /** [L, K, 400] RBF features. */
  readonly rbf: GpuTensor;
  /** [L, K, 66] positional one-hot, ready for the edge embedding. */
  readonly onehot: GpuTensor;
}

// N, CA, C, O copied through; CB placed from N, CA, C as upstream does.
// params: a = L. in: backbone [L, 4, 3]. out: atoms [L, 5, 3].
const ATOMS_WGSL = /* wgsl */ `${PRELUDE_WGSL}
@group(0) @binding(1) var<storage, read> backbone: array<f32>;
@group(0) @binding(2) var<storage, read_write> atoms: array<f32>;
fn load(base: u32, slot: u32) -> vec3<f32> {
  let o = base + slot * 3u;
  return vec3<f32>(backbone[o], backbone[o + 1u], backbone[o + 2u]);
}
${ENTRY_WGSL} {
  let i = thread_index(g, n);
  if (i >= params.a) { return; }
  let bin = i * 12u;
  let bout = i * 15u;
  for (var j = 0u; j < 12u; j++) { atoms[bout + j] = backbone[bin + j]; }
  let pN = load(bin, 0u);
  let pCA = load(bin, 1u);
  let pC = load(bin, 2u);
  let b = pCA - pN;
  let c = pC - pCA;
  let a = cross(b, c);
  let cb = -0.58273431 * a + 0.56802827 * b - 0.54067466 * c + pCA;
  atoms[bout + 12u] = cb.x;
  atoms[bout + 13u] = cb.y;
  atoms[bout + 14u] = cb.z;
}
`;

// K nearest by CA distance, picked in (squared distance, index) order so ties
// break by index exactly as the CPU stable sort does. One thread per residue.
// params: a = L, b = K, c = CA slot. in: atoms [L, 5, 3]. out: neighbors [L, K].
const KNN_WGSL = /* wgsl */ `${PRELUDE_WGSL}
@group(0) @binding(1) var<storage, read> atoms: array<f32>;
@group(0) @binding(2) var<storage, read_write> neighbors: array<u32>;
fn ca(residue: u32, slot: u32) -> vec3<f32> {
  let o = residue * 15u + slot * 3u;
  return vec3<f32>(atoms[o], atoms[o + 1u], atoms[o + 2u]);
}
${ENTRY_WGSL} {
  let i = thread_index(g, n);
  if (i >= params.a) { return; }
  let pi = ca(i, params.c);
  var prevD = 0.0;
  var prevIdx = 0u;
  var started = false;
  for (var e = 0u; e < params.b; e++) {
    // No sentinel: the found flag guards every best comparison, so best
    // needs no initial value. A literal above f32 max is a shader-creation
    // error under Tint, which silently no-ops the kernel in browsers (naga
    // clamps it, so the Deno parity test did not catch it).
    var best = 0.0;
    var bestIdx = 0u;
    var found = false;
    for (var j = 0u; j < params.a; j++) {
      let d = pi - ca(j, params.c);
      let d2 = dot(d, d);
      let after = !started || d2 > prevD || (d2 == prevD && j > prevIdx);
      if (after && (!found || d2 < best || (d2 == best && j < bestIdx))) {
        best = d2;
        bestIdx = j;
        found = true;
      }
    }
    neighbors[i * params.b + e] = bestIdx;
    prevD = best;
    prevIdx = bestIdx;
    started = true;
  }
}
`;

// 16 Gaussian RBFs of 25 backbone atom-pair distances per edge, one thread per
// feature. params: a = L, b = K. in: atoms [L, 5, 3], neighbors [L, K].
// out: rbf [L, K, 400].
const RBF_WGSL = /* wgsl */ `${PRELUDE_WGSL}
@group(0) @binding(1) var<storage, read> atoms: array<f32>;
@group(0) @binding(2) var<storage, read> neighbors: array<u32>;
@group(0) @binding(3) var<storage, read_write> rbf: array<f32>;
const PAIRS = array<vec2<u32>, ${PAIRS.length}>(
  ${PAIRS.map(([s, t]) => `vec2<u32>(${s}u, ${t}u)`).join(", ")}
);
fn atom(residue: u32, slot: u32) -> vec3<f32> {
  let o = residue * 15u + slot * 3u;
  return vec3<f32>(atoms[o], atoms[o + 1u], atoms[o + 2u]);
}
${ENTRY_WGSL} {
  let idx = thread_index(g, n);
  let total = params.a * params.b * ${PROTEIN_MPNN_RBF_FEATURES}u;
  if (idx >= total) { return; }
  let edge = idx / ${PROTEIN_MPNN_RBF_FEATURES}u;
  let f = idx % ${PROTEIN_MPNN_RBF_FEATURES}u;
  let i = edge / params.b;
  let j = neighbors[edge];
  let pair = PAIRS[f / ${RBF}u];
  let r = f % ${RBF}u;
  let delta = atom(i, pair.x) - atom(j, pair.y);
  let dist = sqrt(dot(delta, delta) + 1e-6);
  let mu = 2.0 + f32(r) * (20.0 / ${RBF - 1}.0);
  let sigma = 20.0 / ${RBF}.0;
  let z = (dist - mu) / sigma;
  rbf[idx] = exp(-z * z);
}
`;

// Relative-position one-hot: class in 0..64 within a chain, 65 across chains.
// One thread per edge, each writing its 66-wide row. params: a = L, b = K,
// c = MAX_RELATIVE. in: chain [L], residueIndex [L], neighbors [L, K].
// out: onehot [L, K, 66].
const POSITIONAL_WGSL = /* wgsl */ `${PRELUDE_WGSL}
@group(0) @binding(1) var<storage, read> chain: array<u32>;
@group(0) @binding(2) var<storage, read> residueIndex: array<u32>;
@group(0) @binding(3) var<storage, read> neighbors: array<u32>;
@group(0) @binding(4) var<storage, read_write> onehot: array<f32>;
${ENTRY_WGSL} {
  let edge = thread_index(g, n);
  if (edge >= params.a * params.b) { return; }
  let i = edge / params.b;
  let j = neighbors[edge];
  let maxRel = i32(params.c);
  var cls = 2u * params.c + 1u;
  if (chain[i] == chain[j]) {
    let diff = bitcast<i32>(residueIndex[i]) - bitcast<i32>(residueIndex[j]) +
      maxRel;
    cls = u32(clamp(diff, 0, 2 * maxRel));
  }
  let positions = 2u * params.c + 2u;
  let base = edge * positions;
  for (var c = 0u; c < positions; c++) {
    onehot[base + c] = select(0.0, 1.0, c == cls);
  }
}
`;

/**
 * Build ProteinMPNN's neighbour graph, RBF edge features and positional
 * one-hot on `runtime`'s device, returning GPU tensors the encoder reads
 * directly. The result's buffers are owned by `runtime`; release them with the
 * encoding, as the CPU path's uploads are released.
 */
export function proteinMpnnGraphGpu(
  runtime: NnRuntime,
  input: ProteinMpnnInput,
  neighbors: number = PROTEIN_MPNN_NEIGHBORS,
): ProteinMpnnGpuGraph {
  const l = input.sequence.length;
  const k = Math.min(neighbors, l);
  const bits = (a: Int32Array) =>
    new Uint32Array(a.buffer, a.byteOffset, a.length);
  const backbone = runtime.upload(
    { shape: [l, 4, 3], data: input.backbone },
    "mpnn-backbone",
  );
  const chain = runtime.uploadIndex(
    { shape: [l], data: bits(input.chain) },
    "mpnn-chain",
  );
  const residueIndex = runtime.uploadIndex(
    { shape: [l], data: bits(input.residueIndex) },
    "mpnn-residue-index",
  );
  const atoms = runtime.kernel(
    "mpnn-atoms",
    ATOMS_WGSL,
    [l],
    [backbone],
    { shape: [l, 5, 3], label: "mpnn-atoms" },
    l,
  );
  const graph = runtime.kernel(
    "mpnn-knn",
    KNN_WGSL,
    [l, k, CA],
    [atoms],
    { shape: [l, k], dtype: "u32", label: "mpnn-neighbors" },
    l,
  );
  const rbf = runtime.kernel(
    "mpnn-rbf",
    RBF_WGSL,
    [l, k],
    [atoms, graph],
    { shape: [l, k, PROTEIN_MPNN_RBF_FEATURES], label: "mpnn-rbf" },
  );
  const onehot = runtime.kernel(
    "mpnn-positional",
    POSITIONAL_WGSL,
    [l, k, MAX_RELATIVE],
    [chain, residueIndex, graph],
    { shape: [l, k, PROTEIN_MPNN_POSITIONS], label: "mpnn-onehot" },
    l * k,
  );
  runtime.release(backbone, chain, residueIndex, atoms);
  return { length: l, k, neighbors: graph, rbf, onehot };
}
