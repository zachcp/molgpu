// Interaction-morph experiment against BindView's oracles (test-only fixtures,
// see fixtures/interaction-morph/NOTICE.md). Needs network: RDKit.js is loaded
// from its pinned, hash-checked CDN build.
import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
import { structureFromBcif } from "@molgpu/io";
import { BOND_FLAGS, type Links } from "@molgpu/table";
import { loadRDKit } from "../src/experiments/interaction-morph/rdkit.ts";
import { buildInterfaceMorph } from "../src/experiments/interaction-morph/interface.ts";
import {
  buildLigand,
  ligandMolblock,
  ligandRows,
  reposeLigand,
} from "../src/experiments/interaction-morph/ligand.ts";
import { ligandContacts } from "../src/experiments/interaction-morph/contacts.ts";
import { fitPose } from "../src/experiments/interaction-morph/layout.ts";
import {
  BEAT,
  buildMorph,
  positionsAt,
} from "../src/experiments/interaction-morph/morph.ts";

const read = (path: string) => Deno.readFile(new URL(path, import.meta.url));
const text = (path: string) =>
  Deno.readTextFile(new URL(path, import.meta.url));
const KIT = { comp: "STI", chain: "A", seq: "3" };
const ACHE = { comp: "E20", chain: "A", seq: "2001" };
// The chemical component's SMILES for STI (imatinib): a test constant only.
const STI_SMILES = "Cc1ccc(cc1Nc2nccc(n2)c3cccnc3)NC(=O)c4ccc(cc4)CN5CCN(CC5)C";

const kit = await structureFromBcif(
  await read("../assets/interaction-morph/1t46.bcif"),
);
const ache = await structureFromBcif(
  await read("../assets/interaction-morph/1eve.bcif"),
);
// Complexes without an oracle: contact residue counts are this port's own.
const cases: [typeof kit, typeof KIT, number][] = [
  [kit, KIT, 13],
  [ache, ACHE, 5],
  ...await Promise.all(
    ([
      ["1m17", { comp: "AQ4", chain: "A", seq: "999" }, 7],
      ["1hsg", { comp: "MK1", chain: "B", seq: "902" }, 18],
      ["1stp", { comp: "BTN", chain: "A", seq: "300" }, 10],
      ["2rh1", { comp: "CAU", chain: "A", seq: "408" }, 11],
    ] as const).map(async ([file, site, n]): Promise<
      [typeof kit, typeof KIT, number]
    > => [
      await structureFromBcif(
        await read(`../assets/interaction-morph/${file}.bcif`),
      ),
      site,
      n,
    ]),
  ),
];
const golden = JSON.parse(
  await text("fixtures/interaction-morph/kit_imatinib.detailed.graph.json"),
) as { bond_length: number; nodes: Record<string, [string, number, number]> };

/** RMS after the best rotation and translation (no scale, no reflection). */
const rigidRms = (a: number[][], b: number[][]) => {
  const c = (m: number[][]) =>
    m.reduce((s, p) => [s[0] + p[0] / m.length, s[1] + p[1] / m.length], [
      0,
      0,
    ]);
  const ca = c(a), cb = c(b);
  let sa = 0, sb = 0;
  a.forEach((p, i) => {
    const [x, y, u, v] = [
      p[0] - ca[0],
      p[1] - ca[1],
      b[i][0] - cb[0],
      b[i][1] - cb[1],
    ];
    sa += x * u + y * v;
    sb += x * v - y * u;
  });
  const t = Math.atan2(sb, sa), cs = Math.cos(t), sn = Math.sin(t);
  return Math.sqrt(
    a.reduce((s, p, i) => {
      const [x, y] = [p[0] - ca[0], p[1] - ca[1]];
      return s + (cs * x - sn * y - (b[i][0] - cb[0])) ** 2 +
        (sn * x + cs * y - (b[i][1] - cb[1])) ** 2;
    }, 0) / a.length,
  );
};

