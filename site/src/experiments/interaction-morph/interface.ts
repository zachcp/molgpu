/**
 * A protein–protein interface, such as an antibody and its antigen, as the
 * same morph a ligand gets, laid out after DIMPLOT: the first side's contact
 * residues on a strip above, the second's on a strip below, each in its
 * across-the-interface order from 3D. No ligand and no RDKit.js. (A peptide,
 * as an MHC presents, is drawn as a ligand instead: see `buildMorph`.)
 */
import { activeAtoms, type StructureData, withPositions } from "@molgpu/table";
import { type Contact, interfaceContacts } from "./contacts.ts";
import { discRadius, type Placed, type Pose, toPose } from "./layout.ts";
import type { Ligand } from "./ligand.ts";
import { CLASS, type Morph, type MorphResidue, storyCurves } from "./morph.ts";

/** A group of chains drawn as one source, such as an antibody's light chain. */
export interface InterfaceSide {
  readonly name: string;
  readonly chains: readonly string[];
  /** Appended to residue labels, such as `L` in `Tyr50 L`. */
  readonly tag?: string;
  /** Display colour (RGBA, 0–1) of everything from this source. */
  readonly color?: readonly number[];
}

export interface InterfaceSite {
  /** The side contacts are listed from, such as an antibody's chains. */
  readonly first: readonly InterfaceSide[];
  /** The other side, such as the antigen. */
  readonly second: InterfaceSide;
}

type V3 = [number, number, number];
const GAP = 0.3; // Å between discs
const AISLE = 2.2; // Å from the interface line to the inner strip's discs

const NO_LIGAND: Ligand = {
  residue: -1,
  rows: new Uint32Array(),
  names: [],
  symbols: [],
  xyz: new Float64Array(),
  bonds: [],
  neighbors: [],
  hydrogens: [],
  charges: [],
  aromatic: [],
  rings: [],
  depiction: new Float64Array(),
  smiles: "",
};

const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const unit = (a: V3): V3 => {
  const l = Math.hypot(...a) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};
const cross = (a: V3, b: V3): V3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];

/**
 * The interface frame: up from the antigen's contact atoms to the antibody's,
 * across along the widest spread of the interface, the reader looking at it
 * edge on.
 */
