// A model's weight matrices as slabs in 3D, for any `ModelLayout` from
// @molgpu/nn. "Stacked" piles the slabs along the view's left-to-right axis
// in layout order and blends them additively, so the stack reads as a
// glowing volume; "unstacked" flies them out (staggered, in order) into a
// grid with one column per stage. A matrix with a GPU buffer is coloured by a
// fragment shader reading the original weights or compact mean-|w| tiles; one
// without (a layout from a safetensors header) is a tinted slab of its true
// shape. Native use.gpu owns drawing, orbit controls and the frame loop;
// the model owns layout, focus and the borrowed weight/summary buffers.
import type { ModelLayout } from "@molgpu/nn";
import {
  provide,
  render,
  unmount,
  use,
  useMemo,
  useResource,
  useState,
  wrap,
} from "@use-gpu/live";
import { AutoCanvas } from "@use-gpu/webgpu";
import {
  DeviceContext,
  OrbitCamera,
  Pass,
  RawFaces,
  ShaderFlatMaterial,
  useRenderContext,
  useShader,
  useShaderRefs,
  useViewContext,
} from "@use-gpu/workbench";
import {
  type PointerEvent as CanvasPointerEvent,
  Queue,
  useAnimationFrame,
  useNoAnimationFrame,
  usePerFrame,
} from "@use-gpu/frame";
import { type ActionMap, OrbitControls } from "@use-gpu/interact";
import { makeOrbitMatrix } from "@use-gpu/core";
import { wgsl } from "@use-gpu/shader/wgsl";

/** A matrix to draw: its layout entry plus, optionally, its data. */
export interface StackMatrix {
  readonly name: string;
  /** [rows, columns]: height and width of the slab, preserving checkpoint axes. */
  readonly shape: readonly [number, number];
  /** Identical copies (MoE experts), drawn as a thicker slab; 1 when absent. */
  readonly count?: number;
  /** Storage dtype, for the hover readout. */
  readonly dtype?: string;
  /** Row-major f32 weights or tile means; absent for shape-only slabs. */
  readonly buffer?: GPUBuffer;
  /** CPU copy of the values, for the hover readout. */
  readonly values?: Float32Array;
  /** Largest |value|, for the diverging palette. */
  readonly scale?: number;
  /** When present, values are snapshot mean |w| per tile, not individual weights. */
  readonly tileSize?: number;
}

export interface StackStage {
  readonly label: string;
  readonly matrices: readonly StackMatrix[];
}

/** Stages of a layout with no data: every slab drawn from its shape. */
export const shapeOnly = (layout: ModelLayout): StackStage[] =>
  layout.stages.map((s) => ({ label: s.label, matrices: s.matrices }));

const CORNER = wgsl`
// A box: corner bits x = 1, y = 2, z = 4; two triangles per face, front and
// back faces first, then the four sides.
const FACES = array<u32, 36>(
  4u, 5u, 6u, 6u, 5u, 7u,   0u, 2u, 1u, 1u, 2u, 3u,
  1u, 3u, 5u, 5u, 3u, 7u,   0u, 4u, 2u, 2u, 4u, 6u,
  2u, 3u, 6u, 6u, 3u, 7u,   0u, 1u, 4u, 4u, 1u, 5u);

@export fn corner(i: u32) -> vec4<f32> {
  let c = FACES[i];
  let local = vec3<f32>(f32(c & 1u), f32((c >> 1u) & 1u), f32((c >> 2u) & 1u)) - 0.5;
  return vec4<f32>(local, select(0.0, 1.0, i >= 12u));
}
`;

const POSITIONS = wgsl`
@link fn getCorner(i: u32) -> vec4<f32>;
@link fn getCenter() -> vec3<f32>;
@link fn getSize() -> vec4<f32>;
@export fn position(i: u32) -> vec4<f32> {
  return vec4<f32>(getCenter() + getCorner(i).xyz * getSize().xyz, 1.0);
}
`;

