import { use } from "@use-gpu/live";
import { where } from "@molgpu/select";
import {
  activeAtoms,
  BOND_FLAGS,
  type ContactType,
  coordinateBounds,
  createStructure,
  ligandContacts,
  type StructureData,
} from "@molgpu/table";
import {
  BallAndStick,
  Cartoon,
  PickingProvider,
  Spacefill,
  Structure,
  usePicking,
} from "@molgpu/viewer";
import structureUrl from "../../assets/ligand-pose/8eye.bcif?url";
import predicted from "../../assets/ligand-pose/x4i-diffdock.json" with {
  type: "json",
};
import { loadStructure } from "../demos/data.ts";
import { disposeViewer, mountViewer } from "../demos/viewer.tsx";
import type { Experiment } from "../pages/experiments.tsx";
import { loadRDKit } from "./interaction-morph/rdkit.ts";
import {
  buildLigand,
  ligandMolblock,
  reposeLigand,
} from "./interaction-morph/ligand.ts";
import { contactLigand } from "./interaction-morph/contacts.ts";

const selector = "#ligand-pose-viewport";
const cutoff = 4;
const modes = ["Overlay", "Experimental", "Predicted"] as const;
const experimentalColor = [0.24, 0.88, 0.80, 1];
const predictedColor = [1, 0.55, 0.20, 1];
const X4I = { comp: "X4I", chain: "A", seq: "1106" };
/** Short names for a table cell; the full name is the cell's title. */
const KINDS: Record<ContactType, [string, string]> = {
  hbond: ["HB", "hydrogen bond"],
  saltbridge: ["SB", "salt bridge"],
  pi_stacking: ["π", "π–π stacking"],
  pi_cation: ["π+", "π–cation"],
  halogen: ["X", "halogen bond"],
  hydrophobic: ["HP", "hydrophobic"],
};
type Kinds = Map<number, Set<ContactType>>;

/**
 * Typed contacts of each pose with the experimental receptor, by residue row:
 * the crystal ligand from 8EYE's own bond table, and the same molecule moved
 * onto the DiffDock pose by matching their bond graphs with RDKit.js.
 */
async function typedContacts(data: StructureData, prediction: StructureData) {
  const RDKit = await loadRDKit();
  const ligand = buildLigand(RDKit, data, X4I);
  const docked = reposeLigand(
    RDKit,
    data,
    ligand,
    ligandMolblock(
      prediction,
      [...Array(prediction.topology.atoms.count).keys()],
    ),
  );
  const byResidue = (lig: typeof ligand): Kinds => {
    const kinds: Kinds = new Map();
    for (const c of ligandContacts(data, contactLigand(lig))) {
      const set = kinds.get(c.residue) ?? new Set();
      set.add(c.type);
      kinds.set(c.residue, set);
    }
    return kinds;
  };
  return { experimental: byResidue(ligand), predicted: byResidue(docked) };
}

function predictedLigand() {
  const { elements, positions, bonds } = predicted;
  const count = elements.length;
  const ids = elements.map((_, i) => String(i + 1));
  return createStructure({
    positions: Float32Array.from(positions.flat()),
    topology: {
      atoms: {
        count,
        id: ids,
        name: ids,
        altloc: ids.map(() => ""),
        residue: new Uint32Array(count),
        element: Uint8Array.from(elements),
        occupancy: new Float32Array(count).fill(1),
        bfactor: new Float32Array(count),
      },
      residues: {
        count: 1,
        chain: Uint32Array.of(0),
        labelSeq: Int32Array.of(-1),
        authSeq: ["1106"],
        insertionCode: [""],
        comp: ["X4I"],
        polymer: ["other"],
      },
      chains: {
        count: 1,
        model: Int32Array.of(1),
        labelId: ["A"],
        authId: ["A"],
      },
      bonds: {
        count: bonds.length,
        a: Uint32Array.from(bonds, ([a]) => a),
        b: Uint32Array.from(bonds, ([, b]) => b),
        order: Uint8Array.from(bonds, ([, , order]) => order),
        source: bonds.map(() => "explicit"),
      },
      // The same bonds as declared chemistry, for RDKit.js.
      links: {
        count: bonds.length,
        a: Uint32Array.from(bonds, ([a]) => a),
        b: Uint32Array.from(bonds, ([, b]) => b),
        order: Uint8Array.from(bonds, ([, , order]) => order),
        flags: new Uint8Array(bonds.length).fill(BOND_FLAGS.covalent),
        source: bonds.map(() => "component" as const),
      },
      instances: {
        count: 1,
        chain: Uint32Array.of(0),
        operatorId: ["1"],
        transform: Float64Array.of(
          1,
          0,
          0,
          0,
          0,
          1,
          0,
          0,
          0,
          0,
          1,
          0,
          0,
          0,
          0,
          1,
        ),
      },
    },
  });
}

