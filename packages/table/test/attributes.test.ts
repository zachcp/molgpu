import {
  assertEquals,
  assertNotStrictEquals,
  assertStrictEquals,
  assertThrows,
} from "@std/assert";
import {
  ATTRIBUTE_DOMAINS,
  attributeColumn,
  attributeNames,
  createStructure,
  residuePairColumns,
  residuePairs,
  residueProfile,
  residueProfileColumns,
  residueScoreColumns,
  residueScores,
  topResiduePairs,
  withAttributes,
  withPositions,
} from "../src/index.ts";
import { fixture } from "./fixture.ts";

Deno.test("derived attributes preserve topology and own caller values", () => {
  const root = createStructure(fixture());
  const values = Float32Array.from(
    { length: root.topology.atoms.count },
    (_, i) => i / 2,
  );
  const a = withAttributes(root, {
    "user:score": {
      domain: "atom",
      kind: "scalar",
      values,
      provenance: "user",
    },
  });
  values[0] = 99;
  assertEquals(attributeColumn(a, "user:score")?.values[0], 0);
  assertStrictEquals(a.identity, root.identity);
  assertStrictEquals(a.topology, root.topology);
  assertStrictEquals(a.positions, root.positions);
  assertStrictEquals(a.revision.topology, root.revision.topology);
  assertStrictEquals(a.revision.positions, root.revision.positions);
  assertNotStrictEquals(a.revision.attributes, root.revision.attributes);
  assertEquals(attributeColumn(a, "user:score")?.provenance, "user");
  assertEquals(attributeNames(a).includes("user:score"), true);

  const b = withAttributes(a, {
    partialCharge: {
      domain: "atom",
      kind: "scalar",
      provenance: "computed:test",
      values: new Float32Array(root.topology.atoms.count),
    },
  });
  assertStrictEquals(
    attributeColumn(a, "user:score"),
    attributeColumn(b, "user:score"),
  );
  const moved = withPositions(b, b.positions.slice());
  assertStrictEquals(moved.attributes, b.attributes);
  assertNotStrictEquals(moved.revision.positions, b.revision.positions);
  const removed = withAttributes(b, { "user:score": null });
  assertEquals(attributeColumn(removed, "user:score"), undefined);
  assertEquals(attributeColumn(b, "user:score")?.values[1], .5);
});

Deno.test("built-in attribute views are stable and formal charge can be overridden", () => {
  const root = createStructure(fixture());
  assertStrictEquals(
    attributeColumn(root, "atomChain"),
    attributeColumn(root, "atomChain"),
  );
  assertEquals(attributeColumn(root, "atomChain")?.domain, "atom");
  assertEquals(attributeColumn(root, "toString"), undefined);
  const charged = withAttributes(root, {
    formalCharge: {
      domain: "atom",
      kind: "code",
      provenance: "imported:pqr",
      values: new Int8Array(root.topology.atoms.count).fill(-1),
    },
  });
  assertEquals(attributeColumn(charged, "formalCharge")?.values[0], -1);
});

Deno.test("resolved attribute columns use the shared domain registry", () => {
  const root = createStructure(fixture());
  const data = withAttributes(root, {
    formalCharge: {
      domain: "atom",
      kind: "code",
      provenance: "user",
      values: new Int8Array(root.topology.atoms.count),
    },
    partialCharge: {
      domain: "atom",
      kind: "scalar",
      provenance: "user",
      values: new Float32Array(root.topology.atoms.count),
    },
    ssCode: {
      domain: "residue",
      kind: "code",
      provenance: "user",
      values: new Uint8Array(root.topology.residues.count),
    },
  });
  for (const [name, domain] of Object.entries(ATTRIBUTE_DOMAINS)) {
    const column = attributeColumn(data, name);
    if (column) assertEquals(column.domain, domain, name);
  }
});