Deno.test("the structure's own bond table types imatinib and RDKit.js draws BindView's depiction", async () => {
  const RDKit = await loadRDKit();
  const ligand = buildLigand(RDKit, kit, KIT);
  const template = RDKit.get_mol(STI_SMILES)!;
  assertEquals(
    ligand.smiles,
    template.get_smiles(),
    "same molecule as the CCD SMILES",
  );
  template.delete();
  // Golden atoms by name, in bond lengths, y up; CoordGen also draws bonds of 1.
  const ours = ligand.names.map((
    _,
    i,
  ) => [ligand.depiction[2 * i], ligand.depiction[2 * i + 1]]);
  const theirs = ligand.names.map((name) => {
    const [, x, y] = golden.nodes[`L:${name}`];
    return [x / golden.bond_length, -y / golden.bond_length];
  });
  assert(
    rigidRms(ours, theirs) < 0.01,
    `depiction RMS ${rigidRms(ours, theirs)}`,
  );
  // BindView's pose_of on this case fits at 1.81 Å; a wrong face fits worse.
  assertAlmostEquals(fitPose(ligand.xyz, ligand.depiction).fit, 1.814, 0.005);
});

Deno.test("contacts follow BindView's distance rules against the PLIP oracle", async () => {
  const RDKit = await loadRDKit();
  const contacts = ligandContacts(kit, buildLigand(RDKit, kit, KIT));
  const ours = new Set(contacts.map((c) => `${c.type}|${c.key.split(":")[1]}`));
  const plip = new Set(
    (await text("fixtures/interaction-morph/kit_imatinib.interactions.tsv"))
      .trim().split("\n").slice(1).map((line) => {
        const [type, number, name] = line.split("\t");
        return `${type}|${name}${number}`;
      }),
  );
  // Documented upstream (BindView docs/reference.md): the distance table has no
  // water bridges, measures the Asp810 salt bridge atom to atom (4.7 Å, beyond
  // 4.0) and prunes no hydrophobic contact, so Phe811 is one more.
  const expected = new Set(
    [...plip].filter((k) =>
      k !== "saltbridge|ASP810" && !k.startsWith("water_bridge")
    ),
  );
  expected.add("hydrophobic|PHE811");
  assertEquals([...ours].sort(), [...expected].sort());
  assertEquals(contacts.length, 18);
});

Deno.test("contacts find PLIP's on two more BindView cases, up to its documented differences", async () => {
  const RDKit = await loadRDKit();
  for (
    const [file, table, site] of [
      ["1u72", "dhfr_methotrexate", { comp: "MTX", chain: "A", seq: "188" }],
      ["1oq5", "ca2_celecoxib", { comp: "CEL", chain: "A", seq: "701" }],
    ] as const
  ) {
    const data = await structureFromBcif(
      await read(`fixtures/interaction-morph/${file}.bcif`),
    );
    const contacts = ligandContacts(data, buildLigand(RDKit, data, site));
    const ours = new Set(
      contacts.map((c) => `${c.type}|${c.key.split(":")[1]}`),
    );
    // BindView (docs/reference.md): no water bridges, and no hydrogen bond
    // beyond 3.5 Å, where PLIP measures after placing hydrogens.
    const expected = (await text(
      `fixtures/interaction-morph/${table}.interactions.tsv`,
    )).trim().split("\n").slice(1).map((line) => line.split("\t"))
      .filter(([type, , , , , , , distance]) =>
        type !== "water_bridge" &&
        // BindView's (and PLIP's) hydrogen-bond cutoff, Å.
        !(type === "hbond" && Number(distance) > 3.5)
      ).map(([type, number, name]) => `${type}|${name}${number}`);
    for (const key of expected) assert(ours.has(key), `${file}: no ${key}`);
    // Extras are only what BindView documents: hydrogen bonds without an
    // angle test, and hydrophobic contacts that are not pruned.
    for (const key of ours) {
      assert(
        expected.includes(key) || /^(hbond|hydrophobic)\|/.test(key),
        `${file}: unexpected ${key}`,
      );
    }
  }
  // 1OQ5: His94, His96 and His119 hold the zinc with celecoxib's
  // sulfonamide, about 3 Å from it; sharing a metal is no hydrogen bond.
  const ca2 = await structureFromBcif(
    await read("fixtures/interaction-morph/1oq5.bcif"),
  );
  const hbonds = ligandContacts(
    ca2,
    buildLigand(RDKit, ca2, { comp: "CEL", chain: "A", seq: "701" }),
  ).filter((c) => c.type === "hbond").map((c) => c.key);
  assertEquals([...new Set(hbonds)], ["A:THR199"]);
});

