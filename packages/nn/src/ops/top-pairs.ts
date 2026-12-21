// Top-k residue pairs per head for a stack of symmetric L x L matrices, ranked
// exactly like @molgpu/table's topResiduePairs: within each head the highest
// scored pairs i < j at least minSeparation positions apart, NaN skipped,
// descending with ties broken by sequence order (smaller i*L + j first). A fill
// dispatch marks every output slot empty; a rank dispatch ranks each pair
// against the others in its head and scatters the top k by rank, so the result
// is a compact [heads, k] list of flat pair indices i*L + j (the value is the
// stack entry at that index). The ordering is a strict total order, so ranks
// are unique and the scatter never collides. Matching topResiduePairs lets one
// CPU oracle check the whole stack at once.
import { ENTRY_WGSL, PRELUDE_WGSL } from "./common.ts";

/** The flat index a ranked slot holds when its head has fewer than k scored pairs. */
export const TOP_PAIRS_EMPTY = 0xffffffff;

/** Validate a [heads, L, L] stack and a positive k; return the [heads, k] output shape. */
export function topPairsShape(shape: readonly number[], k: number): number[] {
  if (shape.length !== 3 || shape[1] !== shape[2] || shape[1] < 2) {
    throw new Error("topPairs: expected a [heads, L, L] stack with L >= 2");
  }
  if (!Number.isInteger(k) || k < 1) {
    throw new Error("topPairs: expected a positive integer k");
  }
  return [shape[0], k];
}

// params: a = heads, b = L, c = k, d = minSeparation (clamped to >= 1 here too).
export const TOP_PAIRS_FILL_WGSL = /* wgsl */ `${PRELUDE_WGSL}
@group(0) @binding(1) var<storage, read_write> out: array<u32>;
${ENTRY_WGSL} {
  let t = thread_index(g, n);
  if (t >= params.a * params.c) { return; }
  out[t] = 0xffffffffu;
}
`;

export const TOP_PAIRS_WGSL = /* wgsl */ `${PRELUDE_WGSL}
@group(0) @binding(1) var<storage, read> stack: array<f32>;
@group(0) @binding(2) var<storage, read_write> out: array<u32>;
// Detect NaN by its IEEE-754 bits (exponent all ones, non-zero mantissa). The
// value test v != v is unreliable here: backends compile f32 comparisons with
// no-NaN assumptions, so an unscored NaN pair would slip through and be ranked.
fn is_nan(v: f32) -> bool {
  let bits = bitcast<u32>(v);
  return (bits & 0x7f800000u) == 0x7f800000u && (bits & 0x007fffffu) != 0u;
}
${ENTRY_WGSL} {
  let t = thread_index(g, n);
  let span = params.b;
  if (t >= params.a * span * span) { return; }
  let head = t / (span * span);
  let flat = t % (span * span);
  let i = flat / span;
  let j = flat % span;
  let sep = max(1u, params.d);
  // Only upper-triangle pairs at least sep apart carry a scored value.
  if (j < i + sep) { return; }
  let base = head * span * span;
  let value = stack[base + flat];
  if (is_nan(value)) { return; } // NaN marks an unscored pair
  // Rank = pairs in this head that sort before (i, j): a larger value, or an
  // equal value at an earlier sequence index. topResiduePairs sorts descending
  // and its stable sort keeps the earlier i*L + j on a tie, so this matches.
  var rank = 0u;
  for (var a = 0u; a < span; a = a + 1u) {
    for (var b = a + sep; b < span; b = b + 1u) {
      let other = stack[base + a * span + b];
      if (is_nan(other)) { continue; }
      if (other > value || (other == value && (a * span + b) < flat)) {
        rank = rank + 1u;
      }
    }
  }
  if (rank < params.c) { out[head * params.c + rank] = flat; }
}
`;
