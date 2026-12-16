// A sequence logo for a residue profile: per-position letter stacks whose total
// height is the column's information content (log2(alphabet) - Shannon entropy,
// in bits) and whose letters are stacked tallest (most conserved) first. A
// 2D-canvas view with the same canvas / rowAt / highlight / draw / destroy
// surface as the probability-strip heatmaps, so the explorer wires it the same.

/** One logo column: its information content and its drawn letters, tallest first. */
export interface LogoColumn {
  /** Information content, log2(alphabet size) - entropy, in bits (>= 0). */
  readonly bits: number;
  /** Letters with a visible height, tallest (most probable) first. */
  readonly stack: readonly {
    readonly letter: string;
    readonly height: number;
  }[];
}

/**
 * Information content (bits) and per-letter heights of each column of an
 * `[L, A]` row-major probability matrix over `alphabet`. A letter's height is
 * its probability times the column's information content, so each column's
 * stack is as tall as its information content and letters keep their relative
 * frequencies.
 */
export function logoColumns(
  alphabet: string,
  probabilities: Float32Array,
): LogoColumn[] {
  const letters = [...alphabet];
  const a = letters.length;
  const maxBits = Math.log2(a);
  const n = probabilities.length / a;
  const columns: LogoColumn[] = [];
  for (let i = 0; i < n; i++) {
    let entropy = 0;
    for (let j = 0; j < a; j++) {
      const p = probabilities[i * a + j];
      if (p > 0) entropy -= p * Math.log2(p);
    }
    const bits = Math.max(0, maxBits - entropy);
    const stack = letters
      .map((letter, j) => ({ letter, height: probabilities[i * a + j] * bits }))
      .filter((entry) => entry.height > 1e-4)
      .sort((x, y) => y.height - x.height);
    columns.push({ bits, stack });
  }
  return columns;
}

// Amino acids coloured by a simple chemistry grouping, legible on the dark page.
const LETTER_COLOR: Readonly<Record<string, string>> = (() => {
  const map: Record<string, string> = {};
  for (
    const [group, color] of [
      ["DE", "#f08a4b"], // acidic
      ["KRH", "#6aa0f0"], // basic
      ["STNQCY", "#4cc3b5"], // polar
      ["AVLIMFWPG", "#c9b98a"], // hydrophobic / glycine / proline
    ] as const
  ) {
    for (const letter of group) map[letter] = color;
  }
  return map;
})();

/** A sequence logo of a residue profile drawn on a 2D canvas. */
export class SequenceLogo {
  readonly canvas: HTMLCanvasElement;
  readonly #columns: LogoColumn[];
  readonly #maxBits: number;
  readonly #observer: ResizeObserver;
  #highlight = -1;

  constructor(
    canvas: HTMLCanvasElement,
    alphabet: string,
    probabilities: Float32Array,
  ) {
    this.canvas = canvas;
    this.#columns = logoColumns(alphabet, probabilities);
    this.#maxBits = Math.log2([...alphabet].length);
    // Expose each column's information content so tests can check the heights.
    canvas.dataset.bits = JSON.stringify(this.#columns.map((c) => c.bits));
    this.#observer = new ResizeObserver(() => this.draw());
    this.#observer.observe(canvas);
  }

  /** Column (model position) under a client-space point, or -1. */
  rowAt(event: MouseEvent): number {
    const box = this.canvas.getBoundingClientRect();
    const t = (event.clientX - box.left) / box.width;
    return t >= 0 && t < 1 ? Math.floor(t * this.#columns.length) : -1;
  }

  /** Outline one column (a model position); -1 for none. */
  highlight(row: number): void {
    if (row === this.#highlight) return;
    this.#highlight = row;
    this.draw();
  }

  draw(): void {
    const canvas = this.canvas;
    const width = canvas.clientWidth, height = canvas.clientHeight;
    if (!width || !height) return;
    const dpr = globalThis.devicePixelRatio || 1;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    const ctx = canvas.getContext("2d")!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    const n = this.#columns.length;
    const columnWidth = width / n;
    const yScale = height / this.#maxBits; // bits -> pixels
    this.#columns.forEach((column, i) => {
      const x = i * columnWidth;
      const total = column.stack.reduce((sum, e) => sum + e.height, 0);
      let y = height - total * yScale; // top of this column's stack
      for (const { letter, height: bits } of column.stack) {
        const letterHeight = bits * yScale;
        this.#glyph(ctx, letter, x, y, columnWidth, letterHeight);
        y += letterHeight;
      }
    });
    if (this.#highlight >= 0 && this.#highlight < n) {
      const x = this.#highlight * columnWidth;
      ctx.fillStyle = "rgba(245, 215, 76, 0.18)";
      ctx.fillRect(x, 0, columnWidth, height);
      ctx.strokeStyle = "rgba(245, 215, 76, 0.8)";
      ctx.lineWidth = 1;
      ctx.strokeRect(x + 0.5, 0.5, columnWidth - 1, height - 1);
    }
  }

  /** Draw one letter scaled to fill the box [x, y, boxWidth, boxHeight]. */
  #glyph(
    ctx: CanvasRenderingContext2D,
    letter: string,
    x: number,
    y: number,
    boxWidth: number,
    boxHeight: number,
  ): void {
    if (boxHeight < 0.5) return;
    ctx.save();
    ctx.font = "700 100px ui-sans-serif, system-ui, sans-serif";
    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";
    const m = ctx.measureText(letter);
    const tightWidth = (m.actualBoundingBoxLeft + m.actualBoundingBoxRight) ||
      m.width;
    const tightHeight =
      (m.actualBoundingBoxAscent + m.actualBoundingBoxDescent) || 100;
    ctx.translate(x, y);
    ctx.scale(boxWidth / tightWidth, boxHeight / tightHeight);
    ctx.fillStyle = LETTER_COLOR[letter] ?? "#c9b98a";
    // Place the glyph's tight bounding box at the box's top-left origin.
    ctx.fillText(letter, m.actualBoundingBoxLeft, m.actualBoundingBoxAscent);
    ctx.restore();
  }

  destroy(): void {
    this.#observer.disconnect();
  }
}
