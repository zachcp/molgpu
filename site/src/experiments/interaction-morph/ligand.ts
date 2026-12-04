/**
 * The ligand as a molecule, from the loaded structure alone: its heavy atoms,
 * and the bond orders the file declares (mmCIF `chem_comp_bond`, which
 * `structureFromBcif` lowers into `topology.links`). RDKit.js sanitizes that
 * graph and draws it in 2D with CoordGen. RDKit atom `i` is structure row
 * `rows[i]`, so names and rows carry through without a substructure match.
 */
import {
  activeAtoms,
  attributeColumn,
  BOND_FLAGS,
  elementSymbolForAtomicNumber,
  type StructureData,
} from "@molgpu/table";
import type { RDKitModule } from "./rdkit.ts";

/**
 * A ligand residue by its author ids, as a PDB entry names it; or, without
 * `comp` and `seq`, a whole peptide chain (such as one an MHC presents).
 */
export interface LigandSite {
  readonly comp?: string;
  readonly chain: string;
  readonly seq?: string;
}

/** `STI`, or `chain C` for a peptide. */
export const siteName = (site: LigandSite) =>
  site.comp ?? `chain ${site.chain}`;

export interface Ligand {
  readonly residue: number;
  /** Structure row of each ligand heavy atom, in RDKit atom order. */
  readonly rows: Uint32Array;
  readonly names: readonly string[];
  readonly symbols: readonly string[];
  /** Crystal coordinates, Å, 3 per atom. */
  readonly xyz: Float64Array;
  /** Kekulé bonds as RDKit perceives them. */
  readonly bonds: readonly { a: number; b: number; order: number }[];
  readonly neighbors: readonly number[][];
  readonly hydrogens: readonly number[];
  readonly charges: readonly number[];
  readonly aromatic: readonly boolean[];
  readonly rings: readonly number[][];
  /** 2D depiction from CoordGen, in bond lengths (bond = 1), y up. */
  readonly depiction: Float64Array;
  readonly smiles: string;
}

const pad = (value: string | number, width: number) =>
  String(value).padStart(width);

/**
 * The heavy atoms of `site` (first model, primary altloc) in row order; for a
 * peptide chain, those of its polymeric amino-acid residues with a Cα.
 */
export function ligandRows(data: StructureData, site: LigandSite): number[] {
  const { atoms, residues, chains } = data.topology;
  const peptide = new Set<number>();
  if (site.comp === undefined) {
    for (const atom of activeAtoms(data)) {
      const r = atoms.residue[atom];
      const entity = chains.entityType?.[residues.chain[r]];
      if (
        atoms.name[atom] === "CA" && atoms.element[atom] === 6 &&
        residues.polymer[r] === "protein" && (!entity || entity === "polymer")
      ) peptide.add(r);
    }
  }
  const rows: number[] = [];
  for (const atom of activeAtoms(data)) {
    const residue = atoms.residue[atom];
    if (
      atoms.element[atom] > 1 &&
      chains.authId[residues.chain[residue]] === site.chain &&
      (site.comp === undefined
        ? peptide.has(residue)
        : residues.comp[residue] === site.comp &&
          residues.authSeq[residue] === site.seq)
    ) rows.push(atom);
  }
  if (!rows.length) {
    throw new Error(`No ${siteName(site)} ${site.seq ?? ""} in structure`);
  }
  return rows;
}

/** MDL molblock of the ligand with the file's own bond orders and charges. */
export function ligandMolblock(data: StructureData, rows: number[]): string {
  const { atoms, links, residues } = data.topology;
  const index = new Map(rows.map((row, i) => [row, i]));
  const bonds: [number, number, number][] = [];
  const bonded = new Set<string>();
  const add = (a: number, b: number, order: number) => {
    const key = `${Math.min(a, b)}:${Math.max(a, b)}`;
    if (bonded.has(key)) return;
    bonded.add(key);
    bonds.push([a, b, order]);
  };
  for (let k = 0; links && k < links.count; k++) {
    const a = index.get(links.a[k]), b = index.get(links.b[k]);
    if (
      a !== undefined && b !== undefined && links.order[k] &&
      links.flags[k] & (BOND_FLAGS.covalent | BOND_FLAGS.disulfide)
    ) {
      add(a, b, links.order[k]);
    }
  }
  if (!bonds.length) {
    throw new Error(
      "The structure declares no covalent bond orders for this ligand",
    );
  }
  // Fill in omitted backbone links only between consecutive positions in
  // the same polymer chain. Adjacent table rows may span a gap or a chain break.
  const P = data.positions;
  const nitrogen = new Map<string, number>();
  for (const row of rows) {
    const r = atoms.residue[row];
    if (
      atoms.name[row] === "N" && atoms.element[row] === 7 &&
      residues.polymer[r] === "protein" && residues.labelSeq[r] > 0
    ) nitrogen.set(`${residues.chain[r]}:${residues.labelSeq[r]}`, row);
  }
  for (const row of rows) {
    const r = atoms.residue[row];
    if (
      atoms.name[row] !== "C" || atoms.element[row] !== 6 ||
      residues.polymer[r] !== "protein" || residues.labelSeq[r] <= 0
    ) continue;
    const next = nitrogen.get(
      `${residues.chain[r]}:${residues.labelSeq[r] + 1}`,
    );
    if (
      next !== undefined &&
      Math.hypot(
          P[3 * row] - P[3 * next],
          P[3 * row + 1] - P[3 * next + 1],
          P[3 * row + 2] - P[3 * next + 2],
        ) < 2
    ) add(index.get(row)!, index.get(next)!, 1);
  }
  const charge = attributeColumn(data, "formalCharge")?.values;
  const charged = rows.map((row, i) => [i, charge?.[row] ?? 0])
    .filter(([, c]) => c !== 0);
  return [
    "ligand",
    "  molgpu",
    "",
    `${pad(rows.length, 3)}${
      pad(bonds.length, 3)
    }  0  0  0  0  0  0  0  0999 V2000`,
    ...rows.map((row) =>
      [0, 1, 2].map((k) => pad(P[3 * row + k].toFixed(4), 10)).join("") +
      ` ${elementSymbolForAtomicNumber(atoms.element[row]).padEnd(3)}` +
      " 0  0  0  0  0  0  0  0  0  0  0  0"
    ),
    ...bonds.map(([a, b, o]) =>
      `${pad(a + 1, 3)}${pad(b + 1, 3)}${pad(o, 3)}  0`
    ),
    ...(charged.length
      ? [
        `M  CHG${pad(charged.length, 3)}${
          charged.map(([i, c]) => `${pad(i + 1, 4)}${pad(c, 4)}`).join("")
        }`,
      ]
      : []),
    "M  END",
  ].join("\n");
}