const UVS = wgsl`
@link fn getCorner(i: u32) -> vec4<f32>;
@export fn uv(i: u32) -> vec4<f32> {
  let local = getCorner(i);
  // Columns run along x, rows down y; sides take border cells.
  return vec4<f32>(clamp(vec2<f32>(local.x + 0.5, 0.5 - local.y), vec2<f32>(0.0), vec2<f32>(0.9999)), local.w, 0.0);
}
`;

const COLOR = wgsl`
@optional @link fn getValue(i: u32) -> f32 { return 0.0; };
@link fn getSize() -> vec4<f32>;
@link fn getShape() -> vec2<u32>;
@link fn getScale() -> f32;
@link fn getTint() -> vec2<f32>;
@link fn getTileSize() -> u32;

fn hueColor(h: f32) -> vec3<f32> {
  let k = vec3<f32>(0.0, 2.0 / 3.0, 1.0 / 3.0);
  return 0.5 + 0.35 * cos(6.2831853 * (h + k));
}

@export fn color(c: vec4<f32>, uv: vec4<f32>, st: vec4<f32>) -> vec4<f32> {
  let size = getSize();
  let shape = getShape();
  let tint = getTint();
  var color: vec3<f32>;
  if (tint.y >= 0.0) {
    // Shape only: a flat stage tint with a faint 8 x 8 grid of the matrix.
    let g = fract(uv.xy * 8.0);
    let line = select(0.0, 0.25, min(g.x, g.y) < 0.04);
    color = hueColor(tint.y) * (0.22 + line) * size.w;
  } else {
    let tile = getTileSize();
    let row = min(u32(uv.y * f32(shape.x)), shape.x - 1u);
    let col = min(u32(uv.x * f32(shape.y)), shape.y - 1u);
    let columns = (shape.y + tile - 1u) / tile;
    let t = getValue((row / tile) * columns + col / tile) / getScale();
    let hue = select(vec3<f32>(0.25, 0.62, 1.0), vec3<f32>(1.0, 0.55, 0.15), t > 0.0);
    color = hue * pow(clamp(abs(t), 0.0, 1.0), 0.7) * size.w;
  }
  let frame = mix(vec3<f32>(0.07), vec3<f32>(1.0, 0.92, 0.3), tint.x);
  if (uv.z > 0.5) {
    // Slab edges: a solid tint so the thickness reads from the side.
    return vec4<f32>(color * 0.6 + vec3<f32>(0.05, 0.09, 0.14) + frame * 0.6, 1.0);
  }
  let edge = min(min(uv.x, 1.0 - uv.x) * size.x,
                 min(uv.y, 1.0 - uv.y) * size.y);
  if (edge < size.z * 0.25) { color += frame; }
  return vec4<f32>(color, 1.0);
}
`;

type Vec3 = [number, number, number];
const STAGGER = 0.6; // fraction of the transition spent staggering planes
const DURATION = 1600; // ms for a full stack <-> unstack transition
const FOV = 0.8;
/** Largest matrix side in world units; smaller models keep 1/32 per cell. */
const SPAN = 48;
// Looking from -x, the stack's +z (later stages) runs to the right on screen,
// so the forward pass reads left to right as in the unstacked grid.
const STACK_VIEW = { yaw: -0.85, pitch: 0.42 };
const FLAT_VIEW = { yaw: 0, pitch: 0 };
/** Width : height the unstacked grid wraps toward. */
const ASPECT = 1.8;

const smooth = (x: number) => {
  const t = Math.min(1, Math.max(0, x));
  return t * t * (3 - 2 * t);
};
const ORBIT_BINDINGS: ActionMap = {
  move: null,
  rotate: [{ button: "left" }, { button: "middle" }, { button: "right" }],
  zoom: [{ wheel: true }],
};

