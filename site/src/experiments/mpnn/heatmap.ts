// A native use.gpu fullscreen heatmap over a borrowed model storage buffer.
// Only the palette and matrix indexing live here; use.gpu owns canvas sizing,
// bindings, drawing and scheduling. No CPU copy or buffer ownership transfer.
import {
  provide,
  render,
  unmount,
  use,
  useResource,
  useState,
  wrap,
} from "@use-gpu/live";
import { AutoCanvas } from "@use-gpu/webgpu";
import { DeviceContext, FullScreen, Pass } from "@use-gpu/workbench";
import { Queue } from "@use-gpu/frame";
import type { StorageSource } from "@use-gpu/core";
import { wgsl } from "@use-gpu/shader/wgsl";

/** How cell values map to colour. */
export type HeatmapPalette =
  /** Signed values over [-scale, scale]: blue, black, orange. */
  | "diverging"
  /** Log-probabilities, shown as probability exp(v)^(1/scale). */
  | "probability"
  /** Non-negative values over [0, scale], dark to bright. */
  | "magnitude";

export interface HeatmapOptions {
  /** Row-major [rows, cols] f32 matrix at the start of `buffer`. */
  readonly rows: number;
  readonly cols: number;
  readonly palette: HeatmapPalette;
  readonly scale: number;
  /** Draw rows along x (one column of pixels per row), e.g. residues across. */
  readonly transpose?: boolean;
}

const SHADER = wgsl`
@link fn getShape() -> vec4<u32>;
@link fn getScale() -> f32;
@link fn getHighlight() -> i32;
@link fn getValue(i: u32) -> f32;

fn diverging(t: f32) -> vec3<f32> {
  let a = clamp(abs(t), 0.0, 1.0);
  let hue = select(vec3<f32>(0.25, 0.62, 1.0), vec3<f32>(1.0, 0.55, 0.15), t > 0.0);
  return hue * pow(a, 0.7);
}

fn magma(t: f32) -> vec3<f32> {
  let x = clamp(t, 0.0, 1.0);
  let c0 = vec3<f32>(0.02, 0.02, 0.08);
  let c1 = vec3<f32>(0.55, 0.12, 0.5);
  let c2 = vec3<f32>(0.98, 0.5, 0.25);
  let c3 = vec3<f32>(0.99, 0.98, 0.75);
  if (x < 0.33) { return mix(c0, c1, x / 0.33); }
  if (x < 0.66) { return mix(c1, c2, (x - 0.33) / 0.33); }
  return mix(c2, c3, (x - 0.66) / 0.34);
}

@export fn color(uv: vec2<f32>) -> vec4<f32> {
  let shape = getShape();
  let rows = shape.x;
  let cols = shape.y;
  var row: u32;
  var col: u32;
  if (shape.w == 1u) {
    row = min(u32(uv.x * f32(rows)), rows - 1u);
    col = min(u32(uv.y * f32(cols)), cols - 1u);
  } else {
    row = min(u32(uv.y * f32(rows)), rows - 1u);
    col = min(u32(uv.x * f32(cols)), cols - 1u);
  }
  let value = getValue(row * cols + col);
  var color: vec3<f32>;
  if (shape.z == 1u) {
    color = magma(pow(exp(value), 1.0 / getScale()));
  } else if (shape.z == 2u) {
    color = magma(value / getScale());
  } else {
    color = diverging(value / getScale());
  }
  if (i32(row) == getHighlight()) {
    color = mix(color, vec3<f32>(1.0, 0.92, 0.3), 0.35);
  }
  return vec4<f32>(color, 1.0);
}
`;

/** One matrix in a positioned, sized parent; draw() refreshes live GPU values. */
export class Heatmap {
  readonly canvas: HTMLCanvasElement;
  #fiber: ReturnType<typeof render> | null = null;
  #invalidate: (() => void) | null = null;
  #source: StorageSource;
  #options: HeatmapOptions;
  #highlight = -1;

  constructor(
    device: GPUDevice,
    canvas: HTMLCanvasElement,
    buffer: GPUBuffer,
    options: HeatmapOptions,
  ) {
    this.canvas = canvas;
    this.#options = options;
    const length = options.rows * options.cols;
    this.#source = {
      buffer,
      format: "f32",
      length,
      size: [length],
      version: 0,
    };
    this.#fiber = render(
      provide(
        DeviceContext,
        device,
        wrap(
          Queue,
          use(AutoCanvas, {
            canvas,
            samples: 1,
            events: false,
            picking: false,
            backgroundColor: [0, 0, 0, 1],
            children: use(this.#scene),
          }),
        ),
      ),
    );
  }

  #scene = () => {
    const [, update] = useState(0);
    useResource((dispose) => {
      this.#invalidate = () => update((version) => version + 1);
      dispose(() => this.#invalidate = null);
    }, []);
    const { rows, cols, palette, scale, transpose } = this.#options;
    return use(Pass, {
      mode: "fullscreen",
      children: use(FullScreen, {
        shader: SHADER,
        args: [
          [
            rows,
            cols,
            palette === "probability" ? 1 : palette === "magnitude" ? 2 : 0,
            transpose ? 1 : 0,
          ],
          scale,
          this.#highlight,
        ],
        source: this.#source,
      }),
    });
  };

  /** Row under a client-space point, or -1. */
  rowAt(event: MouseEvent): number {
    const box = this.canvas.getBoundingClientRect();
    const { rows, transpose } = this.#options;
    const t = transpose
      ? (event.clientX - box.left) / box.width
      : (event.clientY - box.top) / box.height;
    return t >= 0 && t < 1 ? Math.floor(t * rows) : -1;
  }

  /** Tint one row (a residue on residue-indexed maps); -1 for none. */
  highlight(row: number): void {
    if (row === this.#highlight) return;
    this.#highlight = row;
    this.draw();
  }

  draw(): void {
    this.#invalidate?.();
  }

  destroy(): void {
    if (this.#fiber) unmount(this.#fiber);
    this.#fiber = null;
    const context = this.canvas.getContext(
      "webgpu",
    ) as unknown as GPUCanvasContext;
    context.unconfigure();
  }
}
