// Interaction-morph experiment against BindView's oracles (test-only fixtures,
// see fixtures/interaction-morph/NOTICE.md). Needs network: RDKit.js is loaded
// from its pinned, hash-checked CDN build.
import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
import { structureFromBcif } from "@molgpu/io";
import { loadRDKit } from "../src/experiments/interaction-morph/rdkit.ts";
import { buildInterfaceMorph } from "../src/experiments/interaction-morph/interface.ts";
import { buildLigand } from "../src/experiments/interaction-morph/ligand.ts";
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

Deno.test("a peptide in an MHC groove keeps its conserved hydrogen bonds and runs down the middle", async () => {
  for (
    const [file, site, bonds] of [
      [
        "2vll",
        {
          layout: "groove",
          first: [{ name: "HLA-A2", chains: ["A"] }, {
            name: "β2m",
            chains: ["B"],
            tag: "β2m",
          }],
          second: { name: "GILGFVFTL", chains: ["C"] },
        },
        // Class I: the peptide's N-terminus in pocket A (Tyr7, Tyr159,
        // Tyr171) and its C-terminus in pocket F (Tyr84, Thr143, Lys146).
        [
          "Tyr7|Gly1",
          "Tyr159|Gly1",
          "Tyr171|Gly1",
          "Tyr84|Leu9",
          "Thr143|Leu9",
          "Lys146|Leu9",
        ],
      ],
      [
        "1dlh",
        {
          layout: "groove",
          first: [
            { name: "DR α", chains: ["A"], tag: "α" },
            { name: "DR β", chains: ["B"], tag: "β" },
          ],
          second: { name: "HA 306–318", chains: ["C"] },
        },
        // Class II: the conserved network to the peptide backbone (Zhou et
        // al., J Immunol 183:4187, 2009, Fig. 1, from 1DLH), by residue.
        // α51's main-chain bond is not within these rules' 3.5 Å here.
        [
          "Ser53 α",
          "Asn62 α",
          "Asn69 α",
          "Arg76 α",
          "Trp61 β",
          "His81 β",
          "Asn82 β",
        ],
      ],
    ] as const
  ) {
    const data = await structureFromBcif(
      await read(`../assets/interaction-morph/${file}.bcif`),
    );
    const morph = buildInterfaceMorph(data, site, file);
    const hbonds = morph.contacts.filter((c) => c.type === "hbond");
    for (const bond of bonds) {
      const [groove, peptide] = bond.split("|");
      assert(
        hbonds.some((c) =>
          c.label === groove && (!peptide || c.partner!.label === peptide)
        ),
        `${file} ${bond}`,
      );
    }
    // Every peptide residue sits on y = 0 in sequence order, and every
    // groove residue off that row, coloured by the chain it comes from.
    const peptide = morph.residues.filter((r) => r.side === 2);
    const chain = data.topology.chains.authId;
    const inChain = [...data.topology.residues.comp.keys()].filter((r) =>
      chain[data.topology.residues.chain[r]] === "C" &&
      data.topology.residues.comp[r] !== "HOH"
    );
    assertEquals(peptide.length, inChain.length, file);
    peptide.forEach((r, i) => {
      assertEquals(r.disc.y, 0);
      if (i) assert(r.disc.x > peptide[i - 1].disc.x, r.key);
    });
    for (const r of morph.residues) {
      if (r.side !== 2) assert(Math.abs(r.disc.y) > 1, r.key);
      for (const s of morph.residues) {
        if (s === r) continue;
        assert(
          Math.hypot(r.disc.x - s.disc.x, r.disc.y - s.disc.y) >=
            r.disc.radius + s.disc.radius - 1e-9,
          `${file} ${r.key}/${s.key}`,
        );
      }
    }
  }
});
