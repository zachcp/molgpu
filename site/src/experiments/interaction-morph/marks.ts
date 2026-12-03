/**
 * The morph's atom-driven marks on the GPU: residue and ligand sticks, double
 * bonds and heteroatom dots. The three keys of every point and the index
 * buffers are uploaded once per complex; a frame writes only uniforms (which
 * keys to blend and how far, and the fades), and every mark's position is
 * evaluated in WGSL from them. Text labels stay plot `Label`s on the CPU: plot
 * 0.21.0's Label counts its items from CPU positions.
 */
import { keyed, type LC, useMemo } from "@use-gpu/live";
import {
  LineLayer,
  PointLayer,
  useRawSource,
  useShader,
  useShaderRef,
} from "@use-gpu/workbench";
import { wgsl } from "@use-gpu/shader/wgsl";
import type { Morph } from "./morph.ts";

type RGBA = readonly [number, number, number, number];

// Point `i` blended between two keys; the stage is (key a, key b, weight,
// point count).
const POINT = wgsl`
@link fn getKey(i: u32) -> vec4<f32>;
@link fn getStage() -> vec4<f32>;
@export fn getPoint(i: u32) -> vec4<f32> {
  let s = getStage();
  let n = u32(s.w);
  let a = getKey(u32(s.x) * n + i).xyz;
  let b = getKey(u32(s.y) * n + i).xyz;
  return vec4<f32>(mix(a, b, s.z), 1.0);
}
`;

// One vertex per index: the point it names.
const GATHER = wgsl`
@link fn getPoint(i: u32) -> vec4<f32>;
@link fn getIndex(i: u32) -> u32;
@export fn getPosition(i: u32) -> vec4<f32> { return getPoint(getIndex(i)); }
`;

// A bond end (self, other, inset Å, sideways Å): moved towards the other end
// by inset × fade, and across the bond in the diagram plane by sideways.
const BOND = wgsl`
@link fn getPoint(i: u32) -> vec4<f32>;
@link fn getEnd(i: u32) -> vec4<f32>;
@link fn getFade() -> f32;
@export fn getPosition(i: u32) -> vec4<f32> {
  let e = getEnd(i);
  let p = getPoint(u32(e.x)).xyz;
  let d = getPoint(u32(e.y)).xyz - p;
  let l = max(length(d), 1e-4);
  var n = vec3<f32>(-d.y, d.x, 0.0);
  let m = length(n);
  n = select(vec3<f32>(0.0), n / m, m > 1e-4);
  return vec4<f32>(p + d * min(0.45, e.z * getFade() / l) + n * e.w, 1.0);
}
`;

// A per-item colour with its alpha scaled by a fade (a uniform).
const FADED = wgsl`
@link fn getBase(i: u32) -> vec4<f32>;
@link fn getFade() -> f32;
@export fn getColor(i: u32) -> vec4<f32> {
  let c = getBase(i);
  return vec4<f32>(c.rgb, c.a * getFade());
}
`;

/** Storage needs one element; layers with nothing to draw are not mounted. */
const padded = <T extends Float32Array | Uint32Array | Int32Array>(
  array: T,
  width: number,
  make: (n: number) => T,
): T => array.length ? array : make(width);
const f32 = (values: readonly number[], width: number) =>
  padded(Float32Array.from(values), width, (n) => new Float32Array(n));
const u32 = (values: readonly number[]) =>
  padded(Uint32Array.from(values), 1, (n) => new Uint32Array(n));
/** RawLines segment codes for separate two-point lines: start, end. */
const pairs = (count: number) =>
  padded(
    Int32Array.from({ length: count }, (_, i) => i % 2 ? 2 : 1),
    1,
    (n) => new Int32Array(n),
  );

