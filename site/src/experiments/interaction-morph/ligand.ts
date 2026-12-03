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
 * peptide chain, those of its amino-acid residues (the ones with a Cα).
 */
export function ligandRows(data: StructureData, site: LigandSite): number[] {
  const { atoms, residues, chains } = data.topology;
  const peptide = new Set<number>();
  if (site.comp === undefined) {
    for (const atom of activeAtoms(data)) {
      if (atoms.name[atom] === "CA") peptide.add(atoms.residue[atom]);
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
  const { atoms, links } = data.topology;
  const index = new Map(rows.map((row, i) => [row, i]));
  const bonds: [number, number, number][] = [];
  for (let k = 0; links && k < links.count; k++) {
    const a = index.get(links.a[k]), b = index.get(links.b[k]);
    if (a !== undefined && b !== undefined && links.order[k]) {
      bonds.push([a, b, links.order[k]]);
    }
  }
  // A peptide's chem_comp_bond rows are per residue: the peptide bonds that
  // join them are the polymer's, made here where C(i) and N(i+1) are bonded
  // in the structure.
  const P = data.positions;
  const byName = new Map(rows.map((row) => [
    `${atoms.residue[row]}:${atoms.name[row]}`,
    row,
  ]));
  for (const row of rows) {
    if (atoms.name[row] !== "C") continue;
    const next = byName.get(`${atoms.residue[row] + 1}:N`);
    if (
      next !== undefined &&
      Math.hypot(
          P[3 * row] - P[3 * next],
          P[3 * row + 1] - P[3 * next + 1],
          P[3 * row + 2] - P[3 * next + 2],
        ) < 2
    ) bonds.push([index.get(row)!, index.get(next)!, 1]);
  }
  if (!bonds.length) {
    throw new Error(
      "The structure declares no bond orders for this ligand (no chem_comp_bond)",
    );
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
