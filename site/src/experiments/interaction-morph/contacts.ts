/**
 * Protein–ligand contacts from heavy-atom positions: a TypeScript port of the
 * rules of BindView's `distance_table.ligand_contacts` (MIT, Jakob Steuer;
 * thresholds are PLIP's published defaults, the code is not PLIP's). It is a
 * table of distances, not an interaction analysis: no hydrogens are placed, no
 * angle is checked for a hydrogen bond, and water bridges are not found.
 */
import { activeAtoms, type StructureData } from "@molgpu/table";
import type { Ligand } from "./ligand.ts";

export const HBOND = 3.5, SALT = 4.0, GREASY = 4.0;
export const STACK = 5.5, STACK_ANGLE = 30, OFF_AXIS = 2.0, CATION = 6.0;
export const HALOGEN = 4.0, HALOGEN_ANGLE = 135;
/** Å from a metal at which a ligand or residue atom holds it (BindView). */
export const METAL = 3.0;
/** Metal ions by atomic number: Na Mg K Ca Mn Fe Co Ni Cu Zn Cd Hg. */
const METALS = new Set([11, 12, 19, 20, 25, 26, 27, 28, 29, 30, 48, 80]);
const HALOGEN_AT_ACCEPTOR = [90, 150] as const;
const REACH = 8.0;

export type ContactType =
  | "saltbridge"
  | "hbond"
  | "pi_stacking"
  | "pi_cation"
  | "halogen"
  | "hydrophobic";
const ORDER: Record<ContactType, number> = {
  saltbridge: 0,
  hbond: 1,
  pi_stacking: 2,
  pi_cation: 3,
  halogen: 4,
  hydrophobic: 5,
};

export interface Contact {
  readonly type: ContactType;
  /** Structure residue row of the protein partner. */
  readonly residue: number;
  /** `A:THR670`, the id BindView gives the residue. */
  readonly key: string;
  /** `Thr670`. */
  readonly label: string;
  /** Structure rows of the protein site (an atom, a ring or a charged group). */
  readonly protein: readonly number[];
  /** Ligand atom indices of the ligand site. */
  readonly ligand: readonly number[];
  /** Å, as measured in the structure. */
  readonly distance: number;
  /** For a protein–protein contact, the residue on the other side. */
  readonly partner?: {
    readonly residue: number;
    readonly key: string;
    readonly label: string;
    readonly rows: readonly number[];
  };
}

const AMINO = new Set(
  "ALA ARG ASN ASP CYS GLN GLU GLY HIS ILE LEU LYS MET PHE PRO SER THR TRP TYR VAL"
    .split(" "),
);
const DONORS: Record<string, readonly string[]> = {
  ARG: ["NE", "NH1", "NH2"],
  ASN: ["ND2"],
  GLN: ["NE2"],
  HIS: ["ND1", "NE2"],
  LYS: ["NZ"],
  SER: ["OG"],
  THR: ["OG1"],
  TYR: ["OH"],
  TRP: ["NE1"],
  CYS: ["SG"],
};
const ACCEPTOR_N: Record<string, readonly string[]> = { HIS: ["ND1", "NE2"] };
const POSITIVE: Record<string, readonly string[]> = {
  ARG: ["NE", "NH1", "NH2"],
  LYS: ["NZ"],
  HIS: ["ND1", "NE2"],
};
const NEGATIVE: Record<string, readonly string[]> = {
  ASP: ["OD1", "OD2"],
  GLU: ["OE1", "OE2"],
};
const RINGS: Record<string, readonly (readonly string[])[]> = {
  PHE: [["CG", "CD1", "CE1", "CZ", "CE2", "CD2"]],
  TYR: [["CG", "CD1", "CE1", "CZ", "CE2", "CD2"]],
  TRP: [
    ["CG", "CD1", "NE1", "CE2", "CD2"],
    ["CD2", "CE2", "CZ2", "CH2", "CZ3", "CE3"],
  ],
  HIS: [["CG", "ND1", "CE1", "NE2", "CD2"]],
};
const HALOGENS = new Set(["F", "Cl", "Br", "I"]);

