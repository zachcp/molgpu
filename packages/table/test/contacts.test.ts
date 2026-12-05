import { assertEquals, assertThrows } from "@std/assert";
import {
  type ContactLigand,
  createStructure,
  interfaceContacts,
  ligandContacts,
  type StructureData,
  withPositions,
} from "../src/index.ts";

type Atom = [
  name: string,
  atomicNumber: number,
  x: number,
  y: number,
  z: number,
];
type Residue = [comp: string, chain: number, atoms: Atom[]];

/** A one-model structure from residues of atoms; chains are A, B, ... */
function build(residues: Residue[]): StructureData {
  const atoms = residues.flatMap(([, , list], r) =>
    list.map((a) => [r, ...a] as const)
  );
  const n = atoms.length;
  const chains = Math.max(...residues.map(([, c]) => c)) + 1;
  return createStructure({
    positions: Float32Array.from(atoms.flatMap(([, , , x, y, z]) => [x, y, z])),
    topology: {
      atoms: {
        count: n,
        id: atoms.map((_, i) => String(i + 1)),
        name: atoms.map(([, name]) => name),
        altloc: atoms.map(() => ""),
        residue: Uint32Array.from(atoms, ([r]) => r),
        element: Uint8Array.from(atoms, ([, , z]) => z),
        occupancy: new Float32Array(n).fill(1),
        bfactor: new Float32Array(n),
      },
      residues: {
        count: residues.length,
        chain: Uint32Array.from(residues, ([, c]) => c),
        labelSeq: Int32Array.from(residues, (_, i) => i + 1),
        authSeq: residues.map((_, i) => String(i + 1)),
        insertionCode: residues.map(() => ""),
        comp: residues.map(([comp]) => comp),
        polymer: residues.map(([comp]) =>
          comp === "LIG" || comp === "ZN" ? "other" : "protein"
        ),
      },
      chains: {
        count: chains,
        model: new Int32Array(chains).fill(1),
        labelId: [..."ABCD"].slice(0, chains),
        authId: [..."ABCD"].slice(0, chains),
      },
      bonds: {
        count: 0,
        a: new Uint32Array(),
        b: new Uint32Array(),
        order: new Uint8Array(),
        source: [],
      },
      instances: {
        count: 0,
        chain: new Uint32Array(),
        operatorId: [],
        transform: new Float64Array(),
      },
    },
  });
}

const kinds = (data: StructureData, ligand: ContactLigand) =>
  ligandContacts(data, ligand).map((c) => [
    data.topology.residues.comp[c.residue],
    c.type,
    c.ligand.join(),
  ]);

// A small ligand (C, an amine N, a Cl on the carbon and a hydroxyl O) beside
// an Asp carboxylate, a Ser hydroxyl the Cl points at end on, and a His NE2
// that shares a zinc with the ligand's O.
const pocket = build([
  ["LIG", 1, [
    ["C1", 6, 0, 0, 0],
    ["N1", 7, 1.47, 0, 0],
    ["CL1", 17, -1.76, 0, 0],
    ["O1", 8, 0, 0, 1.43],
  ]],
  ["ASP", 0, [
    ["OD1", 8, 4.4, 0, 0],
    ["OD2", 8, 5.0, 1.1, 0],
    ["CG", 6, 5.5, 0, 0],
  ]],
  ["SER", 0, [["OG", 8, -4.96, 0, 0], ["CB", 6, -5.66, 1.25, 0]]],
  ["HIS", 0, [["NE2", 7, 0, 0, 4.3]]],
  ["ZN", 1, [["ZN", 30, 0, 1.4, 2.865]]],
]);
const small: ContactLigand = {
  rows: [0, 1, 2, 3],
  positions: pocket.positions.slice(0, 12),
  elements: [6, 7, 17, 8],
  bonds: [
    { a: 0, b: 1, order: 1 },
    { a: 0, b: 2, order: 1 },
    { a: 0, b: 3, order: 1 },
  ],
  hydrogens: [0, 2, 0, 1],
  charges: [0, 0, 0, 0],
  aromatic: [false, false, false, false],
  rings: [],
};

Deno.test("ligand contacts type a hand-built pocket by element and charge", () => {
  // The amine is a cation: Asp makes a salt bridge with it and no hydrogen
  // bond besides. The chlorine (by atomic number) bonds Ser's OG end on. The
  // hydroxyl and His NE2 both hold the zinc, so they make no hydrogen bond.
  assertEquals(kinds(pocket, small), [
    ["ASP", "saltbridge", "1"],
    ["SER", "halogen", "2"],
  ]);
});

Deno.test("without the shared metal the same pair is a hydrogen bond", () => {
  const moved = Float32Array.from(pocket.positions);
  moved.set([0, 40, 0], 3 * 10); // the zinc, far away
  assertEquals(kinds(withPositions(pocket, moved), small), [
    ["ASP", "saltbridge", "1"],
    ["HIS", "hbond", "3"],
    ["SER", "halogen", "2"],
  ]);
});

Deno.test("a halogen bond needs the C–X···O angle", () => {
  const moved = Float32Array.from(pocket.positions);
  moved.set([-1.76, 3.2, 0], 3 * 7); // Ser OG beside the Cl, at 90°
  moved.set([-0.5, 3.9, 0.8], 3 * 8); // CB keeps the angle at OG in range
  assertEquals(kinds(withPositions(pocket, moved), small), [
    ["ASP", "saltbridge", "1"],
  ]);
});

