// deno-lint-ignore-file jsx-key
/** @jsx LiveReact.createElement */
/**
 * A protein–ligand pocket in 3D that flattens and settles into a BindView-style
 * 2D interaction diagram, the same points throughout; or an antibody–antigen
 * interface that settles into two facing strips of residues (DIMPLOT-style). Ligand chemistry comes
 * from the structure's own bond table; RDKit.js draws it in 2D; contacts are a
 * port of BindView's distance rules; @use-gpu/plot draws everything that moves.
 */
import {
  type LC,
  React as LiveReact,
  render,
  unmount,
  use,
  useContext,
  useMemo,
  useResource,
  useState,
} from "@use-gpu/live";
import { AutoCanvas } from "@use-gpu/webgpu";
import {
  AmbientLight,
  DirectionalLight,
  FontLoader,
  OrbitCamera,
  Pass,
  RenderContext,
} from "@use-gpu/workbench";
import { OrbitControls } from "@use-gpu/interact";
import { Label, Line, Plot, Point, Polygon, ScissorPlane } from "@use-gpu/plot";
import { and, chain, or, protein } from "@molgpu/select";
import { Cartoon, Structure } from "@molgpu/viewer";
import { sample } from "@molgpu/timeline";
import kitUrl from "../../assets/interaction-morph/1t46.bcif?url";
import acheUrl from "../../assets/interaction-morph/1eve.bcif?url";
import egfrUrl from "../../assets/interaction-morph/1m17.bcif?url";
import hivUrl from "../../assets/interaction-morph/1hsg.bcif?url";
import streptUrl from "../../assets/interaction-morph/1stp.bcif?url";
import adrbUrl from "../../assets/interaction-morph/2rh1.bcif?url";
import d13Url from "../../assets/interaction-morph/1vfb.bcif?url";
import mhc1Url from "../../assets/interaction-morph/2vll.bcif?url";
import mhc2Url from "../../assets/interaction-morph/1dlh.bcif?url";
import fontUrl from "../../assets/font.ttf?url";
import { loadStructure } from "../demos/data.ts";
import { SharedWebGPU } from "../demos/viewer.tsx";
import type { Experiment } from "../pages/experiments.tsx";
import { loadRDKit, RDKIT_VERSION } from "./interaction-morph/rdkit.ts";
import { type LigandSite, siteName } from "./interaction-morph/ligand.ts";
import {
  buildInterfaceMorph,
  type InterfaceSide,
  type InterfaceSite,
} from "./interaction-morph/interface.ts";
import {
  BEAT,
  buildMorph,
  fade,
  type Morph,
  positionsAt,
  type ResidueClass,
} from "./interaction-morph/morph.ts";
import type { ContactType } from "./interaction-morph/contacts.ts";

const COMPLEXES = {
  "1t46": {
    url: kitUrl,
    title: "c-Kit · imatinib (1T46)",
    site: { comp: "STI", chain: "A", seq: "3" },
    note: "BindView's reference case; its golden diagram is a test oracle.",
  },
  "1eve": {
    url: acheUrl,
    title: "Acetylcholinesterase · donepezil (1EVE)",
    site: { comp: "E20", chain: "A", seq: "2001" },
    note: "Not in BindView's test data: no oracle, computed here only.",
  },
  "1m17": {
    url: egfrUrl,
    title: "EGFR · erlotinib (1M17)",
    site: { comp: "AQ4", chain: "A", seq: "999" },
    note: "Not in BindView's test data: no oracle, computed here only.",
  },
  "1hsg": {
    url: hivUrl,
    title: "HIV-1 protease · MK1 (1HSG)",
    site: { comp: "MK1", chain: "B", seq: "902" },
    note:
      "The inhibitor sits between the two protease chains, so residues come from both. No oracle.",
  },
  "1stp": {
    url: streptUrl,
    title: "Streptavidin · biotin (1STP)",
    site: { comp: "BTN", chain: "A", seq: "300" },
    note: "Not in BindView's test data: no oracle, computed here only.",
  },
  "2rh1": {
    url: adrbUrl,
    title: "β2-adrenergic receptor · carazolol (2RH1)",
    site: { comp: "CAU", chain: "A", seq: "408" },
    note:
      "A membrane receptor (with a T4 lysozyme fusion in the same chain). No oracle.",
  },
  "1vfb": {
    url: d13Url,
    title: "Antibody D1.3 Fv · lysozyme (1VFB)",
    interface: {
      layout: "strips",
      first: [
        {
          name: "Light chain",
          chains: ["A"],
          tag: "L",
          color: [0.62, 0.48, 0.8, 1],
        },
        {
          name: "Heavy chain",
          chains: ["B"],
          tag: "H",
          color: [0.85, 0.45, 0.6, 1],
        },
      ],
      second: { name: "Lysozyme", chains: ["C"], color: [0.36, 0.54, 0.76, 1] },
    },
    note:
      "Antibody above, lysozyme epitope below. The hydrogen bonds Amit et al. (1986) report are a test oracle.",
  },
  "2vll": {
    url: mhc1Url,
    title: "MHC class I HLA-A2 · flu M1 peptide (2VLL)",
    site: { chain: "C" },
    sides: [
      {
        name: "HLA-A2 heavy chain (A)",
        chains: ["A"],
        color: [0.36, 0.54, 0.76, 1],
      },
      {
        name: "β2-microglobulin (B)",
        chains: ["B"],
        color: [0.36, 0.66, 0.56, 1],
      },
    ],
    note:
      "The peptide GILGFVFTL is drawn as a ligand: its own chain, bonds from the file plus its peptide bonds. The conserved hydrogen bonds to its two ends are a test oracle.",
  },
  "1dlh": {
    url: mhc2Url,
    title: "MHC class II HLA-DR1 · HA peptide (1DLH)",
    site: { chain: "C" },
    sides: [
      { name: "DR α chain (A)", chains: ["A"], color: [0.36, 0.54, 0.76, 1] },
      { name: "DR β chain (B)", chains: ["B"], color: [0.36, 0.66, 0.56, 1] },
    ],
    note:
      "The peptide HA 306–318 is drawn as a ligand. The conserved hydrogen bonds to its backbone are a test oracle.",
  },
} as const;
type ComplexId = keyof typeof COMPLEXES;
type Complex = {
  url: string;
  title: string;
  note: string;
  site?: LigandSite;
  interface?: InterfaceSite;
  /** Chain groups to colour residues by, around a ligand or peptide. */
  sides?: readonly InterfaceSide[];
};
const complex = (id: ComplexId): Complex => COMPLEXES[id];