interface RDKitJson {
  molecules: {
    atoms: { z?: number; impHs?: number; chg?: number }[];
    bonds: { atoms: [number, number]; bo?: number }[];
    conformers: { coords: number[][] }[];
    extensions: { aromaticAtoms?: number[]; atomRings?: number[][] }[];
  }[];
}

/** Type and depict one ligand of `data`. */
export function buildLigand(
  RDKit: RDKitModule,
  data: StructureData,
  site: LigandSite,
): Ligand {
  const rows = ligandRows(data, site);
  const mol = RDKit.get_mol(ligandMolblock(data, rows));
  if (!mol || !mol.is_valid()) {
    mol?.delete();
    throw new Error(`RDKit.js could not sanitize ${siteName(site)}`);
  }
  try {
    const smiles = mol.get_smiles();
    mol.set_new_coords(true);
    const json = (JSON.parse(mol.get_json()) as RDKitJson).molecules[0];
    const n = rows.length;
    const { atoms } = data.topology;
    const neighbors: number[][] = Array.from({ length: n }, () => []);
    const bonds = json.bonds.map(({ atoms: [a, b], bo = 1 }) => {
      neighbors[a].push(b);
      neighbors[b].push(a);
      return { a, b, order: bo };
    });
    const aromaticSet = new Set(json.extensions[0]?.aromaticAtoms ?? []);
    const xyz = new Float64Array(3 * n);
    rows.forEach((row, i) => {
      for (let k = 0; k < 3; k++) xyz[3 * i + k] = data.positions[3 * row + k];
    });
    return {
      residue: atoms.residue[rows[0]],
      rows: Uint32Array.from(rows),
      // A peptide's atoms are named with their residue: `Gly1 N`.
      names: rows.map((row) => {
        const r = atoms.residue[row];
        const comp = data.topology.residues.comp[r];
        return site.comp === undefined
          ? `${comp[0]}${comp.slice(1).toLowerCase()}${
            data.topology.residues.authSeq[r]
          } ${atoms.name[row]}`
          : atoms.name[row];
      }),
      symbols: json.atoms.map(({ z = 6 }) => elementSymbolForAtomicNumber(z)),
      xyz,
      bonds,
      neighbors,
      hydrogens: json.atoms.map(({ impHs = 0 }) => impHs),
      charges: json.atoms.map(({ chg = 0 }) => chg),
      aromatic: json.atoms.map((_, i) => aromaticSet.has(i)),
      rings: json.extensions[0]?.atomRings ?? [],
      depiction: Float64Array.from(
        json.conformers[0].coords.flatMap(([x, y]) => [x, y]),
      ),
      smiles,
    };
  } finally {
    mol.delete();
  }
}

/**
 * `ligand` in another pose of the same molecule, such as a docked one, given
 * as a molblock. RDKit.js matches the structure's ligand onto it by graph, so
 * atom `i` keeps its name, row and typing and takes the pose's coordinates;
 * contacts can then be typed against the same receptor. Throws when the pose
 * is another molecule.
 */
export function reposeLigand(
  RDKit: RDKitModule,
  data: StructureData,
  ligand: Ligand,
  pose: string,
): Ligand {
  const query = RDKit.get_mol(ligandMolblock(data, [...ligand.rows]));
  const target = RDKit.get_mol(pose);
  try {
    if (!query?.is_valid() || !target?.is_valid()) {
      throw new Error("RDKit.js could not read the pose");
    }
    const coords = (JSON.parse(target.get_json()) as RDKitJson).molecules[0]
      .conformers[0].coords;
    // Of the symmetric matches (a ring flipped), the one nearest the
    // structure's atoms, so names stay where the crystal has them.
    const spread = (match: number[]) =>
      match.reduce(
        (sum, k, i) =>
          sum + [0, 1, 2].reduce(
            (s, d) => s + (coords[k][d] - ligand.xyz[3 * i + d]) ** 2,
            0,
          ),
        0,
      );
    const matches = (JSON.parse(
      target.get_substruct_matches(query, JSON.stringify({ uniquify: false })),
    ) as { atoms: number[] }[]).map((m) => m.atoms);
    if (!matches.length || coords.length !== matches[0].length) {
      throw new Error("The pose is not the same molecule as the ligand");
    }
    const match = matches.reduce((a, b) => spread(b) < spread(a) ? b : a);
    return {
      ...ligand,
      xyz: Float64Array.from(match.flatMap((k) => coords[k].slice(0, 3))),
    };
  } finally {
    query?.delete();
    target?.delete();
  }
}