Deno.test("a docked pose of the same ligand takes its coordinates atom by atom", async () => {
  const RDKit = await loadRDKit();
  const data = await structureFromBcif(
    await read("../assets/ligand-pose/8eye.bcif"),
  );
  const ligand = buildLigand(RDKit, data, {
    comp: "X4I",
    chain: "A",
    seq: "1106",
  });
  // The crystal's own atoms, listed backwards, come back in place: of the
  // symmetric matches (its fluorophenyl rings), the nearest one.
  const self = reposeLigand(
    RDKit,
    data,
    ligand,
    ligandMolblock(data, [...ligand.rows].reverse()),
  );
  for (let i = 0; i < ligand.xyz.length; i++) {
    assertAlmostEquals(self.xyz[i], ligand.xyz[i], 1e-3);
  }
  // DiffDock lists the atoms in another order; matched by graph, every bond
  // of the crystal's is a bond length in the docked pose.
  const docked = JSON.parse(
    await text("../assets/ligand-pose/x4i-diffdock.json"),
  ) as { elements: number[]; positions: number[][]; bonds: number[][] };
  const pad = (v: string | number, w: number) => String(v).padStart(w);
  const symbol = { 6: "C", 7: "N", 8: "O", 9: "F" } as Record<number, string>;
  const molblock = [
    "x4i",
    "  test",
    "",
    `${pad(docked.elements.length, 3)}${
      pad(docked.bonds.length, 3)
    }  0  0  0  0  0  0  0  0999 V2000`,
    ...docked.positions.map((p, i) =>
      p.map((v) => pad(v.toFixed(4), 10)).join("") +
      ` ${
        symbol[docked.elements[i]].padEnd(3)
      } 0  0  0  0  0  0  0  0  0  0  0  0`
    ),
    ...docked.bonds.map(([a, b, o]) =>
      `${pad(a + 1, 3)}${pad(b + 1, 3)}${pad(o, 3)}  0`
    ),
    "M  END",
  ].join("\n");
  const moved = reposeLigand(RDKit, data, ligand, molblock);
  for (const { a, b } of ligand.bonds) {
    const d = Math.hypot(
      ...[0, 1, 2].map((k) => moved.xyz[3 * a + k] - moved.xyz[3 * b + k]),
    );
    assert(d > 1.1 && d < 1.6, `bond ${a}-${b} is ${d.toFixed(2)} Å`);
  }
  // It is a different pose: some atom moved more than 1 Å.
  assert(
    [...Array(ligand.names.length).keys()].some((i) =>
      Math.hypot(
        ...[0, 1, 2].map((k) => moved.xyz[3 * i + k] - ligand.xyz[3 * i + k]),
      ) > 1
    ),
  );
});

Deno.test("the morph keeps the same points from crystal to a clear diagram", async () => {
  const RDKit = await loadRDKit();
  for (
    const [data, site, residues] of cases
  ) {
    const morph = buildMorph(RDKit, data, site, site.comp);
    assertEquals(morph.residues.length, residues);
    assertEquals(morph.unplaced, []);
    // Key 0 is the crystal: interatomic distances survive the pose rotation.
    const p0 = positionsAt(morph, BEAT.context);
    const [a, b] = [morph.pointRow[0], morph.pointRow[morph.pointCount - 1]];
    const P = data.positions;
    const crystal = Math.hypot(
      P[3 * a] - P[3 * b],
      P[3 * a + 1] - P[3 * b + 1],
      P[3 * a + 2] - P[3 * b + 2],
    );
    const posed = Math.hypot(
      p0[0] - p0[3 * morph.pointCount - 3],
      p0[1] - p0[3 * morph.pointCount - 2],
      p0[2] - p0[3 * morph.pointCount - 1],
    );
    assertAlmostEquals(posed, crystal, 1e-3);
    // Key 2 is flat, and no disc overlaps another or the ligand's atoms.
    const p2 = positionsAt(morph, BEAT.diagram);
    const n = morph.ligand.names.length;
    for (let i = 0; i < n; i++) assertAlmostEquals(p2[3 * i + 2], 0, 1e-6);
    for (const r of morph.residues) {
      for (let i = 0; i < n; i++) {
        assert(
          Math.hypot(p2[3 * i] - r.disc.x, p2[3 * i + 1] - r.disc.y) >
            r.disc.radius,
          `${r.key} on atom ${i}`,
        );
      }
      for (const s of morph.residues) {
        if (s === r) continue;
        assert(
          Math.hypot(r.disc.x - s.disc.x, r.disc.y - s.disc.y) >=
            r.disc.radius + s.disc.radius,
          `${r.key}/${s.key}`,
        );
      }
    }
  }
});