Deno.test("attribute validation rejects invalid names, types, lengths and provenance", () => {
  const root = createStructure(fixture());
  const good = {
    domain: "atom",
    kind: "scalar",
    provenance: "user",
    values: new Float32Array(root.topology.atoms.count),
  } as const;
  assertThrows(
    () => withAttributes(root, { element: good }),
    TypeError,
    "namespaced",
  );
  assertThrows(
    () => withAttributes(root, { "user score": good }),
    TypeError,
    "namespaced",
  );
  assertThrows(
    () =>
      withAttributes(root, {
        partialCharge: {
          ...good,
          values: new Int8Array(root.topology.atoms.count),
        },
      }),
    TypeError,
    "Float32Array",
  );
  assertThrows(
    () =>
      withAttributes(root, {
        "user:score": { ...good, values: new Float32Array(1) },
      }),
    TypeError,
    "typed array",
  );
  assertThrows(
    () =>
      withAttributes(root, {
        "user:score": { ...good, provenance: "imported:" as "user" },
      }),
    TypeError,
    "provenance",
  );
  assertThrows(
    () =>
      withAttributes(root, {
        "user:score": {
          ...good,
          values: new Float32Array(root.topology.atoms.count).fill(NaN),
        },
      }),
    TypeError,
    "finite",
  );
});

Deno.test("residue profiles become residue columns at their own rows", () => {
  const root = createStructure(fixture());
  // Positions list residue 2 before residue 0; residues 1 and 3 are uncovered.
  const input = {
    alphabet: "ABC",
    residues: Uint32Array.of(2, 0),
    native: Uint8Array.of(1, 2),
    values: Float32Array.from(
      [0.5, 0.25, 0.25, 0, 1, 0],
      (p) => Math.log(p),
    ),
    units: "log-probability",
    provenance: "imported:test-msa",
  } as const;
  const profile = residueProfile(root, input);
  const data = withAttributes(
    root,
    residueProfileColumns(root, profile, "msa", { letters: "A" }),
  );
  const column = (name: string) => [...attributeColumn(data, name)!.values];
  // H = 1.5 ln 2 nats over 3 letters; the one-hot row has none.
  const h = 1.5 * Math.LN2 / Math.log(3);
  assertEquals(column("msa:covered"), [1, 0, 1, 0]);
  assertEquals(column("msa:entropy"), [0, 0, Math.fround(h), 0]);
  assertEquals(column("msa:native"), [0, 0, 0.25, 0]);
  assertEquals(column("msa:p-A"), [0, 0, 0.5, 0]);
  assertEquals(attributeColumn(data, "msa:entropy")?.domain, "residue");
  assertEquals(
    attributeColumn(data, "msa:entropy")?.provenance,
    "imported:test-msa",
  );

  const probabilities = { ...input, units: "probability" as const };
  assertThrows(
    () =>
      residueProfile(root, {
        ...probabilities,
        values: Float32Array.of(0.5, 0.25, 0.2, 0, 1, 0),
      }),
    TypeError,
    "sum to",
  );
  assertThrows(
    () => residueProfile(root, { ...input, residues: Uint32Array.of(2, 2) }),
    TypeError,
    "duplicate row",
  );
  assertThrows(
    () => residueProfile(root, { ...input, residues: Uint32Array.of(2, 4) }),
    TypeError,
    "outside the structure",
  );
  assertThrows(
    () => residueProfileColumns(createStructure(fixture()), profile, "msa"),
    TypeError,
    "another structure",
  );
  assertThrows(
    () => residueProfileColumns(root, profile, "msa", { letters: "D" }),
    TypeError,
    "not in the alphabet",
  );
});

