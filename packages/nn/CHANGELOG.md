# Changelog

All notable changes to `@molgpu/nn` are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); see
[release procedure](https://github.com/zachcp/molgpu/blob/main/docs/RELEASING.md)
for the procedure.

## [Unreleased]

- Make `ProteinMpnn.encodeGpu` fully readback-free: it no longer reads the
  neighbour list and RBF back to the CPU. `decode` builds its visibility mask on
  the GPU from the neighbour buffer, so it needs no CPU neighbour list, and the
  encoding keeps the neighbour and RBF buffers for on-demand per-residue reads.
  `encodeGpu` is now synchronous. `ProteinMpnnEncoding` exposes `length`, `k`,
  `neighbors` and `rbf` instead of a CPU `graph`. Add `NnRuntime.readRange` to
  copy one contiguous tensor slice back to the CPU.

- Add `NnRuntime.topPairs`: GPU top-k residue pairs for a stack of symmetric
  `[heads, L, L]` matrices (such as per-head ESM-2 attention), returning
  `[heads, k]` flat pair indices ranked like `@molgpu/table`'s
  `topResiduePairs`, with `TOP_PAIRS_EMPTY` for unfilled ranks. One dispatch
  filters the whole stack; the GPU ranking is checked against `topResiduePairs`
  per head.

- Add GPU graph featurization: `proteinMpnnGraphGpu` and `ProteinMpnn.encodeGpu`
  build ProteinMPNN's kNN graph, RBF edge features and positional one-hot as
  WGSL kernels and run the forward pass from them, with no CPU featurization or
  per-edge RBF upload. The kNN kernel reproduces the CPU neighbour order index
  for index; the pass matches `encode` within f32. `NnRuntime.kernel` runs a
  custom WGSL kernel into one owned output tensor. Also export
  `PROTEIN_MPNN_POSITIONS` and `PROTEIN_MPNN_RBF_FEATURES`.

- `tileMeanAbs` CPU reference and `NnRuntime.tileMeanAbs` GPU snapshots reduce
  non-empty matrices to 32 × 32 mean-absolute-weight tiles. Aligned input
  windows support buffers above the storage binding limit; partial tiles use
  real cell counts. The local model view renders oversized float matrices from
  these compact grids, preserving original geometry and labeling summary hover
  values.
- `ModelLayout` with `layoutFromSteps` and `layoutFromNames`, and
  `readSafetensorsHeader` for reading a checkpoint's shapes without its data;
  `scripts/catalog_model_shapes.ts` catalogues layouts from Hugging Face.
- `layoutFromNames` collapses mixture-of-experts copies (`LayoutMatrix.count`),
  drops quantization scales and unpacks FP4 shapes (`LayoutMatrix.dtype`).
- `{ collapseCopies: false }` retains exact tensor names for value-backed
  layouts. Local checkpoint views preserve FP4 metadata in header-only mode; the
  catalog reader requires partial responses and reuses the length prefix.
- Layout documentation and the model view distinguish name-derived grouping from
  traced first-use order, and checkpoint row/column axes from input/output
  roles. Matrix dimensions and data are not transposed.
- New package: CPU reference ops (exact GELU, linear, LayerNorm, row gather,
  masked neighbour sum, log-softmax), a safetensors reader, and `NnRuntime`, a
  raw-WebGPU runtime on a caller-supplied device whose tensor buffers can be
  bound by a renderer.
- `ProteinMpnnTrace` records a ProteinMPNN forward pass step by step, and
  `NnRuntime.copy` copies a tensor in dispatch order.
- `ProteinMpnn.layers` counts encoder and decoder layers from the checkpoint
  instead of assuming three.
- `PROTEIN_MPNN_ATOM_PAIRS` names the atom pair behind each block of 16 RBF edge
  features.