type V3 = [number, number, number];
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const norm = (a: V3) => Math.hypot(a[0], a[1], a[2]);
const mean = (points: V3[]): V3 => {
  const c: V3 = [0, 0, 0];
  for (const p of points) {
    for (let k = 0; k < 3; k++) c[k] += p[k] / points.length;
  }
  return c;
};
const deg = (r: number) => r * 180 / Math.PI;
const angle = (a: V3, b: V3, c: V3) => {
  const u = sub(a, b), v = sub(c, b);
  return deg(
    Math.acos(Math.max(-1, Math.min(1, dot(u, v) / (norm(u) * norm(v))))),
  );
};

/** Ring centre and unit normal (Newell's method; members in ring order). */
export function ringPlane(points: V3[]): { centre: V3; normal: V3 } {
  const centre = mean(points);
  let n: V3 = [0, 0, 0];
  for (let i = 0; i < points.length; i++) {
    const c = cross(
      sub(points[i], centre),
      sub(points[(i + 1) % points.length], centre),
    );
    n = [n[0] + c[0], n[1] + c[1], n[2] + c[2]];
  }
  const l = norm(n) || 1;
  return { centre, normal: [n[0] / l, n[1] / l, n[2] / l] };
}
const offAxis = (p: V3, centre: V3, normal: V3) => {
  const d = sub(p, centre);
  return Math.sqrt(Math.max(dot(d, d) - dot(d, normal) ** 2, 0));
};
const tilt = (a: V3, b: V3) => deg(Math.acos(Math.min(1, Math.abs(dot(a, b)))));

interface Group {
  kind: string;
  atoms: number[];
  centre: number[];
  charge: number;
  rank: number;
}