Deno.test("residue pairs rank, reduce and query by residue row", () => {
  const root = createStructure(fixture());
  const f = Math.fround;
  // Positions 0, 1, 2 are residue rows 3, 0, 2; row 1 is uncovered.
  const input = {
    residues: Uint32Array.of(3, 0, 2),
    values: Float32Array.of(NaN, 0.2, 0.5, 0.2, NaN, 0.9, 0.5, 0.9, NaN),
    units: "probability",
    provenance: "computed:test",
  } as const;
  const pairs = residuePairs(root, input);
  assertEquals(
    topResiduePairs(pairs, 2).map(({ i, j, a, b }) => [i, j, a, b]),
    [[1, 2, 0, 2], [0, 2, 3, 2]],
  );
  assertEquals(
    topResiduePairs(pairs, 5, { minSeparation: 2 }).map((p) => p.value),
    [f(0.5)],
  );
  // Equal values keep sequence order.
  const tied = residuePairs(root, {
    ...input,
    values: Float32Array.of(NaN, 1, 1, 1, NaN, 1, 1, 1, NaN),
  });
  assertEquals(
    topResiduePairs(tied, 3).map(({ i, j }) => [i, j]),
    [[0, 1], [0, 2], [1, 2]],
  );

  const column = (data: typeof root, name: string) => [
    ...attributeColumn(data, name)!.values,
  ];
  const near = withAttributes(
    root,
    residuePairColumns(root, pairs, "pdnet", { query: 0 }),
  );
  assertEquals(column(near, "pdnet:covered"), [1, 0, 1, 1]);
  assertEquals(column(near, "pdnet:max"), [f(0.9), 0, f(0.9), f(0.5)]);
  // Pairs with row 0 (position 1); its own unscored diagonal reads 0.
  assertEquals(column(near, "pdnet:query"), [0, 0, f(0.9), f(0.2)]);
  const far = withAttributes(
    root,
    residuePairColumns(root, pairs, "pdnet", { minSeparation: 2 }),
  );
  assertEquals(column(far, "pdnet:max"), [0, 0, f(0.5), f(0.5)]);
  assertEquals(attributeColumn(far, "pdnet:query"), undefined);

  assertThrows(
    () =>
      residuePairs(root, {
        ...input,
        values: Float32Array.of(NaN, 0.2, 0.5, 0.3, NaN, 0.9, 0.5, 0.9, NaN),
      }),
    TypeError,
    "not symmetric",
  );
  assertThrows(
    () =>
      residuePairs(root, {
        ...input,
        values: Float32Array.of(NaN, 2, 0.5, 2, NaN, 0.9, 0.5, 0.9, NaN),
      }),
    TypeError,
    "expected a probability",
  );
  assertEquals(
    residuePairs(root, {
      ...input,
      units: "score",
      values: Float32Array.of(NaN, 2, -1, 2, NaN, 0.9, -1, 0.9, NaN),
    }).units,
    "score",
  );
  assertThrows(
    () => residuePairColumns(root, pairs, "pdnet", { query: 1 }),
    TypeError,
    "not in the matrix",
  );
});

Deno.test("residue scores keep wild-type-relative deltas and reduce to columns", () => {
  const root = createStructure(fixture());
  const f = Math.fround;
  // Positions 0, 1 are residue rows 2, 0 (rows 1, 3 uncovered). alphabet ABC;
  // native B (1) at row 2, native C (2) at row 0; delta is 0 at the native.
  const input = {
    alphabet: "ABC",
    residues: Uint32Array.of(2, 0),
    native: Uint8Array.of(1, 2),
    values: Float32Array.of(0.5, 0, -1.2, -0.3, 0.4, 0),
    units: "delta",
    provenance: "gpu:esm2-masked",
  } as const;
  const scores = residueScores(root, input);
  assertEquals(scores.units, "delta");
  // slice() copies the caller's array.
  input.values[0] = 99;
  assertEquals([...scores.values].slice(0, 3), [f(0.5), 0, f(-1.2)]);

  const column = (data: typeof root, name: string) => [
    ...attributeColumn(data, name)!.values,
  ];
  const data = withAttributes(
    root,
    residueScoreColumns(root, scores, "esm", { letters: "A" }),
  );
  assertEquals(column(data, "esm:covered"), [1, 0, 1, 0]);
  // best is the largest non-native substitution score per covered residue.
  assertEquals(column(data, "esm:best"), [f(0.4), 0, f(0.5), 0]);
  // s-A is letter A's signed score, lifted to its residue row.
  assertEquals(column(data, "esm:s-A"), [f(-0.3), 0, f(0.5), 0]);
  assertEquals(attributeColumn(data, "esm:native"), undefined);

  // A delta that is not 0 at the native letter is rejected.
  assertThrows(
    () =>
      residueScores(root, {
        ...input,
        values: Float32Array.of(0.5, 0, -1.2, -0.3, 0.4, 0.1),
      }),
    TypeError,
    "delta must be 0",
  );
  // score units carry any finite value, including a non-zero native entry.
  assertEquals(
    residueScores(root, {
      ...input,
      units: "score",
      values: Float32Array.of(0.5, 2, -1.2, -0.3, 0.4, 3),
    }).units,
    "score",
  );
  // A non-finite score is rejected.
  assertThrows(
    () =>
      residueScores(root, {
        ...input,
        units: "score",
        values: Float32Array.of(0.5, 0, Infinity, -0.3, 0.4, 0),
      }),
    TypeError,
    "finite",
  );
  assertThrows(
    () => residueScores(root, { ...input, residues: Uint32Array.of(2, 2) }),
    TypeError,
    "duplicate row",
  );
  assertThrows(
    () => residueScoreColumns(root, scores, "esm", { letters: "D" }),
    TypeError,
    "not in the alphabet",
  );
});
