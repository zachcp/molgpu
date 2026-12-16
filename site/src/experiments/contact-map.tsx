import { type LC, use, useMemo } from "@use-gpu/live";
import { LineLayer, useRawSource } from "@use-gpu/workbench";
import { annotation, COLOR, type Field } from "@molgpu/fields";
import { atomRows } from "@molgpu/select";
import {
  activeAtoms,
  type AttributeProvenance,
  residuePairColumns,
  residuePairs,
  topResiduePairs,
  traceTable,
} from "@molgpu/table";
import {
  Cartoon,
  PickingProvider,
  Spacefill,
  usePicking,
} from "@molgpu/viewer";
import bdoUrl from "../../assets/contact-map/1bdo.bcif?url";
import pdnet from "../../assets/contact-map/1bdo-pdnet.json" with {
  type: "json",
};
import crambinUrl from "../../../packages/io/test/fixtures/1crn.bcif?url";
import mfdca from "../../assets/contact-map/1crn-mfdca.json" with {
  type: "json",
};
import esm from "../../assets/contact-map/1crn-esm.json" with {
  type: "json",
};
import { cameraFor, loadStructure } from "../demos/data.ts";
import { disposeViewer, mountViewer } from "../demos/viewer.tsx";
import type { Experiment } from "../pages/experiments.tsx";

/** One ESM-2 attention head: its layer and head index and upper-triangular map. */
interface Head {
  readonly layer: number;
  readonly head: number;
  readonly upper: readonly (readonly number[])[];
}
/** A scrubbable stack of residue-pair matrices: ESM-2 attention per layer and head. */
interface Scrub {
  readonly model: string;
  readonly layers: number;
  /** Heads per layer. */
  readonly perLayer: number;
  /** The head with the highest crystal-contact precision, selected by default. */
  readonly best: { readonly layer: number; readonly head: number };
  /** Maps in layer-major order, so a head is at `layer * perLayer + head`. */
  readonly maps: readonly Head[];
}
/**
 * A residue-pair dataset: one precomputed matrix (`upper`) or a scrubbable
 * stack of them (`scrub`). `upper[i]` begins at column i + minSeparation;
 * positions are 1-based `labelSeq` values of chain A, and stored values are
 * divided by `scale` (default 1).
 */
interface Dataset {
  readonly title: string;
  readonly pdb: string;
  readonly url: string;
  readonly sequence: string;
  readonly units: "probability" | "score";
  readonly provenance: AttributeProvenance;
  readonly valueLabel: string;
  readonly scaleLabel: string;
  readonly notes: string;
  readonly scale?: number;
  readonly upper?: readonly (readonly number[])[];
  readonly scrub?: Scrub;
}
const DATASETS: Record<string, Dataset> = {
  "1bdo": {
    title: "1BDO · Biotin carrier domain",
    pdb: "1BDO",
    url: bdoUrl,
    ...pdnet,
    units: "probability",
    provenance: "imported:pdnet",
    valueLabel: "Score",
    scaleLabel: "PDNET score",
    notes:
      `<a href="https://doi.org/10.1038/s41598-020-70181-0">PDNET-Contact</a> scores come from the <a href="http://deep.cs.umsl.edu/disteval/static/data/psicov150/contacts/1bdoA.rr">DISTEVAL PSICOV benchmark</a>.`,
  },
  "1crn": {
    title: "1CRN · Crambin",
    pdb: "1CRN",
    url: crambinUrl,
    ...mfdca,
    units: "score",
    provenance: "computed:mfdca-colabfold-uniref",
    valueLabel: "Coupling",
    scaleLabel: "mfDCA coupling (APC), relative to the largest",
    notes:
      `Mean-field DCA couplings with APC, computed by <code>scripts/msa-couplings.ts</code> from the ColabFold UniRef alignment the ProteinMPNN page uses (365 sequences). Scores are relative evidence of coupling, not probabilities.`,
  },
  "esm": {
    title: "1CRN · ESM-2 attention",
    pdb: "1CRN",
    url: crambinUrl,
    sequence: esm.sequence,
    units: "score",
    provenance: `imported:${esm.model}`,
    valueLabel: "Attention",
    scaleLabel: "ESM-2 attention (symmetrised + APC), self-normalised",
    scale: esm.scale,
    scrub: {
      model: esm.model,
      layers: esm.layers,
      perLayer: esm.heads,
      best: esm.best,
      maps: esm.maps,
    },
    notes:
      `Per-head self-attention from <a href="https://github.com/facebookresearch/esm">ESM-2</a> (<code>${esm.model}</code>), symmetrised and APC-corrected, computed by <code>scripts/esm_attention.py</code>. Each head is self-normalised, so scores are relative, not probabilities. No model runs in the site.`,
  },
};
type DatasetId = string;

