/**
 * One complex, three keyframes of the same points, in the pose frame (Å):
 * across, up, towards the reader. Key 0 is the crystal, key 1 the pocket
 * flattened onto the ligand plane, key 2 the diagram: ligand atoms on their
 * RDKit.js depiction, each contact residue gathered into its disc. Everything
 * is renderer-free; the experiment samples it with a scrubbable time.
 */
import { activeAtoms, type StructureData, withPositions } from "@molgpu/table";
import {
  createCurve,
  createTimeline,
  type Curve,
  sample,
} from "@molgpu/timeline";
import type { RDKitModule } from "./rdkit.ts";
import { buildLigand, type Ligand, type LigandSite } from "./ligand.ts";
import { type Contact, ligandContacts } from "./contacts.ts";
import type { InterfaceSide } from "./interface.ts";
import {
  diagramPoint,
  fitPose,
  type Placed,
  placeResidues,
  type Pose,
  residueSites,
  toPose,
} from "./layout.ts";

/**
 * The story, in seconds: the whole protein, the camera closed in on the
 * ligand's pocket, the pocket alone (the rest of the protein faded), the
 * pocket flattened onto the ligand plane, and the 2D diagram.
 */
export const STORY = createTimeline([
  { name: "context", time: 0 },
  { name: "pocket", time: 2.5 },
  { name: "isolated", time: 4 },
  { name: "flat", time: 6 },
  { name: "diagram", time: 8 },
]);
export const BEAT = Object.fromEntries(
  STORY.beats.map(({ name, time }) => [name, time]),
) as Record<"context" | "pocket" | "isolated" | "flat" | "diagram", number>;

export type ResidueClass =
  | "hydrophobic"
  | "polar"
  | "positive"
  | "negative"
  | "glycine";
export const CLASS: Record<string, ResidueClass> = {
  ALA: "hydrophobic",
  VAL: "hydrophobic",
  LEU: "hydrophobic",
  ILE: "hydrophobic",
  MET: "hydrophobic",
  PHE: "hydrophobic",
  TRP: "hydrophobic",
  PRO: "hydrophobic",
  CYS: "polar",
  SER: "polar",
  THR: "polar",
  ASN: "polar",
  GLN: "polar",
  TYR: "polar",
  HIS: "positive",
  LYS: "positive",
  ARG: "positive",
  ASP: "negative",
  GLU: "negative",
  GLY: "glycine",
};

export interface MorphResidue {
  readonly key: string;
  readonly label: string;
  readonly kind: ResidueClass;
  /** Point indices of its heavy atoms. */
  readonly points: readonly number[];
  readonly disc: Placed;
  readonly contacts: readonly Contact[];
  /** For an interface, the index of its source in `Morph.sides`. */
  readonly side?: number;
}

export interface Morph {
  readonly name: string;
  readonly ligand: Ligand;
  readonly pose: Pose;
  /** The structure in the pose frame, for context representations. */
  readonly data: StructureData;
  readonly contacts: readonly Contact[];
  readonly residues: readonly MorphResidue[];
  /** Points 0..n-1 are ligand atoms in RDKit order; then residue atoms. */
  readonly pointCount: number;
  readonly pointRow: Uint32Array;
  readonly element: readonly string[];
  readonly ligandBonds: readonly { a: number; b: number; order: number }[];
  readonly residueBonds: readonly [number, number][];
  /** Structure row → point index. */
  readonly pointOf: ReadonlyMap<number, number>;
  /** Keys 0, 1 and 2: every point's position, 3 floats each. */
  readonly keys: readonly Float32Array[];
  /** Which keys to blend at a time: `stageAt` splits it into a pair. */
  readonly stage: Curve<number>;
  /**
   * Orbit radius (Å), target (pose frame) and the front cut of the protein
   * (keep depth ≤ cut): the whole protein, the pocket, then the diagram.
   */
  readonly camera: Curve<readonly number[]>;
  /** Contacts the layout could not seat a disc for (none expected). */
  readonly unplaced: readonly string[];
  /** For a protein–protein interface, the sources residues come from. */
  readonly sides?: readonly InterfaceSide[];
}