const FONTS = [{ family: "sans", style: "normal", weight: 400, src: fontUrl }];
const END = BEAT.diagram;
const PROTEIN = protein();
const PROTEIN_COLOR: RGBA = [0.3, 0.4, 0.53, 1];
/** The colour of an interface's source (chain group), if it has one. */
const sideColor = (morph: Morph, side: number | undefined) =>
  side === undefined
    ? undefined
    : morph.sides?.[side]?.color as RGBA | undefined;

type RGBA = [number, number, number, number];
const ELEMENT: Record<string, RGBA> = {
  C: [0.62, 0.66, 0.72, 1],
  N: [0.42, 0.6, 1, 1],
  O: [1, 0.4, 0.36, 1],
  S: [0.96, 0.8, 0.3, 1],
  F: [0.5, 0.9, 0.6, 1],
  Cl: [0.5, 0.9, 0.6, 1],
};
const LIGAND_BOND: RGBA = [0.95, 0.96, 0.98, 1];
const RESIDUE_BOND: RGBA = [0.5, 0.57, 0.67, 1];
export const CONTACT_STYLE: Record<
  ContactType,
  { color: RGBA; dash: number[]; name: string }
> = {
  // Dash patterns in Å, on/off: plot 0.21.0 parses `dash` but does not draw it.
  hbond: {
    color: [0.36, 0.86, 0.46, 1],
    dash: [0.32, 0.22],
    name: "Hydrogen bond",
  },
  saltbridge: {
    color: [0.76, 0.52, 1, 1],
    dash: [0.1, 0.16],
    name: "Salt bridge",
  },
  pi_stacking: {
    color: [0.22, 0.82, 0.84, 1],
    dash: [0.45, 0.18, 0.1, 0.18],
    name: "π–π stacking",
  },
  pi_cation: { color: [1, 0.62, 0.22, 1], dash: [0.5, 0.25], name: "π–cation" },
  halogen: {
    color: [0.4, 0.92, 0.72, 1],
    dash: [0.25, 0.2],
    name: "Halogen bond",
  },
  hydrophobic: {
    color: [0.95, 0.42, 0.38, 1],
    dash: [0.1, 0.2],
    name: "Hydrophobic",
  },
};

/** Cut a line into on/off pieces of `pattern` Å, starting at the residue end. */
const dashed = (a: P3, b: P3, pattern: readonly number[]): P3[][] => {
  const l = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
  const at = (d: number): P3 => {
    const t = Math.min(1, d / (l || 1));
    return [
      a[0] + (b[0] - a[0]) * t,
      a[1] + (b[1] - a[1]) * t,
      a[2] + (b[2] - a[2]) * t,
    ];
  };
  const out: P3[][] = [];
  for (let d = 0, k = 0; d < l; k++) {
    const step = pattern[k % pattern.length];
    if (k % 2 === 0) out.push([at(d), at(d + step)]);
    d += step;
  }
  return out;
};
const DISC: Record<ResidueClass, RGBA> = {
  hydrophobic: [0.2, 0.3, 0.2, 0.95],
  polar: [0.27, 0.23, 0.4, 0.95],
  positive: [0.16, 0.26, 0.46, 0.95],
  negative: [0.44, 0.18, 0.2, 0.95],
  glycine: [0.25, 0.27, 0.3, 0.95],
};
const DISC_EDGE: RGBA = [0.62, 0.7, 0.8, 1];