const selector = "#contact-map-viewport";
const minSeparation = 5;
const longRange = 24;
const cutoff = 8;
const observedColor = "#91d8be";
const noncontactColor = "#121c2c";
// Pair lines and query colours avoid the teal and orange endpoint colours.
const hitLine = [0.95, 0.93, 0.78, 1];
const missLine = [0.95, 0.35, 0.5, 1];
const beadColor = [0.56, 0.65, 0.78, 1];
const queryRamp = [[0.24, 0.29, 0.4], [0.85, 0.45, 0.95]];
const codes =
  "ALA CYS ASP GLU PHE GLY HIS ILE LYS LEU MET ASN PRO GLN ARG SER THR VAL TRP TYR"
    .split(" ");
const rowColor = [0.39, 0.95, 0.84, 1];
const colColor = [1, 0.69, 0.35, 1];

const PickResidue = ({ onPick }: { onPick: (atom: number) => void }) => {
  usePicking({ onPick: (hit) => hit && onPick(hit.atom) });
  return null;
};

/**
 * Straight lines between pairs of points, two vertices per pair. A snapshot
 * consumer: positions come from the static crystal coordinates.
 */
const PairLines: LC<{ positions: Float32Array; colors: Float32Array }> = (
  { positions, colors },
) => {
  const count = positions.length / 4;
  const segments = useMemo(
    () => Int32Array.from({ length: count }, (_, i) => i % 2 ? 2 : 1),
    [count],
  );
  const p = useRawSource(positions, "vec4<f32>");
  const s = useRawSource(segments, "i32");
  const c = useRawSource(colors, "vec4<f32>");
  if (!count) return null;
  return use(LineLayer, {
    positions: p,
    segments: s,
    colors: c,
    width: 3,
    count,
    join: "round",
    depth: 0.5,
  });
};