/** Static GPU inputs for one morph, rebuilt only when the morph changes. */
function useBuffers(
  morph: Morph,
  colors: {
    element: Readonly<Record<string, RGBA>>;
    residue: RGBA;
  },
  sideColor: (side: number | undefined) => RGBA | undefined,
) {
  const data = useMemo(() => {
    const n = morph.ligand.names.length;
    const { keys, pointCount, element } = morph;
    const k = new Float32Array(4 * keys.length * pointCount);
    keys.forEach((key, j) => {
      for (let i = 0; i < pointCount; i++) {
        k.set(
          [key[3 * i], key[3 * i + 1], key[3 * i + 2], 1],
          4 * (j * pointCount + i),
        );
      }
    });
    // Residue sticks, coloured by their source when the complex names one.
    const sideOf = new Map<number, number | undefined>();
    for (const r of morph.residues) {
      for (const i of r.points) sideOf.set(i, r.side);
    }
    const residue = morph.residueBonds.flat();
    const residueColor = residue.flatMap((i) => [
      ...(sideColor(sideOf.get(i)) ?? colors.residue),
    ]);
    // Ligand bonds stop short of a heteroatom's letter in 2D; double bonds
    // get a shorter second line, on the inside of a ring or towards the
    // substituents, as a drawing has. Sides are fixed at the diagram key.
    const key2 = keys[keys.length - 1];
    const xy = (i: number) => [key2[3 * i], key2[3 * i + 1]];
    const gap = (i: number) => element[i] === "C" ? 0 : 0.42;
    const ends: number[] = [];
    const doubles: number[] = [];
    for (const { a, b, order } of morph.ligandBonds) {
      ends.push(a, b, gap(a), 0, b, a, gap(b), 0);
      if (order !== 2) continue;
      const [ax, ay] = xy(a), [bx, by] = xy(b);
      const dx = bx - ax, dy = by - ay, l = Math.hypot(dx, dy) || 1;
      const ring = morph.ligand.rings.find((r) =>
        r.includes(a) && r.includes(b)
      );
      const near = ring ??
        [...morph.ligand.neighbors[a], ...morph.ligand.neighbors[b]]
          .filter((j) => j !== a && j !== b);
      const c = near.length
        ? near.map(xy).reduce(
          (s, p) => [s[0] + p[0] / near.length, s[1] + p[1] / near.length],
          [0, 0],
        )
        : [ax, ay];
      const side = (c[0] - ax) * -dy / l + (c[1] - ay) * dx / l < 0
        ? -0.42
        : 0.42;
      doubles.push(a, b, 0.16 * l, side, b, a, 0.16 * l, -side);
    }
    const hetero = [...Array(n).keys()].filter((i) => element[i] !== "C");
    const heteroColor = hetero.flatMap((i) => [
      ...(colors.element[element[i]] ?? colors.element.C),
    ]);
    return {
      keys: k,
      residue: u32(residue),
      residueColor: f32(residueColor, 4),
      residueCount: residue.length,
      ends: f32(ends, 4),
      endCount: ends.length / 4,
      doubles: f32(doubles, 4),
      doubleCount: doubles.length / 4,
      hetero: u32(hetero),
      heteroColor: f32(heteroColor, 4),
      heteroCount: hetero.length,
      lines: pairs(
        Math.max(residue.length, ends.length / 4, doubles.length / 4),
      ),
    };
  }, [morph, colors, sideColor]);
  return {
    data,
    keys: useRawSource(data.keys, "vec4<f32>"),
    residue: useRawSource(data.residue, "u32"),
    residueColor: useRawSource(data.residueColor, "vec4<f32>"),
    ends: useRawSource(data.ends, "vec4<f32>"),
    doubles: useRawSource(data.doubles, "vec4<f32>"),
    hetero: useRawSource(data.hetero, "u32"),
    heteroColor: useRawSource(data.heteroColor, "vec4<f32>"),
    lines: useRawSource(data.lines, "i32"),
  };
}

export interface MarksProps {
  morph: Morph;
  /** From `stageAt`: the two keys to blend and the weight between them. */
  stage: readonly number[];
  /** Point indices of the selected residue's sticks, as bond pairs. */
  selected: Uint32Array;
  colors: {
    element: Readonly<Record<string, RGBA>>;
    residue: RGBA;
    ligand: RGBA;
  };
  /** The colour of a residue's source (chain group), if it has one. */
  side: (side: number | undefined) => RGBA | undefined;
  /** 0 to 1: the 2D marks and the residue sticks. */
  diagram: number;
  sticks: number;
  /** Test depth against the protein while it is drawn. */
  depth: boolean;
}

/** Sticks and heteroatom dots of a morph, positioned in WGSL. */
export const Marks: LC<MarksProps> = (props) => {
  const { morph, stage, selected, colors, diagram, sticks, depth } = props;
  const buffers = useBuffers(morph, colors, props.side);
  const { data } = buffers;
  const stageRef = useShaderRef([
    stage[0],
    stage[1],
    stage[2],
    morph.pointCount,
  ]);
  const point = useShader(POINT, [buffers.keys, stageRef]);
  const diagramRef = useShaderRef(diagram);
  const onRef = useShaderRef(1);
  const sticksRef = useShaderRef(sticks);
  const heteroRef = useShaderRef(1 - diagram);

  const residue = useShader(GATHER, [point, buffers.residue]);
  const residueColor = useShader(FADED, [buffers.residueColor, sticksRef]);
  const picked = useRawSource(
    selected.length ? selected : new Uint32Array(1),
    "u32",
  );
  const chosen = useShader(GATHER, [point, picked]);
  const singles = useShader(BOND, [point, buffers.ends, diagramRef]);
  const doubles = useShader(BOND, [point, buffers.doubles, onRef]);
  const hetero = useShader(GATHER, [point, buffers.hetero]);
  const heteroDot = useShader(FADED, [buffers.heteroColor, heteroRef]);

  const line = { depthTest: depth, segments: buffers.lines };
  const marks = [];
  if (sticks > 0.02 && data.residueCount) {
    marks.push(keyed(LineLayer, "residue", {
      ...line,
      positions: residue,
      colors: residueColor,
      count: data.residueCount,
      width: 3.5,
    }));
  }
  if (sticks > 0.02 && selected.length) {
    marks.push(keyed(LineLayer, "selected", {
      ...line,
      positions: chosen,
      color: [1, 1, 1, sticks],
      count: selected.length,
      width: 5,
    }));
  }
  if (data.endCount) {
    marks.push(keyed(LineLayer, "ligand", {
      ...line,
      positions: singles,
      color: [...colors.ligand],
      count: data.endCount,
      width: 4,
    }));
  }
  if (diagram > 0.02 && data.doubleCount) {
    marks.push(keyed(LineLayer, "double", {
      ...line,
      positions: doubles,
      color: [...colors.ligand.slice(0, 3), colors.ligand[3] * diagram],
      count: data.doubleCount,
      width: 3,
    }));
  }
  if (diagram < 0.98 && data.heteroCount) {
    marks.push(keyed(PointLayer, "hetero", {
      positions: hetero,
      colors: heteroDot,
      count: data.heteroCount,
      size: 9,
      shape: "circle",
      depthTest: depth,
    }));
  }
  return marks;
};