type P3 = [number, number, number];
const point = (
  p: readonly number[],
  i: number,
): P3 => [p[3 * i], p[3 * i + 1], p[3 * i + 2]];
const mean = (ps: P3[]): P3 =>
  ps.reduce(
    (
      m,
      q,
    ) => [
      m[0] + q[0] / ps.length,
      m[1] + q[1] / ps.length,
      m[2] + q[2] / ps.length,
    ],
    [0, 0, 0] as P3,
  );
const circle = (
  x: number,
  y: number,
  z: number,
  r: number,
  from = 0,
  to = 2 * Math.PI,
  steps = 40,
) =>
  Array.from({ length: steps + (to - from < 6.28 ? 1 : 0) }, (_, k) => {
    const a = from + (to - from) * k / steps;
    return [x + r * Math.cos(a), y + r * Math.sin(a), z] as P3;
  });
// Discs, their selection ring and hydrophobic arcs share one plane: under
// perspective, a ring nearer the camera drifts off its disc away from the
// view's centre. Plot layers draw in order in the diagram, not by depth.
const DISC_Z = -0.45;
const withAlpha = (c: RGBA, a: number): RGBA => [c[0], c[1], c[2], c[3] * a];

/** Everything @use-gpu/plot draws at `time`, from one sample of the curve. */
function frame(morph: Morph, time: number, selected: string | null) {
  const p = positionsAt(morph, time);
  const n = morph.ligand.names.length;
  const at = (i: number) => point(p, i);
  const toward = (i: number, rows: readonly number[]) => {
    const pts = rows.map((row) => morph.pointOf.get(row)).filter((
      k,
    ): k is number => k !== undefined);
    return pts.length ? mean(pts.map(at)) : at(i);
  };
  const diagram = fade(time, BEAT.flat + 0.6, END); // 2D marks fade in
  const sticks = 1 - fade(time, BEAT.flat + 0.3, END - 0.4); // residue sticks fade out

  // Double bonds: a second, shorter line on the inside, as a 2D drawing has.
  const doubles: P3[][] = [];
  const ringCentre = (a: number, b: number) => {
    const ring = morph.ligand.rings.find((r) => r.includes(a) && r.includes(b));
    return ring ? mean(ring.map(at)) : null;
  };
  for (const { a, b, order } of morph.ligandBonds) {
    if (order !== 2) continue;
    const A = at(a), B = at(b);
    const dx = B[0] - A[0], dy = B[1] - A[1], l = Math.hypot(dx, dy) || 1;
    let nx = -dy / l, ny = dx / l;
    const c = ringCentre(a, b) ??
      mean(
        [...morph.ligand.neighbors[a], ...morph.ligand.neighbors[b]].filter((
          k,
        ) => k !== a && k !== b).map(at)
          .concat([mean([A, B])]),
      );
    if ((c[0] - A[0]) * nx + (c[1] - A[1]) * ny < 0) [nx, ny] = [-nx, -ny];
    const o = 0.42, s = 0.16;
    doubles.push([
      [A[0] + dx * s + nx * o, A[1] + dy * s + ny * o, A[2]],
      [B[0] - dx * s + nx * o, B[1] - dy * s + ny * o, B[2]],
    ]);
  }

  const lines = new Map<ContactType, { segments: P3[][]; wide: P3[][] }>();
  const markers: P3[] = [];
  const lashes: P3[][] = [];
  const distances: { at: P3; text: string }[] = [];
  for (const r of morph.residues) {
    for (const c of r.contacts) {
      const lig = mean(c.ligand.map(at));
      const res = toward(0, c.protein);
      const entry = lines.get(c.type) ?? { segments: [], wide: [] };
      (r.key === selected ? entry.wide : entry.segments).push(
        ...dashed(res, lig, CONTACT_STYLE[c.type].dash),
      );
      lines.set(c.type, entry);
      if (c.ligand.length > 1) markers.push(lig);
      if (c.type === "hbond" || c.type === "saltbridge") {
        distances.push({ at: mean([res, lig]), text: c.distance.toFixed(2) });
      }
      if (c.type === "hydrophobic") {
        const d = r.disc, a = Math.atan2(lig[1] - d.y, lig[0] - d.x);
        lashes.push(
          circle(d.x, d.y, DISC_Z, d.radius + 0.28, a - 0.7, a + 0.7, 10),
        );
      }
    }
  }
  const hetero = [...Array(n).keys()].filter((i) => morph.element[i] !== "C");
  return {
    // A 2D drawing stops a bond short of a heteroatom's letter.
    ligandBonds: morph.ligandBonds.map(({ a, b }) => {
      const A = at(a), B = at(b);
      const l = Math.hypot(B[0] - A[0], B[1] - A[1], B[2] - A[2]) || 1;
      const gap = (i: number) =>
        morph.element[i] === "C" ? 0 : 0.42 * diagram / l;
      const ga = gap(a), gb = gap(b);
      return [
        A.map((v, k) => v + (B[k] - v) * ga) as P3,
        B.map((v, k) => v + (A[k] - v) * gb) as P3,
      ];
    }),
    doubles,
    // Per source (chain group): an interface colours each side's sticks.
    residueBonds: (() => {
      const sideOf = new Map<number, number>();
      for (const r of morph.residues) {
        for (const i of r.points) sideOf.set(i, r.side ?? -1);
      }
      const bySide = new Map<number, P3[][]>();
      for (const [a, b] of morph.residueBonds) {
        const side = sideOf.get(a) ?? -1;
        bySide.set(side, [...bySide.get(side) ?? [], [at(a), at(b)]]);
      }
      return bySide;
    })(),
    selectedBonds: morph.residueBonds
      .filter(([a]) =>
        morph.residues.find((r) => r.key === selected)?.points.includes(a)
      )
      .map(([a, b]) => [at(a), at(b)]),
    heteroPositions: hetero.map(at),
    heteroColors: hetero.map((i) => ELEMENT[morph.element[i]] ?? ELEMENT.C),
    heteroLabels: hetero.map((i) => morph.element[i]),
    lines,
    markers,
    lashes,
    distances,
    residueLabels: morph.residues.map((r) => ({
      at: (() => {
        const c = mean(r.points.map(at));
        return [c[0], c[1], c[2] + 0.5] as P3;
      })(),
      text: r.label,
    })),
    diagram,
    sticks,
    // The protein stays whole while the camera closes in, then fades away.
    cartoon: 1 - fade(time, BEAT.pocket + 0.2, BEAT.isolated),
    labels: fade(time, BEAT.pocket - 1, BEAT.pocket),
  };
}

