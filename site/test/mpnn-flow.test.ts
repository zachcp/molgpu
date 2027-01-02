import { assertAlmostEquals, assertEquals } from "@std/assert";
import {
  PROTEIN_MPNN_RBF_FEATURES,
  proteinMpnnGraph,
  type ProteinMpnnInput,
} from "@molgpu/nn";
import {
  neighborsOf,
  oneHot,
  type ResidueNeighborhood,
} from "../src/experiments/mpnn/flow.ts";

// Four residues on a line 3.8 Å apart, with N/C/O offset from each CA.
const input: ProteinMpnnInput = {
  backbone: Float32Array.from(
    [0, 1, 2, 3].flatMap((r) => {
      const x = 3.8 * r;
      return [x - 1.2, 0.5, 0, x, 0, 0, x + 1.3, 0.4, 0, x + 1.5, 1.6, 0];
    }),
  ),
  residueIndex: Int32Array.from([0, 1, 2, 3]),
  chain: Int32Array.from([0, 0, 0, 0]),
  sequence: Uint8Array.from([0, 20, 5, 0]),
  residues: Uint32Array.from([0, 1, 2, 3]),
};

// Residue i's neighbourhood slice, as run.ts reads it back from the GPU graph
// buffers (readRange): the K neighbour indices and the K × 400 RBF for one
// residue. Built here from the CPU graph so the slice holds the same values.
function slice(
  graph: ReturnType<typeof proteinMpnnGraph>,
  i: number,
): ResidueNeighborhood {
  const width = PROTEIN_MPNN_RBF_FEATURES;
  return {
    neighbors: graph.neighbors.slice(i * graph.k, (i + 1) * graph.k),
    rbf: graph.rbf.slice(i * graph.k * width, (i + 1) * graph.k * width),
  };
}

Deno.test("oneHot sets exactly the native letter of each residue", () => {
  const rows = oneHot(input.sequence);
  assertEquals(rows.length, 4 * 21);
  assertEquals([...rows.subarray(21, 42)].indexOf(1), 20);
  assertEquals(rows.reduce((a, b) => a + b, 0), 4);
});

Deno.test("neighborsOf lists a residue's edges nearest first with CA distances", () => {
  const graph = proteinMpnnGraph(input, 3);
  // Residue 1: itself, then residues 0 and 2 at 3.8 Å (ties keep index order).
  const near = neighborsOf(input, slice(graph, 1), 1);
  assertEquals(near.map((n) => [n.position, n.rank]), [[1, 0], [0, 1], [
    2,
    2,
  ]]);
  assertAlmostEquals(near[0].distance, 0, 1e-6);
  assertAlmostEquals(near[2].distance, 3.8, 1e-5);
  assertEquals(
    neighborsOf(input, slice(graph, 3), 3).map((n) => n.position),
    [3, 2, 1],
  );
});