function pocket(
  data: StructureData,
  prediction: StructureData,
  /** Residue rows kept beyond the cutoff: they have a typed contact. */
  typed: ReadonlySet<number> = new Set(),
) {
  const { atoms, residues, chains } = data.topology;
  const receptor = new Map<number, number[]>();
  const ligand = new Set<number>();
  for (const atom of activeAtoms(data, { model: 1, altloc: "primary" })) {
    const row = atoms.residue[atom];
    if (
      atoms.element[atom] <= 1 || chains.authId[residues.chain[row]] !== "A"
    ) {
      continue;
    }
    if (residues.polymer[row] === "protein") {
      const group = receptor.get(row);
      if (group) group.push(atom);
      else receptor.set(row, [atom]);
    } else if (
      residues.comp[row] === "X4I" && residues.authSeq[row] === "1106"
    ) {
      ligand.add(atom);
    }
  }
  if (ligand.size !== prediction.topology.atoms.count) {
    throw new Error("8EYE does not contain the expected X4I heavy atoms");
  }
  const reference = [...ligand].flatMap((atom) =>
    Array.from(data.positions.slice(3 * atom, 3 * atom + 3))
  );
  const nearest = (rows: number[], points: ArrayLike<number>) => {
    let squared = Infinity;
    for (const atom of rows) {
      const i = 3 * atom;
      for (let j = 0; j < points.length; j += 3) {
        const dx = data.positions[i] - points[j];
        const dy = data.positions[i + 1] - points[j + 1];
        const dz = data.positions[i + 2] - points[j + 2];
        squared = Math.min(squared, dx * dx + dy * dy + dz * dz);
      }
    }
    return Math.sqrt(squared);
  };
  const contacts = [];
  for (const [row, rows] of receptor) {
    const experimental = nearest(rows, reference);
    const predicted = nearest(rows, prediction.positions);
    if (Math.min(experimental, predicted) > cutoff && !typed.has(row)) {
      continue;
    }
    contacts.push({
      row,
      name: `${residues.comp[row]} ${residues.authSeq[row]}${
        residues.insertionCode[row]
      }`,
      experimental,
      predicted,
      change: experimental > cutoff
        ? "Gained"
        : predicted > cutoff
        ? "Lost"
        : "Retained",
    });
  }
  return { ligand, contacts, receptor };
}

const PickContact = ({ onPick }: { onPick: (atom: number) => void }) => {
  usePicking({ onPick: (hit) => hit && onPick(hit.atom) });
  return null;
};