/** Ligand, contacts, pose, layout and keyframes for one complex. */
export function buildMorph(
  RDKit: RDKitModule,
  source: StructureData,
  site: LigandSite,
  name: string,
  /** Chain groups to colour residues by, such as an MHC's α and β chains. */
  sides?: readonly InterfaceSide[],
): Morph {
  const ligand = buildLigand(RDKit, source, site);
  const tags: Record<string, string> = {};
  for (const side of sides ?? []) {
    for (const id of side.chains) if (side.tag) tags[id] = side.tag;
  }
  const contacts = ligandContacts(source, ligand, tags);
  const pose = fitPose(ligand.xyz, ligand.depiction);
  const P = source.positions;
  const rotated = new Float32Array(P.length);
  for (let i = 0; i < P.length; i += 3) {
    rotated.set(toPose(pose, P[i], P[i + 1], P[i + 2]), i);
  }
  const data = withPositions(source, rotated);
  const at3 = (row: number) =>
    [rotated[3 * row], rotated[3 * row + 1], rotated[3 * row + 2]] as const;
  const flat = (i: number) => diagramPoint(pose, ligand.depiction, i);

  const { atoms, residues: table } = source.topology;
  const sites = residueSites(contacts, flat);
  const byResidue = new Map<number, number[]>();
  for (const row of activeAtoms(source)) {
    if (atoms.element[row] <= 1) continue;
    const r = atoms.residue[row];
    if (!contacts.some((c) => c.residue === r)) continue;
    const list = byResidue.get(r);
    if (list) list.push(row);
    else byResidue.set(r, [row]);
  }
  const inputs = [...sites].map(([key, s]) => {
    const rows = s.contacts.flatMap((c) => c.protein);
    const seed = rows.reduce(
      (
        m,
        row,
      ) => [m[0] + at3(row)[0] / rows.length, m[1] + at3(row)[1] / rows.length],
      [0, 0],
    ) as [number, number];
    return {
      key,
      label: s.contacts[0].label,
      seed,
      sites: s.sites,
      siteAtoms: s.siteAtoms,
      weight: s.weight,
    };
  });
  const placed = placeResidues(
    inputs,
    ligand.names.map((_, i) => flat(i)),
    ligand.bonds.map(({ a, b }) => [a, b] as [number, number]),
  );

  const n = ligand.names.length;
  const pointRow: number[] = [...ligand.rows];
  const element = [...ligand.symbols];
  const residues: MorphResidue[] = placed.map((disc, k) => {
    const entry = sites.get(disc.key)!;
    const r = entry.contacts[0].residue;
    const rows = byResidue.get(r) ?? [];
    const points = rows.map((row) => {
      pointRow.push(row);
      element.push(
        atoms.element[row] === 7
          ? "N"
          : atoms.element[row] === 8
          ? "O"
          : atoms.element[row] === 16
          ? "S"
          : "C",
      );
      return pointRow.length - 1;
    });
    void k;
    return {
      key: disc.key,
      label: inputs[k].label,
      kind: CLASS[table.comp[r]] ?? "polar",
      points,
      disc,
      contacts: entry.contacts,
      side: sides?.findIndex((s) =>
        s.chains.includes(
          source.topology.chains.authId[table.chain[r]],
        )
      ),
    };
  });
  const pointOf = new Map(pointRow.map((row, i) => [row, i]));
  const links = source.topology.links;
  const residueBonds: [number, number][] = [];
  for (let k = 0; links && k < links.count; k++) {
    const a = pointOf.get(links.a[k]), b = pointOf.get(links.b[k]);
    if (a === undefined || b === undefined || a < n || b < n) continue;
    if (atoms.residue[links.a[k]] !== atoms.residue[links.b[k]]) continue;
    residueBonds.push([a, b]);
  }

  const count = pointRow.length;
  const keys = [0, 1, 2].map(() => new Float32Array(3 * count));
  pointRow.forEach((row, i) => {
    const [x, y, z] = at3(row);
    keys[0].set([x, y, z], 3 * i);
    keys[1].set([x, y, 0], 3 * i);
  });
  for (let i = 0; i < n; i++) keys[2].set([...flat(i), 0], 3 * i);
  for (const r of residues) {
    for (const i of r.points) keys[2].set([r.disc.x, r.disc.y, -0.4], 3 * i);
  }
  const { stage, camera } = storyCurves(rotated, source, keys, residues, n);

  return {
    name,
    ligand,
    pose,
    data,
    contacts,
    residues,
    pointCount: count,
    pointRow: Uint32Array.from(pointRow),
    element,
    ligandBonds: ligand.bonds,
    residueBonds,
    pointOf,
    keys,
    stage,
    camera,
    unplaced: placed.filter((p) => p.unplaced).map((p) => p.key),
    sides,
  };
}

/** Keys `a` and `b` and the eased weight between them at `time` seconds. */
export function stageAt(morph: Morph, time: number): [number, number, number] {
  const s = sample(morph.stage, time);
  const a = Math.min(Math.floor(s), morph.keys.length - 2);
  return [a, a + 1, s - a];
}