function interfacePose(at: (row: number) => V3, a: number[], b: number[]) {
  const mean = (rows: number[]) =>
    rows.reduce<V3>(
      (m, row) => {
        const p = at(row);
        return [
          m[0] + p[0] / rows.length,
          m[1] + p[1] / rows.length,
          m[2] + p[2] / rows.length,
        ];
      },
      [0, 0, 0],
    );
  const ca = mean(a), cb = mean(b);
  const up = unit(sub(ca, cb));
  const centre: V3 = [0, 1, 2].map((k) => (ca[k] + cb[k]) / 2) as V3;
  const flat = [...a, ...b].map((row) => {
    const d = sub(at(row), centre);
    const h = dot(d, up);
    return [d[0] - h * up[0], d[1] - h * up[1], d[2] - h * up[2]] as V3;
  });
  // The principal direction in the interface plane, by power iteration.
  let across = unit(cross(up, Math.abs(up[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]));
  for (let k = 0; k < 64; k++) {
    const next: V3 = [0, 0, 0];
    for (const p of flat) {
      const s = dot(p, across);
      for (let m = 0; m < 3; m++) next[m] += s * p[m];
    }
    across = unit(next);
  }
  const pose: Pose = {
    axes: [across, up, cross(across, up)],
    centre,
    scale: 1,
    fit: 0,
    middle: [0, 0],
  };
  return pose;
}

/**
 * One side's discs in two staggered rows along x, in the order of `seed`
 * (their 3D position across the interface), facing the other side across the
 * aisle at y = 0. `sign` is +1 above, -1 below.
 */
export function stripLayout(
  items: readonly { key: string; label: string; seed: number }[],
  sign: 1 | -1,
): Placed[] {
  const sorted = [...items].sort((a, b) => a.seed - b.seed);
  const radius = sorted.map((i) => discRadius(i.label));
  const big = Math.max(0, ...radius);
  const rows = sorted.length > 6 ? 2 : 1;
  const x: number[] = [];
  sorted.forEach((item, i) => {
    let at = item.seed;
    // Same row: clear of the disc `rows` back. Other row: never overlaps,
    // as the rows are a full disc apart; just keep the order.
    if (i >= rows) {
      at = Math.max(at, x[i - rows] + radius[i - rows] + radius[i] + GAP);
    }
    if (i >= 1) {
      at = Math.max(
        at,
        x[i - 1] + (rows === 1 ? radius[i - 1] + radius[i] + GAP : 0.2),
      );
    }
    x.push(at);
  });
  const shift = sorted.reduce((s, item, i) => s + item.seed - x[i], 0) /
    Math.max(1, sorted.length);
  return sorted.map((item, i) => ({
    key: item.key,
    x: x[i] + shift,
    y: sign * (AISLE + big + (i % rows) * (2 * big + GAP)),
    radius: radius[i],
    unplaced: false,
  }));
}

/** Contacts, frame, layout and keyframes for a protein–protein complex. */
export function buildInterfaceMorph(
  source: StructureData,
  site: InterfaceSite,
  name: string,
): Morph {
  const sides = [...site.first, site.second];
  const tags: Record<string, string> = {};
  for (const side of sides) {
    for (const id of side.chains) if (side.tag) tags[id] = side.tag;
  }
  const found = interfaceContacts(
    source,
    site.first.flatMap((s) => s.chains),
    site.second.chains,
    tags,
  );
  const P = source.positions;
  const at = (row: number): V3 => [P[3 * row], P[3 * row + 1], P[3 * row + 2]];
  const { atoms, residues: table, chains } = source.topology;
  const chainOf = (r: number) => chains.authId[table.chain[r]];
  const pose = interfacePose(
    at,
    found.flatMap((c) => c.protein),
    found.flatMap((c) => c.partner!.rows),
  );
  const rotated = new Float32Array(P.length);
  for (let i = 0; i < P.length; i += 3) {
    rotated.set(toPose(pose, P[i], P[i + 1], P[i + 2]), i);
  }
  const data = withPositions(source, rotated);
  const heavy = new Map<number, number[]>();
  for (const row of activeAtoms(source)) {
    if (atoms.element[row] <= 1) continue;
    const r = atoms.residue[row];
    const list = heavy.get(r);
    if (list) list.push(row);
    else heavy.set(r, [row]);
  }

  // Each side's residues, seeded by where their contact atoms sit across.
  const side = (
    pick: (
      c: Contact,
    ) => {
      residue: number;
      key: string;
      label: string;
      rows: readonly number[];
    },
  ) => {
    const byKey = new Map<
      string,
      { residue: number; label: string; rows: number[] }
    >();
    for (const c of found) {
      const p = pick(c);
      const entry = byKey.get(p.key) ??
        { residue: p.residue, label: p.label, rows: [] };
      entry.rows.push(...p.rows);
      byKey.set(p.key, entry);
    }
    return byKey;
  };
  const paratope = side((c) => ({ ...c, rows: c.protein }));
  const epitope = side((c) => c.partner!);
  const seeds = (byKey: ReturnType<typeof side>) =>
    [...byKey].map(([key, e]) => ({
      key,
      label: e.label,
      seed: e.rows.reduce((s, row) => s + rotated[3 * row], 0) / e.rows.length,
    }));
  const discs = [
    ...stripLayout(seeds(paratope), 1),
    ...stripLayout(seeds(epitope), -1),
  ];

  const pointRow: number[] = [];
  const element: string[] = [];
  const pointOf = new Map<number, number>();
  const residues = discs.map((disc) => {
    const e = paratope.get(disc.key) ?? epitope.get(disc.key)!;
    const points = (heavy.get(e.residue) ?? []).map((row) => {
      pointOf.set(row, pointRow.length);
      pointRow.push(row);
      const z = atoms.element[row];
      element.push(z === 7 ? "N" : z === 8 ? "O" : z === 16 ? "S" : "C");
      return pointRow.length - 1;
    });
    return { disc, e, points };
  });
  // A contact's far end is the epitope's atoms, as points of this morph.
  const contacts = found.map((c) => ({
    ...c,
    ligand: c.partner!.rows.map((row) => pointOf.get(row)!),
  }));
  const morphResidues: MorphResidue[] = residues.map(({ disc, e, points }) => ({
    key: disc.key,
    label: e.label,
    side: sides.findIndex((s) => s.chains.includes(chainOf(e.residue))),
    kind: CLASS[table.comp[e.residue]] ?? "polar",
    points,
    disc,
    // Each contact is drawn once, from its paratope residue.
    contacts: contacts.filter((c) => c.key === disc.key),
  }));

  const links = source.topology.links;
  const residueBonds: [number, number][] = [];
  for (let k = 0; links && k < links.count; k++) {
    const a = pointOf.get(links.a[k]), b = pointOf.get(links.b[k]);
    if (a === undefined || b === undefined) continue;
    if (atoms.residue[links.a[k]] !== atoms.residue[links.b[k]]) continue;
    residueBonds.push([a, b]);
  }
  const count = pointRow.length;
  const keys = [0, 1, 2].map(() => new Float32Array(3 * count));
  pointRow.forEach((row, i) => {
    const [x, y, z] = [
      rotated[3 * row],
      rotated[3 * row + 1],
      rotated[3 * row + 2],
    ];
    keys[0].set([x, y, z], 3 * i);
    keys[1].set([x, y, 0], 3 * i);
  });
  for (const { disc, points } of residues) {
    for (const i of points) keys[2].set([disc.x, disc.y, -0.4], 3 * i);
  }
  const { stage, camera } = storyCurves(
    rotated,
    source,
    keys,
    morphResidues,
    0,
  );
  return {
    name,
    ligand: NO_LIGAND,
    pose,
    data,
    contacts,
    residues: morphResidues,
    pointCount: count,
    pointRow: Uint32Array.from(pointRow),
    element,
    ligandBonds: [],
    residueBonds,
    pointOf,
    keys,
    stage,
    camera,
    unplaced: [],
    sides,
  };
}