interface Plane {
  readonly matrix: StackMatrix;
  readonly stage: number;
  readonly order: number;
  readonly size: [number, number];
  readonly flat: Vec3;
  /** Centre drawn last frame, for picking. */
  center: Vec3;
  /** Current slab depth, including repeated experts. */
  thickness: number;
}

const Slab = ({ plane, alpha, highlight, hue }: {
  plane: Plane;
  alpha: number;
  highlight: number;
  hue: number;
}) => {
  const { matrix, center, size, thickness } = plane;
  const tile = matrix.tileSize ?? 1;
  // Borrow the model's storage directly: no RawData upload or buffer owner here.
  const values = useMemo(() => {
    const length = Math.ceil(matrix.shape[0] / tile) *
      Math.ceil(matrix.shape[1] / tile);
    return matrix.buffer
      ? {
        buffer: matrix.buffer,
        format: "f32",
        length,
        size: [length],
        version: 0,
      }
      : null;
  }, [matrix, tile]);
  const [origin, dimensions, shape, scale, tint, tiles] = useShaderRefs<
    number | number[]
  >(
    center,
    [...size, thickness, alpha],
    [...matrix.shape],
    matrix.scale ?? 1,
    [highlight, hue],
    tile,
  );
  const positions = useShader(POSITIONS, [CORNER, origin, dimensions]);
  const uvs = useShader(UVS, [CORNER]);
  const fragment = useShader(COLOR, [
    values,
    dimensions,
    shape,
    scale,
    tint,
    tiles,
  ]);
  return use(ShaderFlatMaterial, {
    fragment,
    children: use(RawFaces, {
      positions,
      uvs,
      count: 36,
      side: "both",
      shaded: false,
      shadow: false,
      blend: "add",
      depthTest: false,
      depthWrite: false,
    }),
  });
};

/** The 3D weights view; `onSelect` receives the clicked matrix's name. */
export class WeightStack {
  readonly canvas: HTMLCanvasElement;
  #fiber: ReturnType<typeof render> | null = null;
  #invalidate: (() => void) | null = null;
  #planes: Plane[] = [];
  #stages = 0;
  #cell = 1 / 32;
  #largest = 1;
  #tip: HTMLElement;
  #onSelect: (name: string) => void;
  #labels: { element: HTMLElement; plane: Plane }[] = [];
  #viewProj: ArrayLike<number> = new Float32Array(16);
  #pickRay: ReturnType<typeof useViewContext>["pick"] | null = null;
  #cleanup: (() => void)[] = [];
  // Stack (0) to unstacked (1): current value, goal, and the last frame time.
  #t = 0;
  #goal = 0;
  #last = 0;
  #gap = 0.6;
  #yaw = STACK_VIEW.yaw;
  #pitch = STACK_VIEW.pitch;
  #bearingSeed = -STACK_VIEW.yaw;
  #pitchSeed = STACK_VIEW.pitch;
  #view: { yaw: number; pitch: number } | null = null;
  #hovered: Plane | null = null;
  /** Names the current forward-pass step reads, or null for no focus. */
  #focus: ReadonlySet<string> | null = null;

