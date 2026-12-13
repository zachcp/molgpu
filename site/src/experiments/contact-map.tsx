import { use } from "@use-gpu/live";
import { atomRows } from "@molgpu/select";
import { activeAtoms, traceTable } from "@molgpu/table";
import {
  Cartoon,
  PickingProvider,
  Spacefill,
  usePicking,
} from "@molgpu/viewer";
import structureUrl from "../../assets/contact-map/1bdo.bcif?url";
import prediction from "../../assets/contact-map/1bdo-pdnet.json" with {
  type: "json",
};
import { cameraFor, loadStructure } from "../demos/data.ts";
import { disposeViewer, mountViewer } from "../demos/viewer.tsx";
import type { Experiment } from "../pages/experiments.tsx";

const selector = "#contact-map-viewport";
const { sequence, upper } = prediction;
const size = sequence.length;
const minSeparation = 5;
const longRange = 24;
const cutoff = 8;
const observedColor = "#91d8be";
const noncontactColor = "#121c2c";
const score = (row: number, col: number) =>
  upper[Math.min(row, col)]?.[Math.abs(row - col) - minSeparation];
const codes =
  "ALA CYS ASP GLU PHE GLY HIS ILE LYS LEU MET ASN PRO GLN ARG SER THR VAL TRP TYR"
    .split(" ");
const rowColor = [0.39, 0.95, 0.84, 1];
const colColor = [1, 0.69, 0.35, 1];

const PickResidue = ({ onPick }: { onPick: (atom: number) => void }) => {
  usePicking({ onPick: (hit) => hit && onPick(hit.atom) });
  return null;
};

export const experiment: Experiment = {
  title: "Predicted contact map",
  summary:
    "Explore a precomputed PDNET residue–residue prediction for 1BDO alongside its crystal structure.",
  mount(host) {
    let live = true;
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
      .contact-notes { grid-column: 1 / -1; padding: .8rem 1rem; border-top: 1px solid #263449; margin: 0; }
      @media (max-width: 760px) { .contact-layout { grid-template-columns: 1fr; } .contact-viewport { height: 320px; } }
    </style>
    <section class="contact-layout" aria-label="1BDO contact prediction">
      <div class="contact-panel">
        <h2>Prediction vs. crystal</h2>
        <p id="contact-map-help">Click a cell or focus the map and use the arrow keys. Esc clears the selection.</p>
        <div class="contact-map-wrap">
          <div class="contact-plot">
            <div class="contact-axis contact-axis-y" aria-hidden="true"><span>77</span><span>156</span></div>
            <canvas width="${size}" height="${size}" tabindex="0" aria-label="1BDO contact map: PDNET above the diagonal, crystal contacts below. Chain A residues 77 to 156 on both axes." aria-describedby="contact-map-help contact-map-selection"></canvas>
            <div class="contact-marker contact-marker-row" aria-hidden="true" hidden></div>
            <div class="contact-marker contact-marker-column" aria-hidden="true" hidden></div>
          </div>
          <div class="contact-axis contact-axis-x" aria-hidden="true"><span>77</span><span>Chain A · PDB residue</span><span>156</span></div>
          <p>Above · PDNET score: 0 <span class="contact-scale"></span> 1</p>
          <p>Below · Crystal: <span class="contact-unscored contact-observed"></span> Contact <span class="contact-unscored contact-noncontact"></span> No contact <span class="contact-unscored"></span> Excluded band</p>
        </div>
        <p id="contact-map-selection" role="status">Loading 1BDO…</p>
      </div>
      <div class="contact-panel">
        <h2>1BDO · Biotin carrier domain</h2>
        <p><span class="contact-row-key">● Row</span> · <span class="contact-column-key">● Column</span> · Pick a Cα bead to select its row. Drag to orbit.</p>
        <div id="contact-map-viewport" class="contact-viewport"></div>
        <p id="contact-map-precision"></p>
      </div>
      <p class="contact-notes"><a href="https://doi.org/10.1038/s41598-020-70181-0">PDNET-Contact</a> scores come from the <a href="http://deep.cs.umsl.edu/disteval/static/data/psicov150/contacts/1bdoA.rr">DISTEVAL PSICOV benchmark</a>. An observed contact in <a href="https://www.rcsb.org/structure/1BDO">1BDO chain A</a> is a Cβ–Cβ distance &lt;8 Å (Cα for glycine). Both halves exclude pairs fewer than five sequence positions apart.</p>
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
    void loadStructure(structureUrl, "1BDO").then((data) => {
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
        ) throw new Error("PDNET sequence does not match the 1BDO trace");
        return atom;
      });
      const indices = new Map(alpha.map((atom, i) => [atom, i]));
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
      const ranked: { key: number; score: number; observed: boolean }[] = [];
      let observedContacts = 0;
      for (let row = 0; row < size; row++) {
        for (let col = 0; col < size; col++) {
          context.fillStyle = "#35435a";
          if (row - col >= minSeparation) {
            const observed = distance(row, col) < cutoff;
            if (observed) observedContacts++;
            context.fillStyle = observed ? observedColor : noncontactColor;
          } else if (col - row >= minSeparation) {
            const value = score(row, col)!;
            const stop = value < 0.5 ? 0 : 1;
            const mix = value * 2 - stop;
            const rgb = palette[stop].map((v, i) =>
              Math.round(v + (palette[stop + 1][i] - v) * mix)
            );
            context.fillStyle = `rgb(${rgb.join(",")})`;
            if (col - row >= longRange) {
              ranked.push({
                key: pairKey(row, col),
                score: value,
                observed: distance(row, col) < cutoff,
              });
            }
          }
          context.fillRect(col, row, 1, 1);
        }
      }
      const top = ranked.sort((a, b) => b.score - a.score || a.key - b.key)
        .slice(0, Math.floor(size / 5));
      const ranks = new Map(top.map(({ key }, i) => [key, i + 1]));
      const hits = top.filter(({ observed }) => observed).length;
      precision.textContent =
        `${observedContacts} observed contacts (separation ≥5). Top L/5 long-range precision (separation ≥${longRange}): ${hits}/${top.length} (${
          (100 * hits / top.length).toFixed(2)
        }%).`;
      const backbone = atomRows(data, chain);
      const beads = atomRows(data, alpha);
      const endpoints = alpha.map((guide) => atomRows(data, [guide]));
      const camera = cameraFor(data, 1.23);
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
          const value = score(r, c);
          const measured = distance(r, c);
          const rank = ranks.get(pairKey(r, c));
          status.textContent = `Row: ${name(r)} · Column: ${name(c)} · ${
            value === undefined
              ? "Not scored"
              : `Score: ${value.toFixed(5)} · Crystal: ${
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
            use(PickingProvider, {
              children: [
                use(Spacefill, {
                  select: beads,
                  color: [0.56, 0.65, 0.78, 1],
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
      choose(null, null);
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