const Scene: LC<
  {
    morph: Morph;
    time: number;
    selected: string | null;
    cut: number;
    /** Screen pixels per Å at the camera's target. */
    pxPerA: number;
  }
> = (
  { morph, time, selected, cut, pxPerA },
) => {
  const f = useMemo(() => frame(morph, time, selected), [
    morph,
    time,
    selected,
  ]);
  // Fill is the residue's chemistry; an interface's outline is its source.
  const discs = new Map<
    string,
    { kind: ResidueClass; side?: number; polygons: P3[][] }
  >();
  for (const r of morph.residues) {
    const group = `${r.kind}|${r.side}`;
    const entry = discs.get(group) ??
      { kind: r.kind, side: r.side, polygons: [] };
    entry.polygons.push(circle(r.disc.x, r.disc.y, DISC_Z, r.disc.radius));
    discs.set(group, entry);
  }
  const chosen = morph.residues.find((r) => r.key === selected);
  // Each source of an interface is drawn in its own colour.
  const sides = useMemo(() => {
    if (!morph.sides) return [{ select: PROTEIN, color: PROTEIN_COLOR }];
    return morph.sides.map((side, i) => {
      const [first, ...rest] = side.chains.map((id) => chain(id));
      return {
        select: and(PROTEIN, or(first, ...rest)),
        color: sideColor(morph, i) ?? PROTEIN_COLOR,
      };
    });
  }, [morph]);
  // While the protein is drawn, the pocket sits inside it: test depth so the
  // surrounding chain hides what it covers. Once it has faded, draw in order.
  const depth = f.cartoon > 0.02;
  return [
    f.cartoon > 0.02
      ? (
        // use.gpu's scissor plane cuts the protein in front of the pocket:
        // keep depth (towards the reader) ≤ cut.
        <ScissorPlane normal={[0, 0, -1]} offset={cut}>
          <Structure data={morph.data}>
            {sides.map(({ select, color }) => (
              <Cartoon
                select={select}
                color={color}
                opacity={f.cartoon}
              />
            ))}
          </Structure>
        </ScissorPlane>
      )
      : null,
    <FontLoader fonts={FONTS}>
      <Plot>
        {[...discs.values()].map(({ kind, side, polygons }) => (
          <Polygon
            depthTest={false}
            positions={polygons}
            fill={withAlpha(DISC[kind], f.diagram)}
            stroke={withAlpha(sideColor(morph, side) ?? DISC_EDGE, f.diagram)}
            width={sideColor(morph, side) ? 4 : 1.5}
          />
        ))}
        {chosen && f.diagram > 0.02
          ? (
            <Line
              depthTest={depth}
              positions={[
                circle(
                  chosen.disc.x,
                  chosen.disc.y,
                  DISC_Z,
                  chosen.disc.radius + 0.12,
                ),
              ]}
              color={[1, 1, 1, f.diagram]}
              width={3}
              loop
            />
          )
          : null}
        {f.lashes.length && f.diagram > 0.02
          ? (
            <Line
              depthTest={depth}
              positions={f.lashes}
              color={withAlpha(CONTACT_STYLE.hydrophobic.color, f.diagram)}
              width={3}
            />
          )
          : null}
        {f.sticks > 0.02
          ? [...f.residueBonds].map(([side, positions]) => (
            <Line
              depthTest={depth}
              positions={positions}
              color={withAlpha(
                sideColor(morph, side) ?? RESIDUE_BOND,
                f.sticks,
              )}
              width={3.5}
            />
          ))
          : null}
        {f.sticks > 0.02 && f.selectedBonds.length
          ? (
            <Line
              depthTest={depth}
              positions={f.selectedBonds}
              color={[1, 1, 1, f.sticks]}
              width={5}
            />
          )
          : null}
        {f.ligandBonds.length
          ? (
            <Line
              depthTest={depth}
              positions={f.ligandBonds}
              color={LIGAND_BOND}
              width={4}
            />
          )
          : null}
        {f.diagram > 0.02 && f.doubles.length
          ? (
            <Line
              depthTest={depth}
              positions={f.doubles}
              color={withAlpha(LIGAND_BOND, f.diagram)}
              width={3}
            />
          )
          : null}
        {f.diagram < 0.98 && f.heteroPositions.length
          ? (
            <Point
              depthTest={depth}
              positions={f.heteroPositions}
              colors={f.heteroColors}
              size={9}
              opacity={1 - f.diagram}
              shape="circle"
            />
          )
          : null}
        {[...f.lines].flatMap(([type, { segments, wide }]) => {
          const style = CONTACT_STYLE[type];
          const faint = type === "hydrophobic" ? 1 - 0.75 * f.diagram : 1;
          return [
            segments.length
              ? (
                <Line
                  positions={segments}
                  color={withAlpha(style.color, faint)}
                  width={2}
                  depthTest={depth}
                  zBias={4}
                />
              )
              : null,
            wide.length
              ? (
                <Line
                  positions={wide}
                  color={style.color}
                  width={4}
                  depthTest={depth}
                  zBias={4}
                />
              )
              : null,
          ];
        })}
        {f.markers.length
          ? (
            <Point
              positions={f.markers}
              color={[1, 0.85, 0.4, 1]}
              size={7}
              shape="circle"
              depthTest={depth}
            />
          )
          : null}
        {f.diagram > 0.02 && f.heteroPositions.length
          ? (
            <Label
              positions={f.heteroPositions}
              labels={f.heteroLabels}
              colors={f.heteroColors.map((c) => withAlpha(c, f.diagram))}
              size={15}
              weight="bold"
              depthTest={false}
              zBias={8}
            />
          )
          : null}
        <Label
          positions={f.residueLabels.map((l) => l.at)}
          labels={f.residueLabels.map((l) => l.text)}
          // A label fits inside its disc: smaller type when a crowded diagram
          // is drawn small, never larger than 13 px.
          size={Math.max(8, Math.min(13, 0.62 * pxPerA))}
          color={[0.92, 0.95, 1, f.labels]}
          depthTest={false}
          zBias={10}
        />
        {f.distances.length
          ? (
            <Label
              positions={f.distances.map((d) => d.at)}
              labels={f.distances.map((d) => d.text)}
              color={[0.75, 0.95, 0.8, 0.9]}
              size={10}
              offset={[0, 8]}
              depthTest={false}
              zBias={10}
            />
          )
          : null}
      </Plot>
    </FontLoader>,
  ];
};

