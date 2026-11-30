import { use } from "@use-gpu/live";
import { categorical, type Color, joinAnnotation } from "@molgpu/fields";
import { where } from "@molgpu/select";
import {
  activeAtoms,
  attributeColumn,
  ssKind,
  type StructureData,
} from "@molgpu/table";
import { Cartoon, Spacefill } from "@molgpu/viewer";
import { cameraFor, loadStructure } from "../demos/data.ts";
import { disposeViewer, mountViewer } from "../demos/viewer.tsx";
import type { Experiment } from "../pages/experiments.tsx";

// RCSB 1CRN, model 1, chain A, author positions 1–46, no insertion codes.
// Reseek v3 (792cc65): -flat_discrete2fa 1crn.cif -feature sec -alpha_size 32
// -fasta 1crn.sec32.fa. AA sequence cross-checked against -convert -fasta.
const sequence = "TTCCPSIVARSNFNVCRLPGTPEAICATYTGCIIIPGATCPGDYAN";
const sec32 = "ZZZZURdKBAAAABBJBLETPSRKBABBETcQNDUSaaQQbRKKKK";
const groups = [
  { name: "A", letters: "AB", hex: "#6ee7ce", color: [0.18, 0.82, 0.64, 1] },
  {
    name: "B",
    letters: "CDGINZ",
    hex: "#93b8ff",
    color: [0.28, 0.51, 0.98, 1],
  },
  {
    name: "C",
    letters: "EFJLKMORSTacdef",
    hex: "#f6a174",
    color: [0.97, 0.41, 0.19, 1],
  },
  {
    name: "D",
    letters: "HPQUVWXYb",
    hex: "#dda8fa",
    color: [0.72, 0.34, 0.93, 1],
  },
] satisfies { name: string; letters: string; hex: string; color: Color }[];
const amino = Object.fromEntries(
  "ALA ARG ASN ASP CYS GLN GLU GLY HIS ILE LEU LYS MET PHE PRO SER THR TRP TYR VAL"
    .split(" ").map((name, i) => [name, "ARNDCQEGHILKMFPSTWYV"[i]]),
);

function annotations(data: StructureData) {
  const { atoms, residues, chains } = data.topology;
  const guides = new Map<number, number>();
  for (const atom of activeAtoms(data, { model: 1 })) {
    const row = atoms.residue[atom], chain = residues.chain[row];
    if (
      atoms.name[atom] !== "CA" || residues.polymer[row] !== "protein" ||
      chains.authId[chain] !== "A"
    ) continue;
    const pos = Number(residues.authSeq[row]);
    if (residues.insertionCode[row] || guides.has(pos)) {
      throw new Error("Ambiguous Cα identity in 1CRN chain A");
    }
    guides.set(pos, atom);
  }
  if (guides.size !== sequence.length) {
    throw new Error("Unexpected 1CRN chain A length");
  }
  return [...sec32].map((letter, i) => {
    const authSeq = String(i + 1), atom = guides.get(i + 1);
    const value = groups.findIndex((group) => group.letters.includes(letter));
    const comp = atom === undefined ? "" : residues.comp[atoms.residue[atom]];
    if (atom === undefined || amino[comp] !== sequence[i] || value < 0) {
      throw new Error(
        `Reseek assignment does not match 1CRN chain A at ${authSeq}`,
      );
    }
    return {
      model: 1,
      chainAuth: "A",
      authSeq,
      insCode: "",
      comp,
      value,
      atom,
      letter,
    };
  });
}