Deno.test("antibody contacts find D1.3's published hydrogen bonds and settle into facing strips", async () => {
  const data = await structureFromBcif(
    await read("../assets/interaction-morph/1vfb.bcif"),
  );
  const site = {
    layout: "strips",
    first: [
      { name: "Light chain", chains: ["A"], tag: "L" },
      { name: "Heavy chain", chains: ["B"], tag: "H" },
    ],
    second: { name: "Lysozyme", chains: ["C"] },
  } as const;
  const morph = buildInterfaceMorph(data, site, "1VFB");
  const pairs = new Set(
    morph.contacts.filter((c) => c.type === "hbond").map((c) =>
      `${c.label}|${c.partner!.label}`
    ),
  );
  // Amit et al., Science 233:747 (1986), Table 3, from the Fab complex. Three
  // more it lists (H Thr30, H Gly31 to Lys116; H Arg99 to Gly22) are not
  // within 3.5 Å in this Fv structure and are not asserted.
  for (
    const pair of [
      "His30 L|Leu129",
      "Tyr50 L|Asp18",
      "Phe91 L|Gln121",
      "Gly53 H|Gly117",
      "Asp100 H|Asn27",
      "Asp100 H|Ser24",
      "Tyr101 H|Val120",
      "Tyr101 H|Gln121",
      "Tyr101 H|Asp119",
    ]
  ) assert(pairs.has(pair), pair);
  // The antibody above, the antigen below, no disc on another.
  const paratope = new Set(morph.contacts.map((c) => c.key));
  for (const r of morph.residues) {
    assert(paratope.has(r.key) ? r.disc.y > 0 : r.disc.y < 0, r.key);
    for (const s of morph.residues) {
      if (s === r) continue;
      assert(
        Math.hypot(r.disc.x - s.disc.x, r.disc.y - s.disc.y) >=
          r.disc.radius + s.disc.radius,
        `${r.key}/${s.key}`,
      );
    }
  }
  // Every point starts at its crystal position in the interface frame.
  const p0 = positionsAt(morph, BEAT.context);
  const P = data.positions, rows = morph.pointRow, last = morph.pointCount - 1;
  assertAlmostEquals(
    Math.hypot(
      p0[0] - p0[3 * last],
      p0[1] - p0[3 * last + 1],
      p0[2] - p0[3 * last + 2],
    ),
    Math.hypot(
      P[3 * rows[0]] - P[3 * rows[last]],
      P[3 * rows[0] + 1] - P[3 * rows[last] + 1],
      P[3 * rows[0] + 2] - P[3 * rows[last] + 2],
    ),
    1e-3,
  );
});

Deno.test("peptide bonds respect declared connectivity and sequence gaps", async () => {
  const data = await structureFromBcif(
    await read("../assets/interaction-morph/2vll.bcif"),
  );
  const { atoms, links, residues } = data.topology;
  const rows = ligandRows(data, { chain: "C" });
  const atom = (name: string, seq: number) =>
    rows.find((row) =>
      atoms.name[row] === name && residues.labelSeq[atoms.residue[row]] === seq
    )!;
  const c = atom("C", 1), n = atom("N", 2), o = atom("O", 2);
  const a = atom("N", 1);
  const declared: Links = {
    count: links!.count + 2,
    a: Uint32Array.of(...links!.a, n, a),
    b: Uint32Array.of(...links!.b, c, o),
    flags: Uint8Array.of(
      ...links!.flags,
      BOND_FLAGS.covalent,
      BOND_FLAGS.hydrogen,
    ),
    order: Uint8Array.of(...links!.order, 1, 1),
    source: [...links!.source, "struct_conn", "struct_conn"],
  };
  const count = (source: typeof data, x: number, y: number) => {
    const [i, j] = [rows.indexOf(x) + 1, rows.indexOf(y) + 1];
    assert(i > 0 && j > 0);
    const lines = ligandMolblock(source, rows).split("\n");
    return lines.slice(4 + rows.length, -1).filter((line) => {
      const [a, b] = [Number(line.slice(0, 3)), Number(line.slice(3, 6))];
      return (a === i && b === j) || (a === j && b === i);
    }).length;
  };
  const annotated = {
    ...data,
    topology: { ...data.topology, links: declared },
  };
  assertEquals(
    count(annotated, c, n),
    1,
    "declared peptide bond is not doubled",
  );
  assertEquals(count(annotated, a, o), 0, "hydrogen bond is not covalent");
  const labelSeq = residues.labelSeq.map((seq, r) =>
    residues.chain[r] === residues.chain[atoms.residue[n]] && seq >= 2
      ? seq + 1
      : seq
  );
  const gap = {
    ...data,
    topology: { ...data.topology, residues: { ...residues, labelSeq } },
  };
  assertEquals(count(data, c, n), 1, "continuous peptide is joined");
  assertEquals(
    count(gap, c, n),
    0,
    "nearby atoms do not bridge a sequence gap",
  );
});