/** What the ligand is: donors, acceptors, charged groups, aromatic rings. */
export function typeLigand(lig: Ligand) {
  const n = lig.names.length, sym = lig.symbols, nb = lig.neighbors;
  const order = new Map<string, number>();
  for (const { a, b, order: o } of lig.bonds) {
    order.set(`${a}:${b}`, o);
    order.set(`${b}:${a}`, o);
  }
  const inRing = (i: number, size?: number) =>
    lig.rings.some((r) => r.includes(i) && (!size || r.length === size));
  const aromaticBond = (a: number, b: number) =>
    lig.aromatic[a] && lig.aromatic[b] &&
    lig.rings.some((r) => r.includes(a) && r.includes(b));
  const multiple = (a: number, b: number) =>
    (order.get(`${a}:${b}`) ?? 1) >= 2 && !aromaticBond(a, b);
  const amideLike = (i: number) =>
    nb[i].some((j) =>
      lig.aromatic[j] || sym[j] === "S" || sym[j] === "P" ||
      nb[j].some((x) => x !== i && multiple(j, x))
    );
  const terminalO = (j: number) => sym[j] === "O" && nb[j].length === 1;
  const secondAmino = (i: number) =>
    lig.rings.some((r) =>
      r.length === 6 && r.includes(i) &&
      r.some((j) =>
        j !== i && sym[j] === "C" &&
        nb[j].some((x) => sym[x] === "N" && !inRing(x) && lig.hydrogens[x] > 0)
      )
    );
  const hydrogens = [...lig.hydrogens];
  let groups: Group[] = [];
  const single = new Set<number>();
  for (let i = 0; i < n; i++) {
    const s = sym[i], d = nb[i].length;
    if (s === "C") {
      const o = nb[i].filter(terminalO);
      if (o.length === 2 && d === 3) {
        groups.push({
          kind: "carboxylate",
          atoms: [i, ...o],
          centre: o,
          charge: -1,
          rank: 0,
        });
        for (const j of o) hydrogens[j] = 0; // acids are ionized, as BindView does
      }
      const nn = nb[i].filter((j) => sym[j] === "N");
      if (
        nn.length === 3 && d === 3 &&
        (!(lig.aromatic[i] && inRing(i, 6)) || secondAmino(i))
      ) {
        groups.push({
          kind: "guanidinium",
          atoms: [i, ...nn],
          centre: [i],
          charge: 1,
          rank: 0,
        });
      } else if (
        nn.length === 2 && d === 3 && !lig.aromatic[i] &&
        nn.every((j) => !lig.aromatic[j])
      ) {
        groups.push({
          kind: "amidinium",
          atoms: [i, ...nn],
          centre: [i],
          charge: 1,
          rank: 1,
        });
      }
    } else if (s === "P") {
      const o = nb[i].filter((j) => sym[j] === "O");
      if (o.length >= 2) {
        const t = o.filter(terminalO);
        groups.push({
          kind: "phosphate",
          atoms: [i, ...(t.length ? t : o)],
          centre: [i],
          charge: -1,
          rank: o.length >= 3 ? 0 : 1,
        });
      }
    } else if (s === "S") {
      const o = nb[i].filter((j) => sym[j] === "O");
      if (o.length >= 3) {
        groups.push({
          kind: "sulfonate",
          atoms: [i, ...o.filter(terminalO)],
          centre: [i],
          charge: -1,
          rank: 0,
        });
      }
    } else if (s === "N") {
      if (lig.charges[i] > 0 && !nb[i].some((j) => lig.charges[j] < 0)) {
        groups.push({
          kind: "ammonium",
          atoms: [i],
          centre: [i],
          charge: 1,
          rank: 0,
        });
        single.add(i);
      } else if (
        !lig.aromatic[i] && !nb[i].some((j) => multiple(i, j)) &&
        nb[i].every((j) => sym[j] === "C") && !amideLike(i)
      ) {
        groups.push({
          kind: "amine",
          atoms: [i],
          centre: [i],
          charge: 1,
          rank: d === 3 ? 0 : 1,
        });
        single.add(i);
      }
    }
    if (
      lig.charges[i] < 0 && ["O", "N", "S"].includes(s) && !single.has(i) &&
      !groups.some((g) => g.charge < 0 && g.atoms.includes(i))
    ) {
      groups.push({
        kind: "anion",
        atoms: [i],
        centre: [i],
        charge: -1,
        rank: 2,
      });
    }
  }
  groups = groups.filter((g) => g.kind === "anion" || g.rank <= 1);
  groups = groups.filter((g) =>
    !groups.some((h) =>
      h !== g && g.charge * h.charge > 0 && h.atoms.length > g.atoms.length &&
      g.atoms.every((a) => h.atoms.includes(a))
    )
  );
  const donates = (i: number) => hydrogens[i] > 0;
  const accepts = (i: number) => {
    if (sym[i] === "O") return true;
    if (sym[i] !== "N" || hydrogens[i] > 0 || lig.charges[i] > 0) return false;
    return lig.aromatic[i] ? nb[i].length === 2 : !amideLike(i);
  };
  const rings = lig.rings.filter((r) =>
    r.length >= 5 && r.length <= 6 && r.every((i) => lig.aromatic[i])
  );
  return { groups, donates, accepts, rings };
}

const label = (comp: string, seq: string, icode: string) =>
  `${comp[0]}${comp.slice(1).toLowerCase()}${seq}${icode}`;

/**
 * Every contact of `lig` with the amino-acid residues of `data` within 8 Å,
 * other than its own (a peptide's). `tags` names a chain in labels, such as
 * `{ A: "α" }`; untagged pockets that span chains name the chain.
 */
