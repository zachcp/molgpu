/**
 * One complex, three keyframes of the same points, in the pose frame (Å):
 * across, up, towards the reader. Key 0 is the crystal, key 1 the pocket
 * flattened onto the ligand plane, key 2 the diagram: ligand atoms on their
 * RDKit.js depiction, each contact residue gathered into its disc. Everything
 * is renderer-free; the experiment samples it with a scrubbable time.
 */
import { activeAtoms, type StructureData, withPositions } from "@molgpu/table";
import { createCurve, type Curve, sample } from "@molgpu/timeline";
import type { RDKitModule } from "./rdkit.ts";
import { buildLigand, type Ligand, type LigandSite } from "./ligand.ts";
import { type Contact, ligandContacts } from "./contacts.ts";
import {
  diagramPoint,
  fitPose,
  type Placed,
  placeResidues,
  type Pose,
  residueSites,
  toPose,
} from "./layout.ts";

/** Seconds of each keyframe: crystal, flattened, diagram. */
export const KEYS = [0, 2, 4] as const;

export type ResidueClass =
  | "hydrophobic"
  | "polar"
  | "positive"
  | "negative"
  | "glycine";
const CLASS: Record<string, ResidueClass> = {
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
  readonly keys: readonly Float32Array[];
  readonly curve: Curve<readonly number[]>;
  /** Contacts the layout could not seat a disc for (none expected). */
  readonly unplaced: readonly string[];
}

/** Ligand, contacts, pose, layout and keyframes for one complex. */
export function buildMorph(
  RDKit: RDKitModule,
  source: StructureData,
  site: LigandSite,
  name: string,
): Morph {
  const ligand = buildLigand(RDKit, source, site);
  const contacts = ligandContacts(source, ligand);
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
  const curve = createCurve(
    keys.map((value, k) => ({
      time: KEYS[k],
      value: Array.from(value),
      ease: "cosine" as const,
    })),
  );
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
    curve,
    unplaced: placed.filter((p) => p.unplaced).map((p) => p.key),
  };
}

/** Point positions at `time` seconds (a fresh array). */
export const positionsAt = (morph: Morph, time: number) =>
  sample(morph.curve, time) as readonly number[];

/** 0 before `from`, 1 after `to`, cosine between: one shared fade shape. */
export const fade = (time: number, from: number, to: number) => {
  const t = Math.max(0, Math.min(1, (time - from) / (to - from)));
  return 0.5 - 0.5 * Math.cos(Math.PI * t);
};