// A benzene ring with a Phe ring stacked 3.6 Å over it and a Lys NZ 4 Å under.
const hexagon = (z: number) =>
  Array.from({ length: 6 }, (_, k) => {
    const a = k * Math.PI / 3;
    return [1.39 * Math.cos(a), 1.39 * Math.sin(a), z] as const;
  });
const ringPocket = build([
  ["LIG", 1, hexagon(0).map(([x, y, z], k) => [`C${k}`, 6, x, y, z])],
  [
    "PHE",
    0,
    ["CG", "CD1", "CE1", "CZ", "CE2", "CD2"].map((name, k) => {
      const [x, y, z] = hexagon(3.6)[k];
      return [name, 6, x, y, z];
    }),
  ],
  ["LYS", 0, [["NZ", 7, 0, 0, -4.0]]],
]);
const benzene: ContactLigand = {
  rows: [0, 1, 2, 3, 4, 5],
  positions: ringPocket.positions.slice(0, 18),
  elements: [6, 6, 6, 6, 6, 6],
  bonds: [0, 1, 2, 3, 4, 5].map((a) => ({ a, b: (a + 1) % 6, order: 4 })),
  hydrogens: [1, 1, 1, 1, 1, 1],
  charges: [0, 0, 0, 0, 0, 0],
  aromatic: Uint8Array.of(1, 1, 1, 1, 1, 1),
  rings: [[0, 1, 2, 3, 4, 5]],
};

Deno.test("rings stack, a cation sits over a ring, and carbons are greasy", () => {
  assertEquals(kinds(ringPocket, benzene), [
    ["PHE", "pi_stacking", "0,1,2,3,4,5"],
    ["LYS", "pi_cation", "0,1,2,3,4,5"],
    ["PHE", "hydrophobic", "0"],
  ]);
});

Deno.test("interface contacts pair the first side's residues with the second's", () => {
  // Chain A: Lys NZ and a Gly backbone N; chain B: an Asp carboxylate 3 Å
  // from the NZ, and an Ala backbone O 2.9 Å from the N, 10 Å away.
  const data = build([
    ["LYS", 0, [["CA", 6, 0, 0, -1.5], ["NZ", 7, 0, 0, 0]]],
    ["GLY", 0, [["N", 7, 10, 0, 0], ["CA", 6, 10, 0, -1.46]]],
    ["ASP", 1, [
      ["OD1", 8, 0, 0, 3.0],
      ["OD2", 8, 1.1, 0, 3.6],
      ["CA", 6, 0, 0, 4.5],
    ]],
    ["ALA", 1, [["O", 8, 10, 0, 2.9], ["CA", 6, 10, 0, 4.4]]],
  ]);
  assertEquals(
    interfaceContacts(data, ["A"], ["B"]).map((c) => [
      c.type,
      c.residue,
      c.partner.residue,
      Math.round(c.distance * 10) / 10,
    ]),
    [["saltbridge", 0, 2, 3], ["hbond", 1, 3, 2.9]],
  );
});

// An acetate (C1, O1=, O2, methyl C2) beside a Lys NZ and a Gly backbone N.
const acidPocket = build([
  ["LIG", 1, [
    ["C1", 6, 0, 0, 0],
    ["O1", 8, 1.1, 0.65, 0],
    ["O2", 8, 1.1, -0.65, 0],
    ["C2", 6, -1.5, 0, 0],
  ]],
  ["LYS", 0, [["NZ", 7, 3.6, 1.0, 0], ["CE", 6, 4.9, 1.6, 0]]],
  ["GLY", 0, [["N", 7, 1.1, -3.6, 0], ["CA", 6, 1.1, -5.06, 0]]],
]);
const acetate: ContactLigand = {
  rows: [0, 1, 2, 3],
  positions: acidPocket.positions.slice(0, 12),
  elements: [6, 8, 8, 6],
  bonds: [
    { a: 0, b: 1, order: 2 },
    { a: 0, b: 2, order: 1 },
    { a: 0, b: 3, order: 1 },
  ],
  hydrogens: [0, 0, 1, 3],
  charges: [0, 0, 0, 0],
  aromatic: [false, false, false, false],
  rings: [],
};

Deno.test("a carboxylate is an anion, and a protein donor bonds a ligand acceptor", () => {
  // The acid counts as ionized: Lys makes a salt bridge with the whole group
  // (no hydrogen bond besides), and Gly's backbone N donates to O2.
  assertEquals(kinds(acidPocket, acetate), [
    ["LYS", "saltbridge", "0,1,2"],
    ["GLY", "hbond", "2"],
  ]);
});

Deno.test("ligand contacts reject a ligand whose columns do not fit", () => {
  assertThrows(
    () =>
      ligandContacts(pocket, {
        ...small,
        positions: pocket.positions.slice(0, 9),
      }),
    RangeError,
    "positions",
  );
  assertThrows(
    () =>
      ligandContacts(pocket, { ...small, bonds: [{ a: 0, b: 9, order: 1 }] }),
    RangeError,
    "bonds[0]",
  );
  assertThrows(
    () => ligandContacts(pocket, { ...small, rows: [0, 1, 2, 99] }),
    RangeError,
    "rows[3]",
  );
  for (const rings of [[[0, 1]], [[0, 0, 1]]]) {
    assertThrows(
      () => ligandContacts(pocket, { ...small, rings }),
      RangeError,
      "rings[0]",
    );
  }
});