export const experiment: Experiment = {
  title: "Ligand pose inspector",
  summary:
    "Overlay the crystal and DiffDock poses of X4I in 8EYE. See which nearby protein residues each pose contacts.",
  mount(host) {
    let live = true;
    host.innerHTML = `<style>
      .experiment:has(.pose-inspector) h1 { font-size: clamp(1.9rem, 4vw, 3.15rem); }
      .experiment-canvas:has(.pose-inspector) { height: auto; overflow: visible; touch-action: auto; background: #0c1525; }
      .pose-inspector { display: grid; grid-template-columns: minmax(0, 1.6fr) minmax(0, 1fr); gap: 1px; background: #263449; border: 1px solid #263449; border-radius: 12px; overflow: hidden; }
      .pose-scene, .pose-side, .pose-notes { min-width: 0; background: #0c1525; }
      .pose-toolbar, .pose-notes, .pose-side { padding: .9rem 1rem; }
      .pose-toolbar { display: flex; flex-wrap: wrap; gap: .5rem; align-items: center; }
      .pose-toolbar button, .pose-results button { position: static; background: #142237; color: #dce8f7; border: 1px solid #354760; border-radius: 6px; font-size: .88rem; }
      .pose-toolbar button:hover, .pose-results button:hover { background: #20324c; }
      .pose-toolbar button[aria-pressed=true], .pose-results button[aria-pressed=true] { background: #233a54; border-color: #9cc9f3; color: #fff; }
      .pose-viewport { position: relative; height: clamp(330px, 53vh, 510px); touch-action: none; }
      .pose-hint, .pose-caption, .pose-notes { color: #a9bad0; font-size: .88rem; }
      .pose-hint { margin: .65rem 1rem; }
      .pose-side h2 { margin: 0; font-size: 1.15rem; }
      .pose-caption { margin: .45rem 0 .8rem; }
      .pose-results { position: relative; overflow: auto; max-height: clamp(265px, 45vh, 430px); display: grid; align-content: start; gap: .25rem; }
      .pose-row, .pose-results button { display: grid; grid-template-columns: minmax(4.6rem, 1.2fr) .7fr .7fr minmax(3.8rem, .8fr); gap: .35rem; align-items: center; text-align: left; padding: .45rem .55rem; font-variant-numeric: tabular-nums; }
      .pose-row { color: #a9bad0; font-size: .78rem; }
      .pose-retained { color: #aacaf0; } .pose-lost { color: #fad299; } .pose-gained { color: #98edca; }
      .pose-experimental { color: #64eee0; } .pose-predicted { color: #ffb278; }
      .pose-kinds { display: block; font-size: .72rem; color: #8fa4bf; }
      .pose-notes { grid-column: 1 / -1; margin: 0; }
      @media (max-width: 760px) { .pose-inspector { grid-template-columns: 1fr; } .pose-viewport { height: 350px; } }
    </style>
    <section class="pose-inspector" aria-label="8EYE ligand comparison">
      <div class="pose-scene">
        <div class="pose-toolbar" role="group" aria-label="Ligand pose">
          ${
      modes.map((mode) =>
        `<button type="button" aria-pressed="${
          mode === "Overlay"
        }" disabled>${mode}</button>`
      ).join("")
    }
        </div>
        <div id="ligand-pose-viewport" class="pose-viewport"></div>
        <p class="pose-hint"><span class="pose-experimental">● Experimental X4I</span> · <span class="pose-predicted">● DiffDock rank 1</span> · Drag to orbit, scroll to zoom.</p>
      </div>
      <div class="pose-side">
        <h2>Pocket contacts · chain A</h2>
        <p class="pose-caption" role="status">Loading 8EYE…</p>
        <div class="pose-row" aria-hidden="true"><span>Residue</span><span>Exp. Å</span><span>Pred. Å</span><span>Change</span></div>
        <div class="pose-results" role="group" aria-label="Pocket contact residues"></div>
      </div>
      <p class="pose-notes"><a href="https://www.rcsb.org/structure/8EYE">RCSB PDB 8EYE</a> · <a href="https://doi.org/10.5281/zenodo.19138652">PoseBench / Morehead et al. (CC BY 4.0)</a>. Both poses are displayed against the experimental receptor. A distance contact is not a chemical bond or a measure of affinity.</p>
    </section>`;
    const status = host.querySelector<HTMLElement>(".pose-caption")!;
    const results = host.querySelector<HTMLElement>(".pose-results")!;
    const modeButtons = [
      ...host.querySelectorAll<HTMLButtonElement>(".pose-toolbar button"),
    ];
    void loadStructure(structureUrl, "8EYE").then(async (data) => {
      if (!live) return;
      const prediction = predictedLigand();
      // Typed contacts need RDKit.js from its CDN; without it, distances only.
      const typed = await typedContacts(data, prediction).catch((error) => {
        console.warn("Typed contacts unavailable:", error);
        return null;
      });
      if (!live) return;
      const none = new Set<ContactType>();
      const kindsOf = (row: number) => ({
        experimental: typed?.experimental.get(row) ?? none,
        predicted: typed?.predicted.get(row) ?? none,
      });
      const { ligand, contacts: near, receptor } = pocket(
        data,
        prediction,
        new Set([
          ...typed?.experimental.keys() ?? [],
          ...typed?.predicted.keys() ?? [],
        ]),
      );
      // A contact type one pose makes and the other does not is a change,
      // even where both poses stay within the cutoff.
      const contacts = near.map((c) => {
        const { experimental, predicted } = kindsOf(c.row);
        const change = [...experimental].some((k) => !predicted.has(k))
          ? "Lost"
          : [...predicted].some((k) => !experimental.has(k))
          ? "Gained"
          : c.change;
        return { ...c, change };
      });
      const camera = {
        target: coordinateBounds(data, Uint32Array.from(ligand))!.center as [
          number,
          number,
          number,
        ],
        radius: 33,
      };
      const atomsOf = (key: string, rows: Set<number>) =>
        where("atom", key, (_, atom) => rows.has(atom), ["topology"]);
      const receptorAtoms = atomsOf(
        "pose:receptor",
        new Set([...receptor.values()].flat()),
      );
      const experimentalAtoms = atomsOf("pose:experimental", ligand);
      const contactAtoms = atomsOf(
        "pose:contacts",
        new Set(contacts.flatMap(({ row }) => receptor.get(row)!)),
      );
      let mode: typeof modes[number] = "Overlay";
      let selected: number | undefined;
      const buttons = new Map<number, HTMLButtonElement>();
      const choose = (row: number, fromCanvas = false) => {
        const button = buttons.get(row);
        if (!button) return;
        if (selected !== undefined) {
          buttons.get(selected)?.setAttribute("aria-pressed", "false");
        }
        selected = row;
        button.setAttribute("aria-pressed", "true");
        if (fromCanvas) {
          results.scrollTop = button.offsetTop -
            (results.clientHeight - button.clientHeight) / 2;
        }
        draw();
      };
      const draw = () => {
        const highlight = selected === undefined ? null : atomsOf(
          `pose:residue:${selected}`,
          new Set(receptor.get(selected)),
        );
        mountViewer(
          "ligand-pose",
          selector,
          data,
          () => [
            use(Cartoon, {
              select: receptorAtoms,
              color: [0.30, 0.41, 0.54, 1],
            }),
            use(PickingProvider, {
              children: [
                use(Spacefill, {
                  select: contactAtoms,
                  pickable: true,
                  scale: 0.18,
                  color: [0.58, 0.66, 0.79, 1],
                }),
                use(PickContact, {
                  onPick: (atom: number) =>
                    choose(data.topology.atoms.residue[atom], true),
                }),
              ],
            }),
            highlight &&
            use(BallAndStick, {
              select: highlight,
              color: [0.96, 0.96, 1, 1],
              ball: 0.34,
              stick: 0.18,
            }),
            mode !== "Predicted"
              ? use(BallAndStick, {
                select: experimentalAtoms,
                color: experimentalColor,
                ball: 0.24,
                stick: 0.24,
              })
              : null,
            mode !== "Experimental"
              ? use(Structure, {
                data: prediction,
                children: use(BallAndStick, {
                  color: predictedColor,
                  ball: 0.20,
                  stick: 0.21,
                }),
              })
              : null,
          ],
          camera,
          { picking: true },
        );
      };
      // Put differences first; preserve structure order within each category.
      for (const change of ["Lost", "Gained", "Retained"]) {
        for (const contact of contacts.filter((c) => c.change === change)) {
          const button = document.createElement("button");
          button.type = "button";
          button.setAttribute("aria-pressed", "false");
          const kinds = kindsOf(contact.row);
          const named = (set: Set<ContactType>) =>
            set.size
              ? [...set].map((k) => KINDS[k][1]).join(", ")
              : "no typed contact";
          button.setAttribute(
            "aria-label",
            `${contact.name}, ${change}, experimental ${
              contact.experimental.toFixed(2)
            } Å, ${named(kinds.experimental)}, predicted ${
              contact.predicted.toFixed(2)
            } Å, ${named(kinds.predicted)}`,
          );
          const cell = (text: string, className = "") => {
            const span = document.createElement("span");
            span.textContent = text;
            span.className = className;
            button.append(span);
            return span;
          };
          cell(contact.name);
          for (
            const [distance, set] of [
              [contact.experimental, kinds.experimental],
              [contact.predicted, kinds.predicted],
            ] as const
          ) {
            const span = cell(distance.toFixed(2));
            if (!set.size) continue;
            const tags = document.createElement("small");
            tags.className = "pose-kinds";
            tags.textContent = [...set].map((k) => KINDS[k][0]).join(" ");
            tags.title = named(set);
            span.append(tags);
          }
          cell(change, `pose-${change.toLowerCase()}`);
          button.onclick = () => choose(contact.row);
          buttons.set(contact.row, button);
          results.append(button);
        }
      }
      modeButtons.forEach((button, i) => {
        button.disabled = false;
        button.onclick = () => {
          mode = modes[i];
          for (const other of modeButtons) {
            other.setAttribute("aria-pressed", String(other === button));
          }
          draw();
        };
      });
      status.textContent = `${contacts.length} residues within ${
        cutoff.toFixed(1)
      } Å of either pose (minimum heavy-atom distance)${
        typed
          ? ", or in a typed contact with it. Under each distance: HB hydrogen bond, SB salt bridge, π stacking, π+ π–cation, X halogen bond, HP hydrophobic. A type one pose makes and the other lacks counts as lost or gained."
          : ". Typed contacts could not load (RDKit.js)."
      } Pick a residue to highlight it.`;
      draw();
    }).catch((error) => {
      if (live) status.textContent = String(error);
    });
    return () => {
      live = false;
      disposeViewer(selector);
      host.replaceChildren();
    };
  },
};
