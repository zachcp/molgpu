/**
 * Protein–ligand and protein–protein contacts from heavy-atom positions: a
 * TypeScript port of the rules of BindView's `distance_table.ligand_contacts`
 * (MIT, Jakob Steuer; thresholds are PLIP's published defaults, the code is
 * not PLIP's). A table of distances, not an interaction analysis: no hydrogen
 * is placed, no angle is checked for a hydrogen bond, and water bridges are not
 * found. The ligand's chemistry is passed in as data, so any toolkit (or none)
 * can type it.
 */
import type { StructureData } from "./structure-types.ts";
import { activeAtoms } from "./structure-view.ts";

const HBOND = 3.5, SALT = 4.0, GREASY = 4.0;
const STACK = 5.5, STACK_ANGLE = 30, OFF_AXIS = 2.0, CATION = 6.0;
const HALOGEN = 4.0, HALOGEN_ANGLE = 135;
/** Å from a metal at which a ligand or residue atom holds it (BindView). */
const METAL = 3.0;
/** Metal ions by atomic number: Na Mg K Ca Mn Fe Co Ni Cu Zn Cd Hg. */
const METALS = new Set([11, 12, 19, 20, 25, 26, 27, 28, 29, 30, 48, 80]);
const HALOGEN_AT_ACCEPTOR = [90, 150] as const;
const REACH = 8.0;

/** Kind of a contact, in the order `ligandContacts` sorts them. */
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

/**
 * A ligand's chemistry and pose, indexed by ligand atom `0..n-1`. Positions
 * may differ from the structure's (a docked pose of the same molecule).
 */
export interface ContactLigand {
  /** Structure row of each atom; the residues they belong to are not partners. */
  readonly rows: ArrayLike<number>;
  /** Å, 3 per atom. */
  readonly positions: ArrayLike<number>;
  /**
   * Atomic number per heavy atom. Pass no explicit hydrogens: neighbour counts
   * decide groups such as a carboxylate's terminal oxygens.
   */
  readonly elements: ArrayLike<number>;
  /**
   * Bonds between atom indices, as a list like a toolkit's molecule rather
   * than `Bonds` columns. `order` 2 or more is a multiple bond, except
   * between two aromatic atoms of one ring.
   */
  readonly bonds: readonly {
    readonly a: number;
    readonly b: number;
    readonly order: number;
  }[];
  /**
   * Implicit hydrogens per atom; donors carry at least one. Those on a
   * carboxylate's oxygens are ignored: acids count as ionized, as in BindView.
   */
  readonly hydrogens: ArrayLike<number>;
  /** Formal charge per atom. */
  readonly charges: ArrayLike<number>;
  /** Aromatic flag per atom: a boolean, or a nonzero number. */
  readonly aromatic: ArrayLike<boolean | number>;
  /** Rings as atom indices in ring order (the smallest set, as toolkits give). */
  readonly rings: readonly (readonly number[])[];
}

/** One contact between a protein residue and a site of the ligand. */
export interface LigandContact {
  readonly type: ContactType;
  /** Residue row of the protein partner. */
  readonly residue: number;
  /** Structure rows of the protein site: an atom, a ring or a charged group. */
  readonly protein: readonly number[];
  /** Ligand atom indices of the ligand site. */
  readonly ligand: readonly number[];
  /** Å, as measured between the sites. */
  readonly distance: number;
}