/** Point `i` at a stage from `stageAt`, as the GPU computes it. */
export function pointAt(
  morph: Morph,
  [a, b, w]: readonly number[],
  i: number,
): [number, number, number] {
  const A = morph.keys[a], B = morph.keys[b];
  return [0, 1, 2].map((k) =>
    A[3 * i + k] + (B[3 * i + k] - A[3 * i + k]) * w
  ) as [number, number, number];
}

/** Every point's position at `time` seconds (a fresh array; for tests). */
export const positionsAt = (morph: Morph, time: number) => {
  const stage = stageAt(morph, time);
  return Array.from(
    { length: morph.pointCount },
    (_, i) => pointAt(morph, stage, i),
  ).flat();
};

/** 0 before `from`, 1 after `to`, cosine between: one shared fade shape. */
export const fade = (time: number, from: number, to: number) => {
  const t = Math.max(0, Math.min(1, (time - from) / (to - from)));
  return 0.5 - 0.5 * Math.cos(Math.PI * t);
};

/**
 * The timeline for three keys of the same points: atoms hold their crystal
 * places while the camera goes from the whole protein (its Cα atoms) to the
 * pocket, then flatten and settle; the camera ends framed on the diagram.
 * Points `0..n-1` are drawn atoms of the diagram (the ligand), if any.
 */
export function storyCurves(
  rotated: Float32Array,
  source: StructureData,
  keys: readonly Float32Array[],
  residues: readonly { readonly disc: Placed }[],
  n: number,
) {
  const { atoms } = source.topology;
  // Atoms stay where the crystal has them until the context has gone.
  // Which keys to blend, as one scalar: 0 is key 0, 1.5 halfway from key 1 to
  // key 2. Points hold at key 0 until the context has gone.
  const stage = createCurve(
    [BEAT.context, BEAT.isolated, BEAT.flat, BEAT.diagram].map((time, k) => ({
      time,
      value: Math.max(0, k - 1),
      ease: "cosine" as const,
    })),
  );
  // Frame the whole protein (its Cα atoms), then close in on the pocket.
  const lo = [Infinity, Infinity, Infinity],
    hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < atoms.count; i++) {
    if (atoms.name[i] !== "CA") continue;
    for (let k = 0; k < 3; k++) {
      lo[k] = Math.min(lo[k], rotated[3 * i + k]);
      hi[k] = Math.max(hi[k], rotated[3 * i + k]);
    }
  }
  const centre = lo.map((v, k) => (v + hi[k]) / 2);
  const whole = 0.95 * Math.max(...hi.map((v, k) => v - lo[k]));
  const reach = (k: Float32Array) => {
    let r = 0;
    for (let i = 0; i < k.length; i += 3) {
      r = Math.max(r, Math.hypot(k[i], k[i + 1]));
    }
    return r;
  };
  const pocket = 1.7 * (reach(keys[0]) + 2);
  // The diagram is framed on its own bounds, discs included, not on the
  // ligand's centre: layouts are lopsided when residues crowd one side.
  const box = [Infinity, Infinity, -Infinity, -Infinity];
  const grow = (x: number, y: number, r: number) => {
    box[0] = Math.min(box[0], x - r), box[1] = Math.min(box[1], y - r);
    box[2] = Math.max(box[2], x + r), box[3] = Math.max(box[3], y + r);
  };
  for (let i = 0; i < n; i++) grow(keys[2][3 * i], keys[2][3 * i + 1], 0);
  for (const r of residues) grow(r.disc.x, r.disc.y, r.disc.radius);
  const middle = [(box[0] + box[2]) / 2, (box[1] + box[3]) / 2];
  // OrbitCamera's vertical fov is π/3; the viewport is at least 1.3:1 wide.
  const diagram = 1.12 *
    Math.max((box[3] - box[1]) / 2, (box[2] - box[0]) / 2 / 1.3) /
    Math.tan(Math.PI / 6);
  // The front cut sweeps in from the protein's surface to just in front of
  // the pocket, so the chain behind and around it stays whole.
  let front = -Infinity;
  for (let i = 2; i < keys[0].length; i += 3) {
    front = Math.max(front, keys[0][i]);
  }
  const open = hi[2] + 3, cut = front + 2.5;
  const camera = createCurve([
    {
      time: BEAT.context,
      value: [whole, centre[0], centre[1], 0, open],
      ease: "cosine" as const,
    },
    { time: BEAT.pocket, value: [pocket, 0, 0, 0, cut] },
    { time: BEAT.flat, value: [pocket, 0, 0, 0, cut], ease: "cosine" as const },
    { time: BEAT.diagram, value: [diagram, middle[0], middle[1], 0, cut] },
  ]);

  return { stage, camera };
}