interface ViewState {
  morph: Morph;
  time: number;
  selected: string | null;
  view: number;
}

/** Holds the page's state; the DOM controls update it through `bus`. */
const Stage: LC<{ initial: ViewState; bus: EventTarget; host: HTMLElement }> = (
  { initial, bus, host },
) => {
  const [state, setState] = useState(initial);
  useResource((dispose) => {
    const listener = (event: Event) =>
      setState((s) => ({
        ...s,
        ...(event as CustomEvent<Partial<ViewState>>).detail,
      }));
    bus.addEventListener("state", listener);
    host.dataset.webgpu = "ready";
    dispose(() => bus.removeEventListener("state", listener));
  }, [bus, host]);
  useResource(() => {
    host.dataset.time = state.time.toFixed(3);
  }, [state.time]);
  const { width, height, pixelRatio } = useContext(RenderContext);
  const { morph, time, selected, view } = state;
  // Radius and target from the timeline: the whole protein, then the pocket.
  const [baseRadius, tx, ty, tz, cut] = sample(morph.camera, time) as number[];
  // The diagram radius assumes a 1.3:1 viewport. Reserve the same horizontal
  // space on portrait canvases, easing the extra distance in with the diagram.
  const radius = baseRadius *
    (1 + Math.max(0, 1.3 * height / Math.max(1, width) - 1) *
        fade(time, BEAT.flat, BEAT.diagram));
  const target = [tx, ty, tz];
  return use(OrbitControls, {
    // Reseed all orbit controls, including pitch and zoom, at the same beat.
    version: view,
    // The user's zoom is a factor on the story's radius.
    radius: 1,
    minRadius: 0.25,
    maxRadius: 4,
    render: (zoom: number, bearing: number, pitch: number) => (
      <OrbitCamera
        radius={radius * zoom}
        bearing={bearing}
        pitch={pitch}
        target={target}
      >
        <Pass lights>
          <AmbientLight color={[0.75, 0.8, 0.9]} intensity={0.6} />
          <DirectionalLight
            direction={[-0.4, -0.5, -1]}
            color={[1, 0.96, 0.9]}
            intensity={1.4}
          />
          <Scene
            morph={morph}
            time={time}
            selected={selected}
            cut={cut}
            // OrbitCamera's vertical field of view is π/3.
            pxPerA={height / pixelRatio / 2 /
              (radius * zoom * Math.tan(Math.PI / 6))}
          />
        </Pass>
      </OrbitCamera>
    ),
  });
};