export function ligandContacts(
  data: StructureData,
  lig: Ligand,
  tags: Readonly<Record<string, string>> = {},
): Contact[] {
  const { atoms, residues, chains } = data.topology;
  const P = data.positions;
  const at = (row: number): V3 => [P[3 * row], P[3 * row + 1], P[3 * row + 2]];
  const n = lig.names.length;
  const xyz: V3[] = Array.from({ length: n }, (_, i) => [
    lig.xyz[3 * i],
    lig.xyz[3 * i + 1],
    lig.xyz[3 * i + 2],
  ]);
  const { groups, donates, accepts, rings } = typeLigand(lig);
  const ligRings = rings.map((r) => ({
    atoms: r,
    ...ringPlane(r.map((i) => xyz[i])),
  }));
  const centre = mean(xyz);
  const extent = Math.max(...xyz.map((p) => norm(sub(p, centre))));

  const own = new Set([...lig.rows].map((row) => atoms.residue[row]));
  // Partners, and the polar atoms that make a carbon not greasy.
  const byResidue = new Map<number, number[]>();
  const polar: V3[] = [];
  const metals: V3[] = [];
  for (const row of activeAtoms(data)) {
    if (atoms.element[row] <= 1) continue;
    const p = at(row);
    if (norm(sub(p, centre)) > extent + REACH + 4) continue;
    if (atoms.element[row] === 7 || atoms.element[row] === 8) polar.push(p);
    if (METALS.has(atoms.element[row])) metals.push(p);
    const r = atoms.residue[row];
    if (own.has(r) || !AMINO.has(residues.comp[r])) continue;
    const list = byResidue.get(r);
    if (list) list.push(row);
    else byResidue.set(r, [row]);
  }
  // BindView: two atoms that both lie within 3.0 Å of one metal hold it
  // between them, about 3 Å apart; that is no hydrogen bond.
  const shareMetal = (i: number, row: number) =>
    metals.some((m) =>
      norm(sub(m, xyz[i])) <= METAL && norm(sub(m, at(row))) <= METAL
    );
  const greasy = (row: number) =>
    atoms.element[row] === 6 && !polar.some((q) => norm(sub(q, at(row))) < 1.7);
  const ligGreasy = [...Array(n).keys()].filter((i) =>
    lig.symbols[i] === "C" &&
    !lig.neighbors[i].some((j) =>
      lig.symbols[j] === "N" || lig.symbols[j] === "O"
    )
  );

  const out: Contact[] = [];
  for (const [r, heavy] of byResidue) {
    const dist = xyz.map((p) => heavy.map((row) => norm(sub(p, at(row)))));
    if (Math.min(...dist.flat()) > REACH) continue;
    const name = residues.comp[r];
    const key = `${chains.authId[residues.chain[r]]}:${name}${
      residues.authSeq[r]
    }${residues.insertionCode[r]}`;
    const base = {
      residue: r,
      key,
      label: label(name, residues.authSeq[r], residues.insertionCode[r]),
    };
    const byName = new Map(heavy.map((row, j) => [atoms.name[row], j]));
    const push = (
      type: ContactType,
      protein: number[],
      ligand: number[],
      distance: number,
    ) => out.push({ type, ...base, protein, ligand, distance });

    // Salt bridges: an atom of one charged group to an atom of the other.
    const resGroups: { sign: number; ends: number[] }[] = [];
    for (const [sign, table] of [[1, POSITIVE], [-1, NEGATIVE]] as const) {
      const ends = (table[name] ?? []).map((a) => byName.get(a))
        .filter((j): j is number => j !== undefined);
      if (ends.length) resGroups.push({ sign, ends });
    }
    const salted = new Set<string>();
    for (const g of groups) {
      const bearing = g.atoms.filter((i) =>
        ["N", "O"].includes(lig.symbols[i])
      );
      const sites = bearing.length ? bearing : g.atoms;
      for (const { sign, ends } of resGroups) {
        if (sign * g.charge >= 0) continue;
        const d = Math.min(
          ...sites.flatMap((i) => ends.map((j) => dist[i][j])),
        );
        if (d > SALT) continue;
        for (const i of sites) for (const j of ends) salted.add(`${i}:${j}`);
        push("saltbridge", ends.map((j) => heavy[j]), g.atoms, d);
      }
    }
    // Hydrogen bonds between N and O.
    for (let i = 0; i < n; i++) {
      if (!["N", "O"].includes(lig.symbols[i])) continue;
      heavy.forEach((row, j) => {
        const e = atoms.element[row];
        if (
          (e !== 7 && e !== 8) || dist[i][j] > HBOND ||
          salted.has(`${i}:${j}`) || shareMetal(i, row)
        ) return;
        const atom = atoms.name[row];
        const gives = (atom === "N" && name !== "PRO") ||
          (DONORS[name] ?? []).includes(atom);
        const takes = e === 8 || (ACCEPTOR_N[name] ?? []).includes(atom);
        if ((donates(i) && takes) || (gives && accepts(i))) {
          push("hbond", [row], [i], dist[i][j]);
        }
      });
    }
    // Rings: stacking, and a cation over a ring, both ways.
    const resRings = (RINGS[name] ?? [])
      .filter((ring) => ring.every((a) => byName.has(a)))
      .map((ring) => {
        const rows = ring.map((a) => heavy[byName.get(a)!]);
        return { rows, ...ringPlane(rows.map(at)) };
      });
    for (const ring of ligRings) {
      for (const other of resRings) {
        const apart = norm(sub(ring.centre, other.centre));
        const t = tilt(ring.normal, other.normal);
        const off = Math.min(
          offAxis(ring.centre, other.centre, other.normal),
          offAxis(other.centre, ring.centre, ring.normal),
        );
        if (
          apart <= STACK && off <= OFF_AXIS &&
          (t <= STACK_ANGLE || t >= 90 - STACK_ANGLE)
        ) {
          push("pi_stacking", other.rows, ring.atoms, apart);
        }
      }
      for (const { sign, ends } of resGroups) {
        if (sign < 0) continue;
        const c = mean(ends.map((j) => at(heavy[j])));
        const apart = norm(sub(ring.centre, c));
        if (
          apart <= CATION && offAxis(c, ring.centre, ring.normal) <= OFF_AXIS
        ) {
          push("pi_cation", ends.map((j) => heavy[j]), ring.atoms, apart);
        }
      }
    }
    for (const g of groups) {
      if (g.charge <= 0) continue;
      const c = mean(g.centre.map((i) => xyz[i]));
      for (const other of resRings) {
        const apart = norm(sub(c, other.centre));
        if (
          apart <= CATION && offAxis(c, other.centre, other.normal) <= OFF_AXIS
        ) {
          push("pi_cation", other.rows, g.atoms, apart);
        }
      }
    }
    // A halogen on a carbon, and the closest acceptor it points at.
    for (let i = 0; i < n; i++) {
      if (!HALOGENS.has(lig.symbols[i])) continue;
      const carbon = lig.neighbors[i].find((j) => lig.symbols[j] === "C");
      if (carbon === undefined) continue;
      let best: [number, number] | null = null;
      heavy.forEach((row, j) => {
        if (![7, 8, 16].includes(atoms.element[row]) || dist[i][j] > HALOGEN) {
          return;
        }
        if (angle(xyz[carbon], xyz[i], at(row)) < HALOGEN_ANGLE) return;
        const bound = heavy.filter((m) =>
          m !== row && norm(sub(at(m), at(row))) < 1.9
        );
        if (
          !bound.some((m) => {
            const a = angle(xyz[i], at(row), at(m));
            return a >= HALOGEN_AT_ACCEPTOR[0] && a <= HALOGEN_AT_ACCEPTOR[1];
          })
        ) return;
        if (!best || dist[i][j] < best[0]) best = [dist[i][j], j];
      });
      if (best) push("halogen", [heavy[best[1]]], [i], best[0]);
    }
    // Carbon to carbon: the closest pair of the residue.
    const theirs = heavy.map((row, j) => [row, j] as const).filter(([row]) =>
      greasy(row)
    );
    let closest: [number, number, number] | null = null;
    for (const i of ligGreasy) {
      for (const [, j] of theirs) {
        if (!closest || dist[i][j] < closest[0]) closest = [dist[i][j], i, j];
      }
    }
    if (closest && closest[0] <= GREASY) {
      push("hydrophobic", [heavy[closest[2]]], [closest[1]], closest[0]);
    }
  }
  // When the pocket spans chains (as in a dimer interface), name the chain.
  const chainOf = (c: Contact) => chains.authId[residues.chain[c.residue]];
  const spans = new Set(out.map(chainOf)).size > 1;
  const named = out.map((c) => {
    const tag = tags[chainOf(c)] ?? (spans ? chainOf(c) : "");
    return tag ? { ...c, label: `${c.label} ${tag}` } : c;
  });
  return named.sort((a, b) =>
    ORDER[a.type] - ORDER[b.type] || a.residue - b.residue ||
    a.ligand[0] - b.ligand[0]
  );
}