Deno.test("an MHC's peptide is drawn as a ligand and keeps its conserved hydrogen bonds", async () => {
  const RDKit = await loadRDKit();
  for (
    const [file, residues, bonds] of [
      // Class I: the peptide's N-terminus in pocket A (Tyr7, Tyr159, Tyr171)
      // and its C-terminus in pocket F (Tyr84, Thr143, Lys146).
      ["2vll", 9, [
        ["Tyr7", "OH", "Gly1 N"],
        ["Tyr159", "OH", "Gly1 O"],
        ["Tyr171", "OH", "Gly1 N"],
        ["Tyr84", "OH", "Leu9 O"],
        ["Thr143", "OG1", "Leu9 O"],
        ["Lys146", "NZ", "Leu9 OXT", "saltbridge"],
      ]],
      // Class II: the conserved network to the peptide backbone (Zhou et al.,
      // J Immunol 183:4187, 2009, Fig. 1, drawn using 1DLH). Check the
      // reported sites that actually have an eligible pair within 3.5 Å.
      ["1dlh", 13, [
        ["Ser53 A", "N", "Pro306 O"],
        ["Ser53 A", "O", "Tyr308 N"],
        ["Asn62 A", "ND2", "Gln311 O"],
        ["Asn69 A", "ND2", "Leu314 O"],
        ["Asn69 A", "OD1", "Leu316 N"],
        ["Arg76 A", "NH2", "Ala317 O"],
        ["Trp61 B", "NE1", "Lys315 O"],
        ["His81 B", "NE2", "Lys307 O"],
        ["Asn82 B", "OD1", "Val309 N"],
        ["Asn82 B", "ND2", "Val309 O"],
      ]],
    ] as const
  ) {
    const data = await structureFromBcif(
      await read(`../assets/interaction-morph/${file}.bcif`),
    );
    const morph = buildMorph(RDKit, data, { chain: "C" }, file, [
      { name: "A", chains: ["A"] },
      { name: "B", chains: ["B"] },
    ]);
    // One molecule: the residues' own bonds joined by their peptide bonds.
    const names = morph.ligand.names;
    assertEquals(new Set(names.map((n) => n.split(" ")[0])).size, residues);
    assert(!morph.ligand.smiles.includes("."), file);
    for (const [groove, atom, peptide, type = "hbond"] of bonds) {
      assert(
        morph.contacts.some((c) =>
          c.type === type && c.label === groove &&
          c.protein.some((r) => data.topology.atoms.name[r] === atom) &&
          c.ligand.some((i) => names[i] === peptide)
        ),
        `${file} ${groove} ${atom} – ${peptide} ${type}`,
      );
    }
    // Residues are seated around it, clear of its atoms and of each other,
    // each outlined by the chain it comes from.
    assertEquals(morph.unplaced, []);
    const p2 = positionsAt(morph, BEAT.diagram);
    for (const r of morph.residues) {
      assertEquals(
        morph.sides![r.side!].chains[0],
        data.topology.chains.authId[
          data.topology.residues.chain[r.contacts[0].residue]
        ],
      );
      for (let i = 0; i < names.length; i++) {
        assert(
          Math.hypot(p2[3 * i] - r.disc.x, p2[3 * i + 1] - r.disc.y) >
            r.disc.radius,
          `${file} ${r.key} on atom ${i}`,
        );
      }
      for (const s of morph.residues) {
        if (s === r) continue;
        assert(
          Math.hypot(r.disc.x - s.disc.x, r.disc.y - s.disc.y) >=
            r.disc.radius + s.disc.radius,
          `${file} ${r.key}/${s.key}`,
        );
      }
    }
  }
});