/** One contact between residues on the two sides of an interface. */
export interface InterfaceContact {
  readonly type: ContactType;
  /** Residue row on the first side. */
  readonly residue: number;
  /** Structure rows of the first side's site. */
  readonly protein: readonly number[];
  /** The second side's residue row and site rows. */
  readonly partner: {
    readonly residue: number;
    readonly rows: readonly number[];
  };
  /** Å, as measured between the sites. */
  readonly distance: number;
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
/** F, Cl, Br, I. */
const HALOGENS = new Set([9, 17, 35, 53]);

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
function ringPlane(points: V3[]): { centre: V3; normal: V3 } {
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

/** Throw a `RangeError` naming the first `ContactLigand` field out of shape. */
function validate(data: StructureData, lig: ContactLigand) {
  const n = lig.elements.length;
  const fail = (message: string): never => {
    throw new RangeError(`ligandContacts: ${message}`);
  };
  const atom = (i: number) => Number.isInteger(i) && i >= 0 && i < n;
  if (lig.positions.length !== 3 * n) {
    fail(`positions must hold 3 values for each of ${n} atoms`);
  }
  for (let i = 0; i < lig.positions.length; i++) {
    if (!Number.isFinite(lig.positions[i])) {
      fail(`positions[${i}] is not finite`);
    }
  }
  for (
    const [name, column] of [
      ["rows", lig.rows],
      ["hydrogens", lig.hydrogens],
      ["charges", lig.charges],
      ["aromatic", lig.aromatic],
    ] as const
  ) {
    if (column.length !== n) fail(`${name} must hold one value per atom`);
  }
  for (let i = 0; i < n; i++) {
    const row = lig.rows[i];
    if (!Number.isInteger(row) || row < 0 || row >= data.topology.atoms.count) {
      fail(`rows[${i}] is not an atom row of the structure`);
    }
  }
  lig.bonds.forEach(({ a, b }, k) => {
    if (!atom(a) || !atom(b) || a === b) fail(`bonds[${k}] joins no two atoms`);
  });
  lig.rings.forEach((ring, k) => {
    if (
      ring.length < 3 || !ring.every(atom) || new Set(ring).size !== ring.length
    ) {
      fail(`rings[${k}] is not a ring of atoms`);
    }
  });
}

const neighborsOf = (lig: ContactLigand) => {
  const nb: number[][] = Array.from({ length: lig.elements.length }, () => []);
  for (const { a, b } of lig.bonds) {
    nb[a].push(b);
    nb[b].push(a);
  }
  return nb;
};

/** What the ligand is: donors, acceptors, charged groups, aromatic rings. */
function typeLigand(lig: ContactLigand, nb: readonly number[][]) {
  const n = lig.elements.length, sym = lig.elements;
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
      lig.aromatic[j] || sym[j] === 16 || sym[j] === 15 ||
      nb[j].some((x) => x !== i && multiple(j, x))
    );
  const terminalO = (j: number) => sym[j] === 8 && nb[j].length === 1;
  const secondAmino = (i: number) =>
    lig.rings.some((r) =>
      r.length === 6 && r.includes(i) &&
      r.some((j) =>
        j !== i && sym[j] === 6 &&
        nb[j].some((x) => sym[x] === 7 && !inRing(x) && lig.hydrogens[x] > 0)
      )
    );
  const hydrogens = Array.from(lig.hydrogens);
  let groups: Group[] = [];
  const single = new Set<number>();
  for (let i = 0; i < n; i++) {
    const s = sym[i], d = nb[i].length;
    if (s === 6) {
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
      const nn = nb[i].filter((j) => sym[j] === 7);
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
    } else if (s === 15) {
      const o = nb[i].filter((j) => sym[j] === 8);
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
    } else if (s === 16) {
      const o = nb[i].filter((j) => sym[j] === 8);
      if (o.length >= 3) {
        groups.push({
          kind: "sulfonate",
          atoms: [i, ...o.filter(terminalO)],
          centre: [i],
          charge: -1,
          rank: 0,
        });
      }
    } else if (s === 7) {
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
        nb[i].every((j) => sym[j] === 6) && !amideLike(i)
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
      lig.charges[i] < 0 && [7, 8, 16].includes(s) && !single.has(i) &&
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
    if (sym[i] === 8) return true;
    if (sym[i] !== 7 || hydrogens[i] > 0 || lig.charges[i] > 0) return false;
    return lig.aromatic[i] ? nb[i].length === 2 : !amideLike(i);
  };
  const rings = lig.rings.filter((r) =>
    r.length >= 5 && r.length <= 6 && r.every((i) => lig.aromatic[i])
  );
  return { groups, donates, accepts, rings };
}

/**
 * Every contact of `lig` with the amino-acid residues of `data` within 8 Å,
 * other than the residues its own `rows` belong to (a peptide's). Sorted by
 * type, then residue row, then first ligand atom.
 */
export function ligandContacts(
  data: StructureData,
  lig: ContactLigand,
): LigandContact[] {
  const { atoms, residues } = data.topology;
  const P = data.positions;
  const at = (row: number): V3 => [P[3 * row], P[3 * row + 1], P[3 * row + 2]];
  const n = lig.elements.length;
  validate(data, lig);
  const nb = neighborsOf(lig);
  const xyz: V3[] = Array.from({ length: n }, (_, i) => [
    lig.positions[3 * i],
    lig.positions[3 * i + 1],
    lig.positions[3 * i + 2],
  ]);
  const { groups, donates, accepts, rings } = typeLigand(lig, nb);
  const ligRings = rings.map((r) => ({
    atoms: r,
    ...ringPlane(r.map((i) => xyz[i])),
  }));
  const centre = mean(xyz);
  const extent = Math.max(...xyz.map((p) => norm(sub(p, centre))));

  const own = new Set(Array.from(lig.rows, (row) => atoms.residue[row]));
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
    lig.elements[i] === 6 &&
    !nb[i].some((j) => lig.elements[j] === 7 || lig.elements[j] === 8)
  );

  const out: LigandContact[] = [];
  for (const [r, heavy] of byResidue) {
    const dist = xyz.map((p) => heavy.map((row) => norm(sub(p, at(row)))));
    if (Math.min(...dist.flat()) > REACH) continue;
    const name = residues.comp[r];
    const byName = new Map(heavy.map((row, j) => [atoms.name[row], j]));
    const push = (
      type: ContactType,
      protein: number[],
      ligand: readonly number[],
      distance: number,
    ) => out.push({ type, residue: r, protein, ligand: [...ligand], distance });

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
        lig.elements[i] === 7 || lig.elements[i] === 8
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
      if (lig.elements[i] !== 7 && lig.elements[i] !== 8) continue;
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
      if (!HALOGENS.has(lig.elements[i])) continue;
      const carbon = nb[i].find((j) => lig.elements[j] === 6);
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
  return out.sort((a, b) =>
    ORDER[a.type] - ORDER[b.type] || a.residue - b.residue ||
    a.ligand[0] - b.ligand[0]
  );
}

/**
 * Every contact across a protein–protein interface between the amino-acid
 * residues of the chains named (author ids) in `first` and `second`, by the
 * same distance rules as `ligandContacts` applied residue to residue: salt
 * bridges, N/O hydrogen bonds (backbone and side-chain donors), ring stacking,
 * cation–π and the closest greasy carbon pair. `residue` and `protein` are the
 * first side's; `partner` is the second side's. Sorted
 * by type, then residue row, then partner residue row.
 */
export function interfaceContacts(
  data: StructureData,
  first: readonly string[],
  second: readonly string[],
): InterfaceContact[] {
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

  const out: InterfaceContact[] = [];
  for (const [r, mine] of sides[0]) {
    const ca = alpha(mine);
    for (const [q, theirs] of sides[1]) {
      if (norm(sub(ca, alpha(theirs))) > 22) continue;
      const dist = mine.map((a) => theirs.map((b) => norm(sub(at(a), at(b)))));
      if (Math.min(...dist.flat()) > REACH) continue;
      const A = typed(r, mine), B = typed(q, theirs);
      const push = (
        type: ContactType,
        protein: number[],
        rows: number[],
        distance: number,
      ) =>
        out.push({
          type,
          residue: r,
          protein,
          partner: { residue: q, rows },
          distance,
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
    a.partner.residue - b.partner.residue
  );
}