// Fixed-scale orthographic views: run the end-to-end axis left to right and
// turn the largest perpendicular departure into view. These are observed Cα
// traces, not reconstructed cluster centroids.
function thumbnail(xyz: number[][], hex: string) {
  const relative = xyz.map((p) => p.map((v, i) => v - xyz[3][i]));
  const forward = xyz[6].map((v, i) => v - xyz[0][i]);
  const dot = (a: number[], b: number[]) =>
    a.reduce((sum, v, i) => sum + v * b[i], 0);
  const unit = (v: number[]) => v.map((n) => n / Math.hypot(...v));
  const x = unit(forward);
  const offsets = relative.map((p) => p.map((v, i) => v - x[i] * dot(p, x)));
  const y = unit(offsets.reduce((a, b) => dot(a, a) >= dot(b, b) ? a : b));
  const project = (axis: number[]) => {
    const coordinates = relative.map((p) => dot(p, axis));
    const mid = (Math.max(...coordinates) + Math.min(...coordinates)) / 2;
    return coordinates.map((v) => (v - mid) * 2.4);
  };
  const ys = project(y);
  const points = project(x).map((v, i) => [32 + v, 20 - ys[i]]);
  return `<svg viewBox="0 0 64 40" aria-hidden="true">
    <polyline points="${
    points.map((p) => p.join(",")).join(" ")
  }" fill="none" stroke="${hex}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>
    ${
    points.map(([x, y], i) =>
      `<circle cx="${x}" cy="${y}" r="${i === 3 ? 3 : 1.4}" fill="${
        i === 3 ? "white" : hex
      }"/>`
    ).join("")
  }
  </svg>`;
}

// Reseek v3 sec_kmeans.cpp: place each pair in the upper triangle of the
// symmetric distance matrix. The two entries involving (0,+2) are identical.
const sec32Pairs = [[-3, 1], [-3, 0], [0, 2], [1, 3], [2, 0], [-3, 3]];

function distanceMatrix(xyz: number[][]) {
  const cells = new Map<number, number>();
  for (const [a, b] of sec32Pairs) {
    const i = Math.min(a, b) + 3, j = Math.max(a, b) + 3;
    cells.set(7 * i + j, Math.hypot(...xyz[i].map((v, k) => v - xyz[j][k])));
  }
  // Mirror the SVG coordinates for a lower-triangular display like Fig. 7.
  const grid = Array.from({ length: 49 }, (_, i) => {
    const row = Math.floor(i / 7), col = i % 7, d = cells.get(i);
    const x = 6 + row * 6, y = 1 + col * 6;
    const shade = d === undefined ? 0 : Math.min(d / 18, 1);
    const fill = d === undefined
      ? "#22324a"
      : `hsl(39 85% ${30 + 52 * shade}%)`;
    return `<rect x="${x}" y="${y}" width="5" height="5" fill="${fill}"/>`;
  }).join("");
  const values = sec32Pairs.map(([a, b]) =>
    `(${a}, ${b}): ${
      cells.get(7 * (Math.min(a, b) + 3) + Math.max(a, b) + 3)!.toFixed(1)
    } Å`
  ).join("; ");
  return `<svg viewBox="0 0 50 49" role="img" aria-label="Cα distances: ${values}">
    <title>Cα distances: ${values}</title>${grid}
    <path d="M26 45h5 M2 19v5" stroke="white" stroke-width="1.5"/>
  </svg>`;
}

export const experiment: Experiment = {
  title: "Reseek structural alphabet",
  summary:
    "Read crambin as a sequence of backbone shapes. Select a structural letter to see its seven-residue window.",
  mount(host) {
    let live = true;
    host.innerHTML = `
      <style>
        .experiment:has(.reseek-panel) header { flex-wrap: wrap; }
        .experiment:has(.reseek-panel) h1 { font-size: clamp(1.5rem, 4vw, 3rem); }
        .experiment-canvas:has(.reseek-panel) { display: grid; grid-template-columns: minmax(0, 1fr) minmax(350px, 440px); height: auto; touch-action: auto; border: 1px solid #263449; }
        .reseek-viewport { min-width: 0; height: clamp(420px, 68vh, 650px); touch-action: none; }
        .reseek-panel { min-width: 0; padding: clamp(.9rem, 2vw, 1.5rem); background: #101a2a; color: #dae7f8; }
        .reseek-panel h2 { margin: 0; font-size: 1.15rem; }
        .reseek-panel p { margin: .6rem 0; font-size: .85rem; line-height: 1.45; }
        .reseek-panel a { color: #7ed6cc; }
        .reseek-legend { display: flex; gap: .6rem; flex-wrap: wrap; margin: .8rem 0; font-size: .8rem; }
        .reseek-legend span { color: var(--group); border: 1px solid currentColor; padding: .12rem .5rem; border-radius: 4px; }
        .reseek-strip { display: grid; grid-template-columns: repeat(12, minmax(0, 1fr)); gap: 4px; }
        .reseek-strip button { position: static; display: grid; justify-items: center; border: 1px solid #3b4f69; border-radius: 4px; padding: 3px 0; background: #18273b; color: var(--group); font: .95rem/1.1 ui-monospace, monospace; }
        .reseek-strip button small { color: #b8cadd; font-size: .62rem; }
        .reseek-strip button[data-carried] { border-style: dashed; }
        .reseek-strip button[data-window] { background: #353b41; border-color: #8f7950; }
        .reseek-strip button:hover { background: #384d66; }
        .reseek-strip button[aria-pressed=true] { box-shadow: inset 0 0 0 2px #fff; border-color: #fff; }
        .reseek-strip button:focus-visible { outline: 2px solid #fff; outline-offset: 2px; z-index: 1; }
        .reseek-detail { min-height: 4em; }
        .reseek-muted { color: #a8bdd6; }
        .reseek-alphabet { grid-column: 1 / -1; padding: 1rem clamp(.9rem, 2vw, 1.5rem); background: #101a2a; border-top: 1px solid #263449; }
        .reseek-alphabet h2 { margin: 0; font-size: 1.15rem; }
        .reseek-alphabet p { margin: .45rem 0 .8rem; font-size: .85rem; }
        .reseek-shapes { display: grid; grid-template-columns: repeat(auto-fit, minmax(105px, 1fr)); gap: .4rem; }
        .reseek-shapes figure { margin: 0; padding: .25rem .3rem; text-align: center; background: #18273b; border: 1px solid #3b4f69; border-radius: 4px; }
        .reseek-shapes figure[data-selected] { outline: 2px solid white; outline-offset: -2px; }
        .reseek-shape-pair { display: grid; grid-template-columns: 1.2fr 1fr; align-items: center; }
        .reseek-shapes svg { display: block; width: 100%; height: 48px; }
        .reseek-shapes figcaption { font-size: .7rem; color: #b8cadd; }
        @media (max-width: 800px) {
          .experiment-canvas:has(.reseek-panel) { grid-template-columns: minmax(0, 1fr); }
          .reseek-viewport { height: clamp(290px, 49vh, 480px); }
        }
      </style>
      <div id="${host.id}-reseek" class="reseek-viewport" aria-label="Crambin molecular viewer"></div>
      <section class="reseek-panel" aria-label="Crambin structural sequence">
        <h2>Crambin · 1CRN chain A</h2>
        <p>One <a href="https://www.biorxiv.org/content/10.64898/2026.07.24.740611v1">Reseek sec32</a> letter per residue. Cartoon colors show the four reduced sec4 groups.</p>
        <div class="reseek-legend" aria-label="sec4 color legend">${
      groups.map((group) =>
        `<span style="--group:${group.hex}">${group.name}</span>`
      ).join("")
    }</div>
        <div class="reseek-strip" role="group" aria-label="Structural sequence"></div>
        <p class="reseek-detail" role="status">Loading crambin…</p>
        <p class="reseek-muted">Dashed cells carry a nearby assignment. White marks the source window’s center; gold marks its neighbors. Drag to orbit · scroll to zoom.</p>
      </section>
      <section class="reseek-alphabet" hidden aria-labelledby="reseek-alphabet-title">
        <h2 id="reseek-alphabet-title">What the letters look like</h2>
        <p class="reseek-muted">One seven-residue Cα trace per letter seen in crambin (19 of 32). The white dot marks the center. Helix and strand labels describe that example’s center in the PDB, not the whole letter category.</p>
        <p class="reseek-muted">Beside each trace is its 7 × 7 distance matrix. Gold cells are the pairs Reseek reads; lighter means farther apart. White ticks mark the center residue on both axes. Six input distances occupy five cells because one pair is read in both directions.</p>
        <div class="reseek-shapes"></div>
      </section>`;
    const selector = `#${host.id}-reseek`;
    const strip = host.querySelector<HTMLElement>(".reseek-strip")!;
    const detail = host.querySelector<HTMLElement>(".reseek-detail")!;
    void loadStructure(
      new URL("data/1crn.bcif", document.baseURI).href,
      "Crambin",
    ).then((data) => {
      if (!live) return;
      const records = annotations(data);
      const lastCenter = records.length - 4;
      const ss = attributeColumn(data, "ssCode");
      const shapes = new Map<string, HTMLElement>();
      for (let i = 3; i <= lastCenter; i++) {
        const { atom, authSeq, letter, value } = records[i];
        if (shapes.has(letter)) continue;
        const kind = ssKind(ss?.values[data.topology.atoms.residue[atom]] ?? 0);
        const label = kind === "helix"
          ? "Helix"
          : kind === "sheet"
          ? "Strand"
          : "Other";
        const figure = document.createElement("figure");
        const hex = groups[value].hex;
        const xyz = records.slice(i - 3, i + 4).map((
          { atom },
        ) => [...data.positions.subarray(3 * atom, 3 * atom + 3)]);
        figure.innerHTML = `<strong style="color:${hex}">${letter}</strong>
          <div class="reseek-shape-pair">${thumbnail(xyz, hex)}${
          distanceMatrix(xyz)
        }</div>
          <figcaption>${label} · ${authSeq}</figcaption>`;
        shapes.set(letter, figure);
      }
      host.querySelector(".reseek-shapes")!.append(
        ...[...shapes.keys()].sort().map((letter) => shapes.get(letter)!),
      );
      host.querySelector(".reseek-alphabet")!.removeAttribute("hidden");
      const color = categorical(
        // Cartoon maps its vertices to source atoms for field evaluation.
        joinAnnotation(data, records, {
          fields: ["model", "chainAuth", "authSeq", "insCode", "comp"],
          fallback: -1,
        }),
        Object.fromEntries(groups.map(({ color }, i) => [i, color])),
        [0.4, 0.47, 0.56, 1],
      );
      const camera = cameraFor(data, 1.32);
      const buttons = records.map(({ value, comp, letter, authSeq }, i) => {
        const button = document.createElement("button");
        button.type = "button";
        const carried = i < 3 || i > lastCenter;
        button.toggleAttribute("data-carried", carried);
        button.style.setProperty("--group", groups[value].hex);
        button.setAttribute(
          "aria-label",
          `${comp} ${authSeq}, sec32 ${letter}${
            carried ? ", carried assignment" : ""
          }`,
        );
        button.innerHTML = `<small>${authSeq}</small>${letter}`;
        button.onclick = () => choose(i);
        button.onkeydown = (event) => {
          const next = event.key === "ArrowLeft"
            ? i - 1
            : event.key === "ArrowRight"
            ? i + 1
            : event.key === "Home"
            ? 0
            : event.key === "End"
            ? records.length - 1
            : null;
          if (next === null) return;
          event.preventDefault();
          const index = Math.max(0, Math.min(records.length - 1, next));
          choose(index);
          buttons[index].focus();
        };
        return button;
      });
      const choose = (index: number) => {
        const center = Math.max(3, Math.min(lastCenter, index));
        const lo = center - 3, hi = center + 3;
        buttons.forEach((button, i) => {
          button.tabIndex = i === index ? 0 : -1;
          button.setAttribute("aria-pressed", String(i === index));
          button.toggleAttribute("data-window", i >= lo && i <= hi);
        });
        const { authSeq, comp, letter, value } = records[index];
        for (const [key, figure] of shapes) {
          figure.toggleAttribute("data-selected", key === letter);
        }
        detail.textContent =
          `${comp} ${authSeq} · sec32 ${letter} · sec4 ${
            groups[value].name
          }. ` +
          (index === center
            ? ""
            : `Carried from residue ${
              center + 1
            }; no complete centered window here. `) +
          `Source window: ${lo + 1}–${hi + 1}.`;
        const neighbors = new Set(
          records.slice(lo, hi + 1).map(({ atom }) => atom),
        );
        const middle = records[center].atom;
        neighbors.delete(middle);
        mountViewer("reseek-1crn", selector, data, () => [
          use(Cartoon, { color }),
          use(Spacefill, {
            select: where(
              "atom",
              `reseek-neighbors:${center}`,
              (_, row) => neighbors.has(row),
              ["topology"],
            ),
            color: [1, 0.76, 0.37, 1],
            scale: 0.39,
          }),
          use(Spacefill, {
            select: where(
              "atom",
              `reseek-center:${center}`,
              (_, row) => row === middle,
              ["topology"],
            ),
            color: [1, 1, 1, 1],
            scale: 0.62,
          }),
        ], camera);
      };
      strip.append(...buttons);
      choose(21);
    }).catch((error) => {
      if (live) detail.textContent = String(error);
    });
    return () => {
      live = false;
      disposeViewer(selector);
      host.replaceChildren();
    };
  },
};
