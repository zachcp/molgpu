/**
 * Contacts from `@molgpu/table`, named for this experiment: each residue gets
 * BindView's id (`A:THR670`) and a label (`Thr670`, plus its chain's tag). The
 * ligand's typing comes from RDKit.js (see `ligand.ts`).
 */
import {
  atomicNumberForSymbol,
  type ContactLigand,
  type InterfaceContact,
  interfaceContacts as findInterfaceContacts,
  type LigandContact,
  ligandContacts as findLigandContacts,
  type StructureData,
} from "@molgpu/table";
import type { Ligand } from "./ligand.ts";

export type { ContactType } from "@molgpu/table";

interface Named {
  /** `A:THR670`, the id BindView gives the residue. */
  readonly key: string;
  /** `Thr670`, with its chain's tag when it has one. */
  readonly label: string;
}
/**
 * A ligand contact, or an interface contact whose `ligand` the morph fills
 * with its partner's points.
 */
export interface Contact extends LigandContact, Named {
  readonly partner?: InterfaceContact["partner"] & Named;
}

/** The ligand as `@molgpu/table` takes it. */
export const contactLigand = (lig: Ligand): ContactLigand => ({
  rows: lig.rows,
  positions: lig.xyz,
  elements: lig.symbols.map((s) => atomicNumberForSymbol(s)),
  bonds: lig.bonds,
  hydrogens: lig.hydrogens,
  charges: lig.charges,
  aromatic: lig.aromatic,
  rings: lig.rings,
});

const named = (data: StructureData, r: number, tag = ""): Named => {
  const { residues, chains } = data.topology;
  const comp = residues.comp[r], seq = residues.authSeq[r];
  const icode = residues.insertionCode[r];
  return {
    key: `${chains.authId[residues.chain[r]]}:${comp}${seq}${icode}`,
    label: `${comp[0]}${comp.slice(1).toLowerCase()}${seq}${icode}${
      tag ? ` ${tag}` : ""
    }`,
  };
};

/**
 * Contacts of `lig` with the protein. `tags` names a chain in labels, such as
 * `{ A: "α" }`; untagged pockets that span chains name the chain.
 */
export function ligandContacts(
  data: StructureData,
  lig: Ligand,
  tags: Readonly<Record<string, string>> = {},
): Contact[] {
  const { residues, chains } = data.topology;
  const found = findLigandContacts(data, contactLigand(lig));
  const chainOf = (c: LigandContact) =>
    chains.authId[residues.chain[c.residue]];
  const spans = new Set(found.map(chainOf)).size > 1;
  return found.map((c) => ({
    ...c,
    ...named(data, c.residue, tags[chainOf(c)] ?? (spans ? chainOf(c) : "")),
  }));
}

/** Contacts across an interface; `tags` names chains, such as `{ A: "L" }`. */
export function interfaceContacts(
  data: StructureData,
  first: readonly string[],
  second: readonly string[],
  tags: Readonly<Record<string, string>> = {},
): Contact[] {
  const { residues, chains } = data.topology;
  const tag = (r: number) => tags[chains.authId[residues.chain[r]]];
  return findInterfaceContacts(data, first, second).map((c) => ({
    ...c,
    ...named(data, c.residue, tag(c.residue)),
    ligand: [],
    partner: {
      ...c.partner,
      ...named(data, c.partner.residue, tag(c.partner.residue)),
    },
  }));
}