export const experiment: Experiment = {
  title: "Interaction morph",
  summary:
    "From the whole protein in 3D, into the ligand's pocket, then flattened into a 2D interaction diagram, the same atoms and contacts throughout. Imatinib in c-Kit and donepezil in acetylcholinesterase.",
  mount(host, params) {
    let live = true;
    let fiber: ReturnType<typeof render> | null = null;
    let playing = 0;
    const bus = new EventTarget();
    const send = (detail: Partial<ViewState>) =>
      bus.dispatchEvent(new CustomEvent("state", { detail }));
    const initialId = (params.get("pdb") ?? "1t46") as ComplexId;
    const startTime = Math.max(
      0,
      Math.min(END, Number(params.get("t") ?? 0) || 0),
    );
    host.innerHTML = `<style>
      .experiment:has(.morph) h1 { font-size: clamp(1.9rem, 4vw, 3.15rem); }
      .experiment-canvas:has(.morph) { height: auto; overflow: visible; touch-action: auto; background: #0c1525; }
      .morph { display: grid; grid-template-columns: minmax(0, 1.7fr) minmax(0, 1fr); gap: 1px; background: #263449; border: 1px solid #263449; border-radius: 12px; overflow: hidden; }
      .morph-scene, .morph-side, .morph-notes { min-width: 0; background: #0c1525; }
      .morph-toolbar, .morph-notes, .morph-side { padding: .8rem 1rem; }
      .morph-toolbar { display: flex; flex-wrap: wrap; gap: .5rem; align-items: center; }
      .morph button { position: static; background: #142237; color: #dce8f7; border: 1px solid #354760; border-radius: 6px; font-size: .86rem; padding: .35rem .6rem; }
      .morph button:hover { background: #20324c; }
      .morph button[aria-pressed=true] { background: #233a54; border-color: #9cc9f3; color: #fff; }
      .morph-toolbar input[type=range] { flex: 1 1 10rem; accent-color: #9cc9f3; }
      .morph-viewport { position: relative; height: clamp(360px, 58vh, 560px); touch-action: none; }
      .morph-hint, .morph-caption, .morph-notes, .morph-legend { color: #a9bad0; font-size: .84rem; }
      .morph-hint { margin: .55rem 1rem .8rem; }
      .morph-side h2 { margin: 0; font-size: 1.1rem; }
      .morph-caption { margin: .4rem 0 .7rem; }
      .morph-results { overflow: auto; max-height: clamp(260px, 48vh, 470px); display: grid; align-content: start; gap: .2rem; }
      .morph-results button { display: grid; grid-template-columns: 5.2rem 1fr 3.2rem; gap: .4rem; text-align: left; font-variant-numeric: tabular-nums; }
      .morph-swatch { display: inline-block; width: .7rem; height: .7rem; border-radius: 50%; margin-right: .35rem; vertical-align: -1px; }
      .morph-ring { background: transparent !important; border: 3px solid; box-sizing: border-box; }
      .morph-legend { display: flex; flex-wrap: wrap; gap: .3rem .9rem; margin: 0 1rem .8rem; }
      .morph-notes { grid-column: 1 / -1; margin: 0; }
      @media (max-width: 800px) { .morph { grid-template-columns: 1fr; } .morph-viewport { height: 380px; } }
    </style>
    <section class="morph" aria-label="Interaction morph">
      <div class="morph-scene">
        <div class="morph-toolbar" role="group" aria-label="Complex">
          ${
      Object.entries(COMPLEXES).map(([id, c]) =>
        `<button type="button" data-complex="${id}" aria-pressed="${
          id === initialId
        }">${c.title}</button>`
      ).join("")
    }
        </div>
        <div class="morph-toolbar" role="group" aria-label="Morph">
          <button type="button" data-beat="context">Protein</button>
          <button type="button" data-beat="pocket">Pocket</button>
          <button type="button" data-beat="isolated">Ligand</button>
          <button type="button" data-beat="flat">Flatten</button>
          <button type="button" data-beat="diagram">Diagram</button>
          <button type="button" data-play aria-pressed="false">Play</button>
          <input type="range" min="0" max="${END * 1000}" step="10" value="${
      startTime * 1000
    }" aria-label="Morph time" />
          <button type="button" data-face>Face</button>
        </div>
        <div id="interaction-morph-viewport" class="morph-viewport"></div>
        <div class="morph-legend">${
      Object.values(CONTACT_STYLE).map((s) =>
        `<span><span class="morph-swatch" style="background: rgb(${
          s.color.slice(0, 3).map((c) => Math.round(c * 255))
        })"></span>${s.name}</span>`
      ).join("")
    }</div>
        <div class="morph-legend morph-sources"></div>
        <p class="morph-hint">Scrub or play from the whole protein to the diagram · drag to orbit, scroll to zoom · Face restores the diagram's view.</p>
      </div>
      <div class="morph-side">
        <h2>Contacts</h2>
        <p class="morph-caption" role="status">Loading…</p>
        <div class="morph-results" role="group" aria-label="Contacts"></div>
      </div>
      <p class="morph-notes">RCSB PDB ${
      Object.keys(COMPLEXES).map((id) =>
        `<a href="https://www.rcsb.org/structure/${id.toUpperCase()}">${id.toUpperCase()}</a>`
      ).join(" · ")
    } · ligand chemistry from each entry · 2D depiction by <a href="https://www.rdkit.org/">RDKit.js</a> ${RDKIT_VERSION} (CoordGen) · contact rules and pose after <a href="https://github.com/jakob-steuer/bindview">BindView</a> (MIT, DOI 10.5281/zenodo.24568132). Contacts are geometric heuristics, not affinity scores. Hydrogen bonds use heavy-atom distances without a hydrogen angle; metal contacts and water bridges are not modeled.</p>
    </section>`;
    const viewport = host.querySelector<HTMLElement>(
      "#interaction-morph-viewport",
    )!;
    const status = host.querySelector<HTMLElement>(".morph-caption")!;
    const results = host.querySelector<HTMLElement>(".morph-results")!;
    const slider = host.querySelector<HTMLInputElement>("input[type=range]")!;
    const play = host.querySelector<HTMLButtonElement>("[data-play]")!;
    const sources = host.querySelector<HTMLElement>(".morph-sources")!;
    const isolate = host.querySelector<HTMLButtonElement>(
      '[data-beat="isolated"]',
    )!;
    let selected: string | null = null;
    let view = 0;
    const setTime = (seconds: number) => {
      slider.value = String(Math.round(seconds * 1000));
      send({ time: seconds });
    };
    const stop = () => {
      cancelAnimationFrame(playing);
      playing = 0;
      play.setAttribute("aria-pressed", "false");
    };
    slider.oninput = () => {
      stop();
      send({ time: Number(slider.value) / 1000 });
    };
    host.querySelectorAll<HTMLButtonElement>("[data-beat]").forEach(
      (button) => {
        button.onclick = () => {
          stop();
          setTime(BEAT[button.dataset.beat as keyof typeof BEAT]);
        };
      },
    );
    play.onclick = () => {
      if (playing) return stop();
      play.setAttribute("aria-pressed", "true");
      // Always play forward; from the end, replay from the start. A frame's
      // timestamp can precede the click, so elapsed time is clamped at 0.
      const value = Number(slider.value) / 1000;
      const from = value >= END ? 0 : value;
      const started = performance.now();
      const tick = (now: number) => {
        const t = Math.min(END, from + Math.max(0, now - started) / 1000);
        setTime(t);
        playing = t < END ? requestAnimationFrame(tick) : 0;
        if (!playing) play.setAttribute("aria-pressed", "false");
      };
      playing = requestAnimationFrame(tick);
    };
    host.querySelector<HTMLButtonElement>("[data-face]")!.onclick = () =>
      send({ view: ++view });

    const morphs = new Map<ComplexId, Promise<Morph>>();
    const morphOf = (id: ComplexId) => {
      let loading = morphs.get(id);
      if (!loading) {
        const c = complex(id);
        loading = c.interface
          ? loadStructure(c.url, c.title).then((data) =>
            buildInterfaceMorph(data, c.interface!, c.title)
          )
          : Promise.all([loadRDKit(), loadStructure(c.url, c.title)])
            .then(([RDKit, data]) =>
              buildMorph(RDKit, data, c.site!, c.title, c.sides)
            );
        morphs.set(id, loading);
        loading.catch(() => morphs.delete(id));
      }
      return loading;
    };
    const table = (morph: Morph, id: ComplexId) => {
      results.replaceChildren();
      const buttons: HTMLButtonElement[] = [];
      for (const c of morph.contacts) {
        const style = CONTACT_STYLE[c.type];
        const button = document.createElement("button");
        button.type = "button";
        button.dataset.residue = c.key;
        button.setAttribute("aria-pressed", String(c.key === selected));
        button.setAttribute(
          "aria-label",
          `${c.label}, ${style.name}, ${c.distance.toFixed(2)} Å`,
        );
        const sites = c.partner
          ? [`↔ ${c.partner.label}`]
          : c.ligand.map((i) => morph.ligand.names[i]);
        const ring = (c.type === "pi_stacking" || c.type === "pi_cation") &&
          morph.ligand.rings.some((r) =>
            r.length === c.ligand.length && r.every((i) => c.ligand.includes(i))
          );
        button.innerHTML =
          `<span>${c.label}</span><span><span class="morph-swatch" style="background: rgb(${
            style.color.slice(0, 3).map((v) => Math.round(v * 255))
          })"></span>${style.name} · ${
            ring ? "ring" : sites.join(", ")
          }</span><span>${c.distance.toFixed(2)}</span>`;
        button.onclick = () => {
          selected = selected === c.key ? null : c.key;
          for (const b of buttons) {
            b.setAttribute(
              "aria-pressed",
              String(b.dataset.residue === selected),
            );
          }
          send({ selected });
        };
        buttons.push(button);
        results.append(button);
      }
      const residues = new Set(morph.contacts.map((c) => c.key)).size;
      const c = complex(id);
      const unplaced = morph.unplaced.length
        ? ` Unplaced: ${morph.unplaced.join(", ")}.`
        : "";
      status.textContent = c.interface
        ? `${morph.contacts.length} contacts between ${
          new Set(morph.contacts.map((x) => x.key)).size
        } residues of ${
          c.interface.first.map((s) => s.name).join(" and ")
        } and ${
          new Set(morph.contacts.map((x) => x.partner!.key)).size
        } of the ${c.interface.second.name}. ${c.note}`
        : `${morph.contacts.length} contacts with ${residues} residues of ${morph.ligand.names.length}-atom ${
          siteName(c.site!)
        }. Pose fit ${morph.pose.fit.toFixed(2)} Å RMS. ${c.note}${unplaced}`;
      // Which colour is which source, for an interface's outlines and sticks.
      sources.innerHTML = (morph.sides ?? []).map((side) =>
        `<span><span class="morph-swatch morph-ring" style="border-color: rgb(${
          (side.color ?? []).slice(0, 3).map((v) => Math.round(v * 255))
        })"></span>${side.name}</span>`
      ).join("");
      sources.hidden = !morph.sides;
      host.dataset.contacts = String(morph.contacts.length);
      host.dataset.complex = id;
    };
    let request = 0;
    const choose = (id: ComplexId) => {
      const pending = ++request;
      host.querySelectorAll<HTMLButtonElement>("[data-complex]").forEach((b) =>
        b.setAttribute("aria-pressed", String(b.dataset.complex === id))
      );
      status.textContent = `Loading ${complex(id).title}${
        complex(id).interface ? "" : " and RDKit.js"
      }…`;
      isolate.textContent = complex(id).interface
        ? "Interface"
        : complex(id).site!.comp
        ? "Ligand"
        : "Peptide";
      void morphOf(id).then((morph) => {
        if (!live || pending !== request) return;
        selected = null;
        table(morph, id);
        const time = Number(slider.value) / 1000;
        if (!fiber) {
          fiber = render(use(SharedWebGPU, {
            fallback: (error: unknown) => {
              viewport.dataset.webgpu = "error";
              document.querySelector("[data-webgpu-error]")!.textContent =
                String(error);
              return null;
            },
            children: use(AutoCanvas, {
              selector: "#interaction-morph-viewport",
              samples: 4,
              backgroundColor: [0.035, 0.055, 0.09, 1],
              children: use(Stage, {
                initial: { morph, time, selected, view },
                bus,
                host: viewport,
              }),
            }),
          }));
        } else send({ morph, selected, view: ++view });
      }).catch((error) => {
        if (live && pending === request) {
          status.textContent = String(
            error instanceof Error ? error.message : error,
          );
        }
      });
    };
    host.querySelectorAll<HTMLButtonElement>("[data-complex]").forEach((b) => {
      b.onclick = () => choose(b.dataset.complex as ComplexId);
    });
    choose(COMPLEXES[initialId] ? initialId : "1t46");
    return () => {
      live = false;
      stop();
      if (fiber) unmount(fiber);
      host.replaceChildren();
    };
  },
};