export const experiment: Experiment = {
  title: "Predicted contact map",
  summary:
    "Explore precomputed residue–residue matrices (PDNET contacts for 1BDO, MSA couplings for crambin) alongside their crystal structures.",
  mount(host, params) {
    let live = true;
    const key = params.get("data");
    const id: DatasetId = key !== null && key in DATASETS ? key : "1bdo";
    const dataset = DATASETS[id];
    const { sequence, scrub } = dataset;
    const size = sequence.length;
    const scale = dataset.scale ?? 1;
    const headAt = (index: number): readonly (readonly number[])[] =>
      scrub ? scrub.maps[index].upper : dataset.upper!;
    // A scrubbable dataset starts on its best head; `upper` and `headIndex`
    // change as the layer/head controls move, so `raw` and `rebuild` follow.
    let headIndex = scrub
      ? scrub.best.layer * scrub.perLayer + scrub.best.head
      : 0;
    let upper = headAt(headIndex);
    const raw = (row: number, col: number): number | undefined => {
      const v = upper[Math.min(row, col)]
        ?.[Math.abs(row - col) - minSeparation];
      return v === undefined ? undefined : v / scale;
    };
    const options = (count: number, chosen: number) =>
      Array.from(
        { length: count },
        (_, i) =>
          `<option value="${i}"${i === chosen ? " selected" : ""}>${
            i + 1
          }</option>`,
      ).join("");
    // Layer and head pickers, shown only for a scrubbable (ESM) dataset.
    const scrubControls = scrub
      ? `<label class="contact-controls">Layer <select data-layer aria-label="Attention layer">${
        options(scrub.layers, scrub.best.layer)
      }</select> Head <select data-head aria-label="Attention head">${
        options(scrub.perLayer, scrub.best.head)
      }</select></label>
        <p class="contact-controls" data-head-info></p>`
      : "";
    host.innerHTML = `<style>
      .experiment:has(.contact-layout) h1 { font-size: clamp(1.9rem, 4vw, 3.15rem); }
      .experiment-canvas:has(.contact-layout) { height: auto; touch-action: auto; background: #0c1525; border: 1px solid #263449; }
      .contact-layout { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
      .contact-panel { min-width: 0; padding: 1rem; }
      .contact-panel h2 { font-size: 1.15rem; margin: 0 0 .4rem; }
      .contact-panel p, .contact-notes { color: #a9bad0; font-size: .87rem; margin: .45rem 0; }
      .contact-map-wrap { max-width: 412px; margin: .8rem auto 0; }
      .contact-plot { position: relative; aspect-ratio: 1; margin-left: 1.4rem; }
      .contact-plot canvas { image-rendering: pixelated; cursor: crosshair; }
      .contact-plot canvas:focus-visible { outline: 2px solid #fff; outline-offset: -2px; }
      .contact-axis { display: flex; justify-content: space-between; color: #a9bad0; font: .75rem monospace; }
      .contact-axis-x { margin: .25rem 0 .35rem 1.4rem; }
      .contact-axis-y { position: absolute; top: 0; bottom: 0; right: 100%; padding-right: .25rem; flex-direction: column; }
      .contact-marker { position: absolute; pointer-events: none; }
      .contact-marker-row { left: 0; right: 0; border-block: 1px solid #64f2d6; background: #64f2d622; }
      .contact-marker-column { top: 0; bottom: 0; border-inline: 1px solid #ffb059; background: #ffb05922; }
      .contact-row-key { color: #64f2d6; } .contact-column-key { color: #ffb059; }
      .contact-scale { display: inline-block; width: 5rem; height: .62rem; margin-inline: .25rem; background: linear-gradient(90deg, #131d32, #67a8ea, #ffe19a); vertical-align: middle; }
      .contact-unscored { display: inline-block; width: .62rem; height: .62rem; margin-inline: .35rem .2rem; background: #35435a; }
      .contact-observed { background: ${observedColor}; }
      .contact-noncontact { background: ${noncontactColor}; border: 1px solid #61718a; }
      .contact-viewport { position: relative; height: clamp(330px, 50vh, 448px); touch-action: none; border: 1px solid #263449; border-radius: 8px; overflow: hidden; }
      .contact-controls { display: flex; gap: .45rem; align-items: center; color: #a9bad0; font-size: .87rem; margin: .45rem 0; }
      .contact-hit { background: #f2edc7; } .contact-miss { background: #f25980; }
      .contact-notes { grid-column: 1 / -1; padding: .8rem 1rem; border-top: 1px solid #263449; margin: 0; }
      @media (max-width: 760px) { .contact-layout { grid-template-columns: 1fr; } .contact-viewport { height: 320px; } }
    </style>
    <section class="contact-layout" aria-label="${dataset.pdb} residue-pair map">
      <div class="contact-panel">
        <h2>Prediction vs. crystal</h2>
        <label class="contact-controls">Data <select data-dataset aria-label="Dataset">${
      Object.entries(DATASETS).map(([value, d]) =>
        `<option value="${value}"${
          value === id ? " selected" : ""
        }>${d.title}</option>`
      ).join("")
    }</select></label>
        ${scrubControls}
        <p id="contact-map-help">Click a cell or focus the map and use the arrow keys. Esc clears the selection.</p>
        <div class="contact-map-wrap">
          <div class="contact-plot">
            <div class="contact-axis contact-axis-y" aria-hidden="true"><span data-first></span><span data-last></span></div>
            <canvas width="${size}" height="${size}" tabindex="0" aria-label="${dataset.pdb} residue-pair map: ${dataset.scaleLabel} above the diagonal, crystal contacts below. Chain A on both axes." aria-describedby="contact-map-help contact-map-selection"></canvas>
            <div class="contact-marker contact-marker-row" aria-hidden="true" hidden></div>
            <div class="contact-marker contact-marker-column" aria-hidden="true" hidden></div>
          </div>
          <div class="contact-axis contact-axis-x" aria-hidden="true"><span data-first></span><span>Chain A · PDB residue</span><span data-last></span></div>
          <p>Above · ${dataset.scaleLabel}: 0 <span class="contact-scale"></span> 1</p>
          <p>Below · Crystal: <span class="contact-unscored contact-observed"></span> Contact <span class="contact-unscored contact-noncontact"></span> No contact <span class="contact-unscored"></span> Excluded band</p>
        </div>
        <p id="contact-map-selection" role="status">Loading ${dataset.pdb}…</p>
      </div>
      <div class="contact-panel">
        <h2>${dataset.title}</h2>
        <p><span class="contact-row-key">● Row</span> · <span class="contact-column-key">● Column</span> · Pick a Cα bead to select its row. Drag to orbit.</p>
        <p>Beads are coloured by their ${dataset.valueLabel.toLowerCase()} with the selected row. Lines join the top ⌊L/5⌋ long-range pairs: <span class="contact-unscored contact-hit"></span> crystal contact <span class="contact-unscored contact-miss"></span> no contact.</p>
        <label class="contact-controls"><input type="checkbox" data-lines checked> Show top pairs</label>
        <div id="contact-map-viewport" class="contact-viewport"></div>
        <p id="contact-map-precision"></p>
      </div>
      <p class="contact-notes">${dataset.notes} An observed contact in <a href="https://www.rcsb.org/structure/${dataset.pdb}">${dataset.pdb} chain A</a> is a Cβ–Cβ distance &lt;8 Å (Cα for glycine). Both halves exclude pairs fewer than five sequence positions apart.</p>
    </section>`;
    const canvas = host.querySelector("canvas")!;
    const status = host.querySelector<HTMLElement>("#contact-map-selection")!;
    const precision = host.querySelector<HTMLElement>(
      "#contact-map-precision",
    )!;
    const rowMarker = host.querySelector<HTMLElement>(".contact-marker-row")!;
    const colMarker = host.querySelector<HTMLElement>(
      ".contact-marker-column",
    )!;
    const context = canvas.getContext("2d")!;
    const palette = [[19, 29, 50], [103, 168, 234], [255, 225, 154]];
    host.querySelector<HTMLSelectElement>("[data-dataset]")!.onchange = (
      event,
    ) => {
      location.hash = `#experiments/contact-map?data=${
        (event.target as HTMLSelectElement).value
      }`;
    };
    const linesToggle = host.querySelector<HTMLInputElement>("[data-lines]")!;
    void loadStructure(dataset.url, dataset.pdb).then((data) => {
      if (!live) return;
      const { atoms, residues, chains } = data.topology;
      const chain = activeAtoms(data).filter((atom) => {
        const residue = atoms.residue[atom];
        return residues.polymer[residue] === "protein" &&
          chains.labelId[residues.chain[residue]] === "A";
      });
      const trace = traceTable(data, chain);
      // Index explicitly by label sequence, not by compacted trace order.
      const guides = new Map<number, number>();
      trace.residue.forEach((residue, i) =>
        guides.set(residues.labelSeq[residue], trace.atom[i])
      );
      const alpha = Array.from(sequence, (letter, index) => {
        const atom = guides.get(index + 1);
        if (
          atom === undefined ||
          residues.comp[atoms.residue[atom]] !==
            codes["ACDEFGHIKLMNPQRSTVWY".indexOf(letter)]
        ) {
          throw new Error(
            `The ${dataset.pdb} matrix's sequence does not match the chain A trace`,
          );
        }
        return atom;
      });
      const indices = new Map(alpha.map((atom, i) => [atom, i]));
      // Structure-fixed helpers and render inputs: these do not depend on the
      // active matrix, so a layer/head change does not recompute them.
      for (const at of host.querySelectorAll("[data-first]")) {
        at.textContent = residues.authSeq[atoms.residue[alpha[0]]];
      }
      for (const at of host.querySelectorAll("[data-last]")) {
        at.textContent = residues.authSeq[atoms.residue[alpha[size - 1]]];
      }
      const name = (index: number) => {
        const row = atoms.residue[alpha[index]];
        return `${residues.comp[row]} ${residues.authSeq[row]}${
          residues.insertionCode[row]
        }`;
      };
      const beta = new Map<number, number>();
      for (const atom of chain) {
        if (atoms.name[atom] === "CB") beta.set(atoms.residue[atom], atom);
      }
      const contactAtoms = alpha.map((atom, i) => {
        if (sequence[i] === "G") return atom;
        const cb = beta.get(atoms.residue[atom]);
        if (cb === undefined) throw new Error(`Missing Cβ for ${name(i)}`);
        return cb;
      });
      const pairKey = (row: number, col: number) =>
        Math.min(row, col) * size + Math.max(row, col);
      const distance = (row: number, col: number) => {
        const i = 3 * contactAtoms[row], j = 3 * contactAtoms[col];
        const p = data.positions;
        return Math.hypot(
          p[i] - p[j],
          p[i + 1] - p[j + 1],
          p[i + 2] - p[j + 2],
        );
      };
      const residueRows = Uint32Array.from(
        alpha,
        (atom) => atoms.residue[atom],
      );
      const backbone = atomRows(data, chain);
      const beads = atomRows(data, alpha);
      const endpoints = alpha.map((guide) => atomRows(data, [guide]));
      const camera = cameraFor(data, 1.23);
      const headInfo = host.querySelector<HTMLElement>("[data-head-info]");

      // Matrix-derived state, rebuilt whenever the active head changes. The
      // initial all-NaN pairs are replaced by the first `rebuild()`.
      let pairs = residuePairs(data, {
        residues: residueRows,
        values: new Float32Array(size * size).fill(NaN),
        units: dataset.units,
        provenance: dataset.provenance,
      });
      let shade = (value: number) => value;
      let ranks = new Map<number, number>();
      let lineAt = new Float32Array(0);
      let lineColors = new Float32Array(0);
      /** Bead colours: each residue's value with the selected row. */
      let colored: { r: number | null; field: Field | number[] } = {
        r: null,
        field: beadColor,
      };
      const queryColors = (r: number) => {
        const query = residuePairColumns(data, pairs, "pairs", {
          query: atoms.residue[alpha[r]],
          minSeparation,
        })["pairs:query"].values;
        const colors = new Float32Array(atoms.count * 4);
        for (const atom of alpha) {
          const t = shade(query[atoms.residue[atom]]);
          colors.set(
            [...queryRamp[0].map((v, c) => v + (queryRamp[1][c] - v) * t), 1],
            4 * atom,
          );
        }
        return annotation("atom", COLOR, colors);
      };
      const beadColors = (r: number | null) => {
        // Moving only the column keeps the row's field, so beads don't re-upload.
        if (r === colored.r) return colored.field;
        colored = { r, field: r === null ? beadColor : queryColors(r) };
        return colored.field;
      };

      let row: number | null = null, col: number | null = null;
      const choose = (r: number | null, c: number | null) => {
        row = r;
        col = c;
        rowMarker.hidden = r === null;
        colMarker.hidden = c === null;
        rowMarker.style.top = `${(r ?? 0) / size * 100}%`;
        rowMarker.style.height = `${100 / size}%`;
        colMarker.style.left = `${(c ?? 0) / size * 100}%`;
        colMarker.style.width = `${100 / size}%`;
        if (r === null) status.textContent = "No residue selected.";
        else if (c === null) status.textContent = `Row: ${name(r)}.`;
        else {
          const value = raw(r, c);
          const measured = distance(r, c);
          const rank = ranks.get(pairKey(r, c));
          status.textContent = `Row: ${name(r)} · Column: ${name(c)} · ${
            value === undefined
              ? "Not scored"
              : `${dataset.valueLabel}: ${value.toFixed(5)} · Crystal: ${
                measured.toFixed(2)
              } Å (${measured < cutoff ? "contact" : "no contact"})${
                rank === undefined
                  ? ""
                  : ` · Long-range #${rank}: ${
                    measured < cutoff ? "hit" : "miss"
                  }`
              }`
          }.`;
        }
        mountViewer(
          "contact-map",
          selector,
          data,
          () => [
            use(Cartoon, { select: backbone, color: [0.29, 0.40, 0.54, 1] }),
            linesToggle.checked &&
            use(PairLines, { positions: lineAt, colors: lineColors }),
            use(PickingProvider, {
              children: [
                use(Spacefill, {
                  select: beads,
                  color: beadColors(r),
                  scale: 0.30,
                  pickable: true,
                }),
                r !== null && use(Spacefill, {
                  select: endpoints[r],
                  color: rowColor,
                  scale: 0.65,
                  pickable: true,
                }),
                c !== null && c !== r && use(Spacefill, {
                  select: endpoints[c],
                  color: colColor,
                  scale: 0.65,
                  pickable: true,
                }),
                use(PickResidue, {
                  onPick: (atom: number) => {
                    const index = indices.get(atom);
                    if (index !== undefined) choose(index, null);
                  },
                }),
              ],
            }),
          ],
          camera,
          { picking: true, fullResolutionPicking: true },
        );
      };

      // Rebuild everything the active matrix drives (map pixels, pairs, top
      // pairs, lines, precision), then re-render the current selection. Run on
      // load and on every layer/head change.
      const rebuild = () => {
        // The matrix as a residue-pair value: unscored (NaN) within the band.
        const values = new Float32Array(size * size).fill(NaN);
        for (let i = 0; i < size; i++) {
          for (let j = i + minSeparation; j < size; j++) {
            values[i * size + j] = values[j * size + i] = raw(i, j)!;
          }
        }
        pairs = residuePairs(data, {
          residues: residueRows,
          values,
          units: dataset.units,
          provenance: dataset.provenance,
        });
        // Scores have no fixed range, so they display relative to the largest.
        let largest = 1;
        if (dataset.units === "score") {
          largest = 0;
          for (const v of values) if (v > largest) largest = v;
        }
        shade = (value: number) => Math.min(1, Math.max(0, value / largest));
        let observedContacts = 0;
        for (let r2 = 0; r2 < size; r2++) {
          for (let c2 = 0; c2 < size; c2++) {
            context.fillStyle = "#35435a";
            if (r2 - c2 >= minSeparation) {
              const observed = distance(r2, c2) < cutoff;
              if (observed) observedContacts++;
              context.fillStyle = observed ? observedColor : noncontactColor;
            } else if (c2 - r2 >= minSeparation) {
              const value = shade(raw(r2, c2)!);
              const stop = value < 0.5 ? 0 : 1;
              const mix = value * 2 - stop;
              const rgb = palette[stop].map((v, i) =>
                Math.round(v + (palette[stop + 1][i] - v) * mix)
              );
              context.fillStyle = `rgb(${rgb.join(",")})`;
            }
            context.fillRect(c2, r2, 1, 1);
          }
        }
        const top = topResiduePairs(pairs, Math.floor(size / 5), {
          minSeparation: longRange,
        });
        ranks = new Map(top.map(({ i, j }, k) => [pairKey(i, j), k + 1]));
        const hits = top.filter(({ i, j }) => distance(i, j) < cutoff).length;
        // Top pairs as lines between the atoms that define a contact.
        lineAt = new Float32Array(top.length * 8);
        lineColors = new Float32Array(top.length * 8);
        top.forEach(({ i, j }, k) => {
          [i, j].forEach((position, end) => {
            const a = 3 * contactAtoms[position];
            lineAt.set(
              [...data.positions.subarray(a, a + 3), 1],
              8 * k + 4 * end,
            );
            lineColors.set(
              distance(i, j) < cutoff ? hitLine : missLine,
              8 * k + 4 * end,
            );
          });
        });
        precision.textContent =
          `${observedContacts} observed contacts (separation ≥5). Top L/5 long-range precision (separation ≥${longRange}): ${hits}/${top.length} (${
            (100 * hits / top.length).toFixed(2)
          }%).`;
        if (scrub && headInfo) {
          const layer = Math.floor(headIndex / scrub.perLayer);
          const head = headIndex % scrub.perLayer;
          const best = layer === scrub.best.layer && head === scrub.best.head;
          headInfo.textContent = `${scrub.model} · layer ${layer + 1}, head ${
            head + 1
          }${best ? " · best head for crystal contacts" : ""}`;
        }
        // The matrix changed, so drop the cached bead colouring and re-render.
        colored = { r: null, field: beadColor };
        choose(row, col);
      };

      const clamp = (i: number) => Math.max(0, Math.min(size - 1, i));
      canvas.onclick = ({ clientX, clientY }) => {
        const bounds = canvas.getBoundingClientRect();
        choose(
          clamp(Math.floor(size * (clientY - bounds.top) / bounds.height)),
          clamp(Math.floor(size * (clientX - bounds.left) / bounds.width)),
        );
      };
      canvas.onkeydown = (event) => {
        const { key } = event;
        if (key === "Escape") choose(null, null);
        else if (
          ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(key)
        ) {
          choose(
            clamp(
              (row ?? 0) + Number(key === "ArrowDown") -
                Number(key === "ArrowUp"),
            ),
            clamp(
              (col ?? 0) + Number(key === "ArrowRight") -
                Number(key === "ArrowLeft"),
            ),
          );
        } else return;
        event.preventDefault();
      };
      linesToggle.onchange = () => choose(row, col);
      if (scrub) {
        const layerPicker = host.querySelector<HTMLSelectElement>(
          "[data-layer]",
        )!;
        const headPicker = host.querySelector<HTMLSelectElement>(
          "[data-head]",
        )!;
        const scrubTo = () => {
          headIndex = Number(layerPicker.value) * scrub.perLayer +
            Number(headPicker.value);
          upper = headAt(headIndex);
          rebuild();
        };
        layerPicker.onchange = scrubTo;
        headPicker.onchange = scrubTo;
      }
      rebuild();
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