/** A residue's key (`A:THR670`) and label (`Thr670`, plus its chain's tag). */
function residueId(
  data: StructureData,
  r: number,
  tags: Readonly<Record<string, string>> = {},
) {
  const { residues, chains } = data.topology;
  const id = chains.authId[residues.chain[r]];
  const name = residues.comp[r];
  return {
    residue: r,
    key: `${id}:${name}${residues.authSeq[r]}${residues.insertionCode[r]}`,
    label: `${label(name, residues.authSeq[r], residues.insertionCode[r])}${
      tags[id] ? ` ${tags[id]}` : ""
    }`,
  };
}

/**
 * Every contact across a protein–protein interface, by the same distance rules
 * as `ligandContacts` applied residue to residue: salt bridges, N/O hydrogen
 * bonds (backbone and side-chain donors), ring stacking, cation–π and the
 * closest greasy carbon pair. `residue`, `key`, `label` and `protein` are the
 * first side's (the antibody's); `partner` is the second side's. `ligand` is
 * left empty for the caller to fill. `tags` names a chain in labels, such as
 * `{ A: "L", B: "H" }`.
 */
export function interfaceContacts(
  data: StructureData,
  first: readonly string[],
  second: readonly string[],
  tags: Readonly<Record<string, string>> = {},
): Contact[] {
  const { atoms, residues, chains } = data.topology;
  const P = data.positions;
  const at = (row: number): V3 => [P[3 * row], P[3 * row + 1], P[3 * row + 2]];
  const sides = [new Map<number, number[]>(), new Map<number, number[]>()];
  const byResidue = new Map<number, number[]>();
  for (const row of activeAtoms(data)) {
    if (atoms.element[row] <= 1) continue;
    const r = atoms.residue[row];
    const list = byResidue.get(r);
    if (list) list.push(row);
    else byResidue.set(r, [row]);
    if (!AMINO.has(residues.comp[r])) continue;
    const id = chains.authId[residues.chain[r]];
    const side = first.includes(id) ? 0 : second.includes(id) ? 1 : -1;
    if (side >= 0) sides[side].set(r, byResidue.get(r)!);
  }
  const who = (r: number) => residueId(data, r, tags);
  const polarNear = (r: number) =>
    [r - 1, r, r + 1].flatMap((q) => byResidue.get(q) ?? [])
      .filter((row) => atoms.element[row] === 7 || atoms.element[row] === 8)
      .map(at);
  const greasy = (r: number, heavy: number[]) => {
    const polar = polarNear(r);
    return heavy.filter((row) =>
      atoms.element[row] === 6 &&
      !polar.some((q) => norm(sub(q, at(row))) < 1.7)
    );
  };
  const typed = (r: number, heavy: number[]) => {
    const name = residues.comp[r];
    const byName = new Map(heavy.map((row) => [atoms.name[row], row]));
    const ends = (table: Record<string, readonly string[]>) =>
      (table[name] ?? []).map((a) => byName.get(a))
        .filter((row): row is number => row !== undefined);
    const groups: { sign: number; ends: number[] }[] = [];
    if (ends(POSITIVE).length) groups.push({ sign: 1, ends: ends(POSITIVE) });
    if (ends(NEGATIVE).length) groups.push({ sign: -1, ends: ends(NEGATIVE) });
    const rings = (RINGS[name] ?? [])
      .filter((ring) => ring.every((a) => byName.has(a)))
      .map((ring) => {
        const rows = ring.map((a) => byName.get(a)!);
        return { rows, ...ringPlane(rows.map(at)) };
      });
    const donor = (row: number) =>
      (atoms.name[row] === "N" && name !== "PRO") ||
      (DONORS[name] ?? []).includes(atoms.name[row]);
    const acceptor = (row: number) =>
      atoms.element[row] === 8 ||
      (ACCEPTOR_N[name] ?? []).includes(atoms.name[row]);
    return { groups, rings, donor, acceptor, greasy: greasy(r, heavy) };
  };
  const alpha = (heavy: number[]) =>
    at(heavy.find((row) => atoms.name[row] === "CA") ?? heavy[0]);

  const out: Contact[] = [];
  for (const [r, mine] of sides[0]) {
    const ca = alpha(mine);
    for (const [q, theirs] of sides[1]) {
      if (norm(sub(ca, alpha(theirs))) > 22) continue;
      const dist = mine.map((a) => theirs.map((b) => norm(sub(at(a), at(b)))));
      if (Math.min(...dist.flat()) > REACH) continue;
      const A = typed(r, mine), B = typed(q, theirs);
      const partner = { ...who(q), rows: [] as number[] };
      const push = (
        type: ContactType,
        protein: number[],
        rows: number[],
        distance: number,
      ) =>
        out.push({
          type,
          ...who(r),
          protein,
          ligand: [],
          distance,
          partner: { ...partner, rows },
        });
      const d = (a: number, b: number) => norm(sub(at(a), at(b)));
      const salted = new Set<string>();
      for (const g of A.groups) {
        for (const h of B.groups) {
          if (g.sign * h.sign >= 0) continue;
          const best = Math.min(
            ...g.ends.flatMap((a) => h.ends.map((b) => d(a, b))),
          );
          if (best > SALT) continue;
          for (const a of g.ends) {
            for (const b of h.ends) salted.add(`${a}:${b}`);
          }
          push("saltbridge", g.ends, h.ends, best);
        }
      }
      mine.forEach((a, i) => {
        if (![7, 8].includes(atoms.element[a])) return;
        theirs.forEach((b, j) => {
          if (
            ![7, 8].includes(atoms.element[b]) || dist[i][j] > HBOND ||
            salted.has(`${a}:${b}`)
          ) return;
          if (
            (A.donor(a) && B.acceptor(b)) || (B.donor(b) && A.acceptor(a))
          ) push("hbond", [a], [b], dist[i][j]);
        });
      });
      for (const x of A.rings) {
        for (const y of B.rings) {
          const apart = norm(sub(x.centre, y.centre));
          const t = tilt(x.normal, y.normal);
          const off = Math.min(
            offAxis(x.centre, y.centre, y.normal),
            offAxis(y.centre, x.centre, x.normal),
          );
          if (
            apart <= STACK && off <= OFF_AXIS &&
            (t <= STACK_ANGLE || t >= 90 - STACK_ANGLE)
          ) push("pi_stacking", x.rows, y.rows, apart);
        }
      }
      for (
        const [cations, rings, flip] of [
          [A.groups, B.rings, false],
          [B.groups, A.rings, true],
        ] as const
      ) {
        for (const g of cations) {
          if (g.sign < 0) continue;
          const c = mean(g.ends.map(at));
          for (const ring of rings) {
            const apart = norm(sub(c, ring.centre));
            if (
              apart <= CATION &&
              offAxis(c, ring.centre, ring.normal) <= OFF_AXIS
            ) {
              if (flip) push("pi_cation", ring.rows, g.ends, apart);
              else push("pi_cation", g.ends, ring.rows, apart);
            }
          }
        }
      }
      let closest: [number, number, number] | null = null;
      for (const a of A.greasy) {
        for (const b of B.greasy) {
          const ab = d(a, b);
          if (!closest || ab < closest[0]) closest = [ab, a, b];
        }
      }
      if (closest && closest[0] <= GREASY) {
        push("hydrophobic", [closest[1]], [closest[2]], closest[0]);
      }
    }
  }
  return out.sort((a, b) =>
    ORDER[a.type] - ORDER[b.type] || a.residue - b.residue ||
    a.partner!.residue - b.partner!.residue
  );
}