  constructor(
    device: GPUDevice,
    canvas: HTMLCanvasElement,
    tip: HTMLElement,
    stages: readonly StackStage[],
    onSelect: (name: string) => void = () => {},
  ) {
    this.canvas = canvas;
    this.#tip = tip;
    this.#onSelect = onSelect;
    this.#layout(stages);
    this.#bindEvents();
    canvas.dataset.planes = String(this.#planes.length);
    this.#fiber = render(
      provide(
        DeviceContext,
        device,
        wrap(
          Queue,
          use(AutoCanvas, {
            canvas,
            samples: 1,
            backgroundColor: [0.005, 0.008, 0.016, 1],
            children: use(this.#scene),
          }),
        ),
      ),
    );
  }

  /** "stacked" or "unstacked", the state the view is heading to. */
  get mode(): "stacked" | "unstacked" {
    return this.#goal ? "unstacked" : "stacked";
  }

  /** Animate to the other arrangement and its default camera angle. */
  toggle(): "stacked" | "unstacked" {
    this.#goal = 1 - this.#goal;
    this.#view = this.#goal ? FLAT_VIEW : STACK_VIEW;
    this.#last = performance.now();
    this.draw();
    return this.mode;
  }

  /**
   * Light the named matrices and dim the rest; in the stack they also rise
   * out of it. An empty list dims every matrix; null clears the focus.
   */
  focus(names: readonly string[] | null): void {
    this.#focus = names && new Set(names);
    this.canvas.dataset.focus = names?.join(" ") ?? "";
    this.draw();
  }

  /** Spacing between stacked planes, in units of 1/16 of the largest matrix side. */
  setGap(gap: number): void {
    this.#gap = gap;
    this.draw();
  }

  #layout(stages: readonly StackStage[]): void {
    this.#stages = stages.length;
    const largest = Math.max(
      1,
      ...stages.flatMap((s) => s.matrices.flatMap((m) => m.shape)),
    );
    // Small models keep 32 cells per world unit; large ones shrink so the
    // largest side spans SPAN units. Every slab keeps its true proportions.
    this.#cell = Math.min(1 / 32, SPAN / largest);
    this.#largest = largest * this.#cell;
    const unit = this.#largest / 16;
    const columns = stages.map(({ matrices }) => {
      const sizes = matrices.map(({ shape }) =>
        [shape[1] * this.#cell, shape[0] * this.#cell] as [number, number]
      );
      return {
        sizes,
        width: Math.max(...sizes.map((s) => s[0])),
        height: sizes.reduce((h, s) => h + s[1], 0) +
          unit * (sizes.length - 1),
      };
    });
    const gap = 3 * unit;
    // Wrap stages into rows, reading order, so the grid is about as wide as
    // it is tall times ASPECT instead of one long strip for deep models.
    const total = columns.reduce((w, c) => w + c.width + gap, -gap);
    const tallest = Math.max(...columns.map((c) => c.height)) + 2 * gap;
    const rowCount = Math.max(
      1,
      Math.min(
        columns.length,
        Math.round(Math.sqrt(total / (ASPECT * tallest))),
      ),
    );
    const rowWidth = total / rowCount;
    const rows: number[][] = [[]];
    let filled = 0;
    columns.forEach((column, s) => {
      if (filled > 0 && filled + column.width / 2 > rowWidth * rows.length) {
        rows.push([]);
      }
      rows.at(-1)!.push(s);
      filled += column.width + gap;
    });
    const rowSize = rows.map((row) => ({
      width: row.reduce((w, s) => w + columns[s].width + gap, -gap),
      height: Math.max(...row.map((s) => columns[s].height)) + 2 * gap,
    }));
    const height = rowSize.reduce((h, r) => h + r.height, 0);
    const origin = new Map<number, [number, number]>();
    let top = height / 2;
    rows.forEach((row, r) => {
      let x = -rowSize[r].width / 2;
      for (const s of row) {
        origin.set(s, [x, top - 2 * gap]);
        x += columns[s].width + gap;
      }
      top -= rowSize[r].height;
    });
    const overlay = this.#tip.parentElement!;
    let order = 0;
    stages.forEach((stage, s) => {
      const column = columns[s];
      const [x] = origin.get(s)!;
      let y = origin.get(s)![1];
      const first = this.#planes.length;
      stage.matrices.forEach((matrix, i) => {
        const size = column.sizes[i];
        this.#planes.push({
          matrix,
          stage: s,
          order: order++,
          size,
          flat: [x + column.width / 2, y - size[1] / 2, 0],
          center: [0, 0, 0],
          thickness: 0,
        });
        y -= size[1] + unit;
      });
      if (!stage.matrices.length) return;
      const element = document.createElement("div");
      element.className = "weights-stage";
      element.textContent = stage.label;
      overlay.append(element);
      this.#labels.push({ element, plane: this.#planes[first] });
    });
  }

  /** Per-plane transition progress: earlier planes move first. */
  #progress(plane: Plane): number {
    const f = plane.order / Math.max(1, this.#planes.length - 1);
    return smooth(this.#t * (1 + STAGGER) - STAGGER * f);
  }

  #scene = () => {
    const [, update] = useState(0);
    useResource((dispose) => {
      this.#invalidate = () => update((version) => version + 1);
      dispose(() => this.#invalidate = null);
    }, []);
    const { width, height, pixelRatio } = useRenderContext();
    if (this.#t !== this.#goal || this.#view) {
      const now = performance.now();
      const dt = now - this.#last;
      this.#last = now;
      const dir = Math.sign(this.#goal - this.#t);
      this.#t = Math.min(1, Math.max(0, this.#t + (dir * dt) / DURATION));
      if (this.#view) {
        const k = 1 - Math.exp(-dt / 220);
        this.#yaw += (this.#view.yaw - this.#yaw) * k;
        this.#pitch += (this.#view.pitch - this.#pitch) * k;
        if (
          Math.abs(this.#view.yaw - this.#yaw) +
              Math.abs(this.#view.pitch - this.#pitch) < 1e-3
        ) this.#view = null;
        this.#bearingSeed = -this.#yaw;
        this.#pitchSeed = this.#pitch;
      }
    }
    if (this.#t !== this.#goal || this.#view) useAnimationFrame();
    else {
      useNoAnimationFrame();
      this.canvas.dataset.arrangement = this.mode;
    }
    this.#positionPlanes();
    return use(OrbitControls, {
      radius: 1,
      bearing: this.#bearingSeed,
      pitch: this.#pitchSeed,
      minRadius: 0.05,
      maxRadius: 4,
      minPitch: -1.45,
      maxPitch: 1.45,
      bearingSpeed: Math.min(width, height) / pixelRatio * 0.006,
      pitchSpeed: Math.min(width, height) / pixelRatio * 0.006,
      actionBindings: ORBIT_BINDINGS,
      children: (zoom: number, bearing: number, pitch: number) => {
        this.#yaw = -bearing;
        this.#pitch = pitch;
        const { target, radius, far } = this.#frame(
          width / height,
          zoom,
          bearing,
          pitch,
        );
        return use(OrbitCamera, {
          bearing,
          pitch,
          target,
          radius,
          fov: FOV,
          near: radius * 0.01,
          far,
          children: [
            use(this.#projection),
            use(Pass, {
              children: this.#planes.map((plane) => {
                const focused = this.#focus?.has(plane.matrix.name) ?? false;
                const alpha = 0.4 + 0.6 * this.#progress(plane);
                return use(Slab, {
                  plane,
                  alpha: !this.#focus ? alpha : focused ? 1 : alpha * 0.18,
                  highlight: plane === this.#hovered || focused ? 1 : 0,
                  hue: plane.matrix.buffer
                    ? -1
                    : plane.stage / Math.max(1, this.#stages) * 0.8,
                });
              }),
            }),
          ],
        });
      },
    });
  };

  #projection = () => {
    usePerFrame();
    const { uniforms, pick } = useViewContext();
    this.#viewProj = uniforms.projectionViewMatrix.current;
    this.#pickRay = pick;
    this.#placeLabels();
    return null;
  };

  draw(): void {
    this.#invalidate?.();
  }

  #positionPlanes(): void {
    const n = this.#planes.length;
    const unit = this.#largest / 16;
    const step = this.#gap * Math.min(unit, (2 * this.#largest) / n);
    for (const plane of this.#planes) {
      const p = this.#progress(plane);
      const stackZ = (plane.order - (n - 1) / 2) * step;
      const focused = this.#focus?.has(plane.matrix.name) ?? false;
      const pop = focused ? (plane.size[1] * 0.5 + 3 * unit) * (1 - p) : 0;
      plane.center = [
        plane.flat[0] * p,
        plane.flat[1] * p + pop,
        stackZ * (1 - p) + Math.sin(Math.PI * p) * 10 * unit,
      ];
      plane.thickness = Math.min(0.35 * unit, step * 0.6) *
        (1 + Math.log2(plane.matrix.count ?? 1));
    }
  }

  #frame(aspect: number, zoom: number, bearing: number, pitch: number) {
    // Bound the actual slabs, including focus lifts and the staggered transition.
    const min: Vec3 = [Infinity, Infinity, Infinity];
    const max: Vec3 = [-Infinity, -Infinity, -Infinity];
    for (const plane of this.#planes) {
      const size = [...plane.size, plane.thickness];
      for (let i = 0; i < 3; i++) {
        min[i] = Math.min(min[i], plane.center[i] - size[i] / 2);
        max[i] = Math.max(max[i], plane.center[i] + size[i] / 2);
      }
    }
    const target = min.map((v, i) => (v + max[i]) / 2);
    const half = min.map((v, i) => (max[i] - v) / 2);
    const orientation = makeOrbitMatrix(1, bearing, pitch, 0);
    const axes = [0, 1, 2].map((
      r,
    ) => [orientation[r], orientation[4 + r], orientation[8 + r]]);
    // Project the bounds onto the camera axes. Reserve depth before fitting
    // width and height to the perspective frustum, then retain the user's zoom.
    const extent = (axis: number[]) =>
      half.reduce((sum, h, i) => sum + h * Math.abs(axis[i]), 0);
    const tan = Math.tan(FOV / 2);
    const radius = (extent(axes[2]) + Math.max(
      extent(axes[0]) / (tan * aspect),
      extent(axes[1]) / tan,
    )) * 1.12 * zoom;
    return { target, radius, far: radius + 2 * Math.hypot(...half) };
  }

  /** Pin each stage label above its first plane; skip labels that would collide. */
  #placeLabels(): void {
    const m = this.#viewProj;
    const box = this.canvas.getBoundingClientRect();
    const placed: [number, number, number][] = [];
    for (const { element, plane } of this.#labels) {
      const p = [
        plane.center[0],
        plane.center[1] + plane.size[1] / 2 + this.#largest / 80,
        plane.center[2],
        1,
      ];
      const clip = [0, 1, 2, 3].map((r) =>
        m[r] * p[0] + m[4 + r] * p[1] + m[8 + r] * p[2] + m[12 + r] * p[3]
      );
      const left = (clip[0] / clip[3] * 0.5 + 0.5) * box.width;
      const top = (0.5 - clip[1] / clip[3] * 0.5) * box.height;
      // Approximate label width from its text: 0.72rem bold is about 7 px a character.
      const half = (element.textContent!.length * 7 + 14) / 2;
      const visible = clip[3] > 0 &&
        placed.every(([l, t, w]) =>
          Math.abs(l - left) > w + half || Math.abs(t - top) > 18
        );
      element.hidden = !visible;
      if (!visible) continue;
      placed.push([left, top, half]);
      element.style.left = `${left}px`;
      element.style.top = `${top}px`;
    }
  }

  /** Nearest plane under a pointer event, with the cell it hits. */
  #pick(event: PointerEvent) {
    if (!this.#pickRay) return null;
    const box = this.canvas.getBoundingClientRect();
    // The native frustum picker needs only normalized canvas coordinates.
    const [eye, dir] = this.#pickRay({
      u: (event.clientX - box.left) / box.width,
      v: (event.clientY - box.top) / box.height,
    } as CanvasPointerEvent);
    let best: { plane: Plane; row: number; col: number; t: number } | null =
      null;
    for (const plane of this.#planes) {
      if (Math.abs(dir[2]) < 1e-9) continue;
      const t = (plane.center[2] - eye[2]) / dir[2];
      if (t <= 0 || (best && t >= best.t)) continue;
      const u = (eye[0] + t * dir[0] - plane.center[0]) / plane.size[0] + 0.5;
      const v = 0.5 - (eye[1] + t * dir[1] - plane.center[1]) / plane.size[1];
      if (u < 0 || u >= 1 || v < 0 || v >= 1) continue;
      const [rows, cols] = plane.matrix.shape;
      best = {
        plane,
        row: Math.floor(v * rows),
        col: Math.floor(u * cols),
        t,
      };
    }
    return best;
  }

  #bindEvents(): void {
    const canvas = this.canvas;
    let drag: { x: number; y: number; moved: number } | null = null;
    const on = <K extends keyof HTMLElementEventMap>(
      type: K,
      handler: (event: HTMLElementEventMap[K]) => void,
      options?: AddEventListenerOptions,
    ) => {
      canvas.addEventListener(type, handler, options);
      this.#cleanup.push(() => canvas.removeEventListener(type, handler));
    };
    on("pointerdown", (event) => {
      drag = { x: event.clientX, y: event.clientY, moved: 0 };
    });
    on("pointermove", (event) => {
      if (drag) {
        const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
        drag.x = event.clientX;
        drag.y = event.clientY;
        drag.moved += Math.abs(dx) + Math.abs(dy);
        this.#view = null;
        return;
      }
      const hit = this.#pick(event);
      const changed = (hit?.plane ?? null) !== this.#hovered;
      this.#hovered = hit?.plane ?? null;
      if (hit) {
        const { matrix } = hit.plane;
        const tile = matrix.tileSize ?? 1;
        const row = Math.floor(hit.row / tile),
          col = Math.floor(hit.col / tile);
        const value = matrix.values
          ?.[row * Math.ceil(matrix.shape[1] / tile) + col];
        const cell = matrix.tileSize
          ? `mean |w| · rows ${row * tile}–${
            Math.min((row + 1) * tile, matrix.shape[0]) - 1
          }, cols ${col * tile}–${
            Math.min((col + 1) * tile, matrix.shape[1]) - 1
          }`
          : `row ${hit.row}, col ${hit.col}`;
        this.#tip.hidden = false;
        this.#tip.textContent = `${matrix.name} [${matrix.shape.join(" × ")}]${
          (matrix.count ?? 1) > 1 ? ` × ${matrix.count} copies` : ""
        }${matrix.dtype ? ` · ${matrix.dtype}` : ""} · ${cell}${
          value === undefined ? "" : ` = ${value.toFixed(4)}`
        }`;
        const box = canvas.getBoundingClientRect();
        this.#tip.style.left = `${
          Math.max(
            8,
            Math.min(
              event.clientX - box.left + 12,
              box.width - this.#tip.offsetWidth - 8,
            ),
          )
        }px`;
        this.#tip.style.top = `${
          Math.max(
            8,
            Math.min(
              event.clientY - box.top + 12,
              box.height - this.#tip.offsetHeight - 8,
            ),
          )
        }px`;
        canvas.dataset.hoveredWeight = matrix.name;
      } else {
        this.#tip.hidden = true;
        delete canvas.dataset.hoveredWeight;
      }
      if (changed) this.draw();
    });
    on("pointerup", (event) => {
      const click = drag && drag.moved < 4;
      drag = null;
      if (!click) return;
      const hit = this.#pick(event);
      if (hit) this.#onSelect(hit.plane.matrix.name);
    });
    on("pointerleave", () => {
      this.#tip.hidden = true;
      if (this.#hovered) {
        this.#hovered = null;
        this.draw();
      }
    });
  }

  destroy(): void {
    if (this.#fiber) unmount(this.#fiber);
    this.#fiber = null;
    this.#pickRay = null;
    for (const remove of this.#cleanup) remove();
    for (const { element } of this.#labels) element.remove();
  }
}
