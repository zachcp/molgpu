/**
 * Where the diagram is seen from, and where its residues go.
 *
 * `fitPose` ports BindView's `openbook.view3d.pose_of` (MIT, Jakob Steuer):
 * the ligand's own plane faces the reader, turned in that plane and seen from
 * the face whose projected atoms lie nearest the 2D depiction. `placeResidues`
 * seats one labelled disc per residue around the 2D ligand (see below).
 */
import type { Contact } from "./contacts.ts";

type V3 = [number, number, number];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];

/** Eigenvectors of a symmetric 3×3 matrix (Jacobi), sorted by eigenvalue. */
function eigen(m: number[][]): V3[] {
  const a = m.map((r) => [...r]);
  const v = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  for (let sweep = 0; sweep < 50; sweep++) {
    let off = 0;
    for (let p = 0; p < 3; p++) {
      for (let q = p + 1; q < 3; q++) off += a[p][q] ** 2;
    }
    if (off < 1e-20) break;
    for (let p = 0; p < 3; p++) {
      for (let q = p + 1; q < 3; q++) {
        if (Math.abs(a[p][q]) < 1e-30) continue;
        const theta = (a[q][q] - a[p][p]) / (2 * a[p][q]);
        const t = Math.sign(theta || 1) /
          (Math.abs(theta) + Math.sqrt(theta * theta + 1));
        const c = 1 / Math.sqrt(t * t + 1), s = t * c;
        for (let k = 0; k < 3; k++) {
          const akp = a[k][p], akq = a[k][q];
          a[k][p] = c * akp - s * akq;
          a[k][q] = s * akp + c * akq;
        }
        for (let k = 0; k < 3; k++) {
          const apk = a[p][k], aqk = a[q][k];
          a[p][k] = c * apk - s * aqk;
          a[q][k] = s * apk + c * aqk;
        }
        for (let k = 0; k < 3; k++) {
          const vkp = v[k][p], vkq = v[k][q];
          v[k][p] = c * vkp - s * vkq;
          v[k][q] = s * vkp + c * vkq;
        }
      }
    }
  }
  return [0, 1, 2].sort((i, j) => a[i][i] - a[j][j])
    .map((i) => [v[0][i], v[1][i], v[2][i]] as V3);
}

export interface Pose {
  /** Rows: across, up, towards the reader (world unit vectors). */
  readonly axes: [V3, V3, V3];
  /** Ligand centroid, Å. */
  readonly centre: V3;
  /** Depiction units per Å. */
  readonly scale: number;
  /** RMS distance (Å) of the projected atoms from the depiction. */
  readonly fit: number;
  /** Depiction centroid. */
  readonly middle: [number, number];
}

/** BindView's `pose_of`, against a 2D depiction in ligand atom order (y up). */
export function fitPose(xyz: ArrayLike<number>, flat: ArrayLike<number>): Pose {
  const n = xyz.length / 3;
  const centre: V3 = [0, 0, 0];
  for (let i = 0; i < n; i++) {
    for (let k = 0; k < 3; k++) centre[k] += xyz[3 * i + k] / n;
  }
  const p = Array.from(
    { length: n },
    (_, i) => [0, 1, 2].map((k) => xyz[3 * i + k] - centre[k]) as V3,
  );
  const cov = [0, 1, 2].map((r) =>
    [0, 1, 2].map((c) => p.reduce((s, x) => s + x[r] * x[c], 0) / (n - 1))
  );
  const [normal, , long] = eigen(cov);
  const middle: [number, number] = [0, 0];
  for (let i = 0; i < n; i++) {
    middle[0] += flat[2 * i] / n;
    middle[1] += flat[2 * i + 1] / n;
  }
  const q = Array.from(
    { length: n },
    (_, i) => [flat[2 * i] - middle[0], flat[2 * i + 1] - middle[1]],
  );
  let best: Pose | null = null;
  for (const face of [1, -1]) {
    const z: V3 = [face * normal[0], face * normal[1], face * normal[2]];
    const u = long, v = cross(z, u);
    const pr = p.map((x) => [dot(x, u), dot(x, v)]);
    let a = 0, b = 0, aa = 0;
    pr.forEach(([x, y], i) => {
      a += x * q[i][0] + y * q[i][1];
      b += x * q[i][1] - y * q[i][0];
    });
    const angle = Math.atan2(b, a), c = Math.cos(angle), s = Math.sin(angle);
    const turned = pr.map(([x, y]) => [c * x - s * y, s * x + c * y]);
    let tq = 0;
    turned.forEach(([x, y], i) => {
      tq += x * q[i][0] + y * q[i][1];
      aa += x * x + y * y;
    });
    const k = tq / Math.max(1e-9, aa);
    const fit = Math.sqrt(
      turned.reduce(
        (sum, [x, y], i) =>
          sum + (x - q[i][0] / k) ** 2 + (y - q[i][1] / k) ** 2,
        0,
      ) / n,
    );
    const across: V3 = [0, 1, 2].map((m) => c * u[m] - s * v[m]) as V3;
    const up: V3 = [0, 1, 2].map((m) => s * u[m] + c * v[m]) as V3;
    if (k > 0 && (!best || fit < best.fit)) {
      best = { axes: [across, up, z], centre, scale: k, fit, middle };
    }
  }
  return best!;
}

/** A world point in the pose frame (Å): across, up, towards the reader. */
export const toPose = (pose: Pose, x: number, y: number, z: number): V3 => {
  const d: V3 = [x - pose.centre[0], y - pose.centre[1], z - pose.centre[2]];
  return [dot(d, pose.axes[0]), dot(d, pose.axes[1]), dot(d, pose.axes[2])];
};

/** Depiction atom `i` in the pose frame's plane, Å. */
export const diagramPoint = (pose: Pose, flat: ArrayLike<number>, i: number) =>
  [
    (flat[2 * i] - pose.middle[0]) / pose.scale,
    (flat[2 * i + 1] - pose.middle[1]) / pose.scale,
  ] as [number, number];

export interface Placed {
  readonly key: string;
  readonly x: number;
  readonly y: number;
  readonly radius: number;
  /** Drawn smaller: the residue makes only hydrophobic contacts. */
  readonly minor?: boolean;
  /** The disc could not be seated clear of the ligand and other discs. */
  readonly unplaced: boolean;
}

/** How much smaller a residue with only hydrophobic contacts is drawn. */
export const MINOR = 0.7;
/** Disc radius (Å) for a label of `text` letters; `minor` for a smaller one. */
export const discRadius = (text: string, minor = false) =>
  (0.55 + 0.19 * text.length) * (minor ? MINOR : 1);
const REST = 2.4; // Å from a ligand site to the disc edge
const INK = 0.75; // Å kept clear around ligand atoms and bonds
const GAP = 0.25;

const segmentDistance = (
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
) => {
  const dx = bx - ax, dy = by - ay;
  const t = Math.max(
    0,
    Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy || 1)),
  );
  const cx = ax + t * dx, cy = ay + t * dy;
  return [Math.hypot(px - cx, py - cy), cx, cy] as const;
};

export interface ResidueInput {
  readonly key: string;
  readonly label: string;
  /** Only hydrophobic contacts: drawn smaller, so polar partners stand out. */
  readonly minor?: boolean;
  /** Where the residue's contacting atoms lie once the pocket is flattened. */
  readonly seed: [number, number];
  /** 2D ligand points its contacts attach to, the ligand atoms of each, and weights. */
  readonly sites: [number, number][];
  readonly siteAtoms: number[][];
  readonly weight: number[];
}

const crosses = (
  a: readonly [number, number],
  b: readonly [number, number],
  c: readonly [number, number],
  d: readonly [number, number],
) => {
  const o = (
    p: readonly number[],
    q: readonly number[],
    r: readonly number[],
  ) => Math.sign((q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]));
  return o(a, b, c) * o(a, b, d) < 0 && o(c, d, a) * o(c, d, b) < 0;
};

/**
 * Seat one disc per residue in the diagram plane, in the manner of BindView's
 * engine but much smaller: most-constrained residues first, each at the
 * cheapest candidate pose around its sites that collides with nothing (a hard
 * constraint), then re-seated against all others until a pass changes
 * nothing. Cost: tether stretch, contact lines crossing ligand bonds, and
 * leaving the side of the ligand the residue lies on in 3D. Deterministic.
 */
export function placeResidues(
  residues: readonly ResidueInput[],
  atoms: readonly [number, number][],
  bonds: readonly [number, number][],
): Placed[] {
  const cx = atoms.reduce((s, p) => s + p[0], 0) / atoms.length;
  const cy = atoms.reduce((s, p) => s + p[1], 0) / atoms.length;
  const neighbors = atoms.map(() => [] as number[]);
  for (const [a, b] of bonds) {
    neighbors[a].push(b);
    neighbors[b].push(a);
  }
  const order = residues.map((_, i) => i).sort((i, j) =>
    residues[j].weight.reduce((s, w) => s + w, 0) -
      residues[i].weight.reduce((s, w) => s + w, 0) || i - j
  );
  const pos = residues.map(() => null as [number, number] | null);
  const radius = residues.map((r) => discRadius(r.label, r.minor));
  const free = (i: number, x: number, y: number) => {
    const r = radius[i];
    for (const [ax, ay] of atoms) {
      if (Math.hypot(x - ax, y - ay) < r + INK) return false;
    }
    for (const [a, b] of bonds) {
      if (segmentDistance(x, y, ...atoms[a], ...atoms[b])[0] < r + INK) {
        return false;
      }
    }
    for (let j = 0; j < residues.length; j++) {
      const p = pos[j];
      if (
        j !== i && p && Math.hypot(x - p[0], y - p[1]) < r + radius[j] + GAP
      ) return false;
    }
    return true;
  };
  const cost = (i: number, x: number, y: number) => {
    const r = residues[i];
    let c = 0;
    r.sites.forEach(([sx, sy], k) => {
      const l = Math.hypot(x - sx, y - sy) - radius[i];
      c += r.weight[k] * ((l - REST) / 1.5) ** 2;
      const own = new Set(r.siteAtoms[k].flatMap((a) => [a, ...neighbors[a]]));
      for (const [a, b] of bonds) {
        if (own.has(a) || own.has(b)) continue;
        if (crosses([x, y], [sx, sy], atoms[a], atoms[b])) c += 4 * r.weight[k];
      }
    });
    // Stay on the side of the ligand where the residue lies in 3D.
    const sd = Math.atan2(r.seed[1] - cy, r.seed[0] - cx);
    const pd = Math.atan2(y - cy, x - cx);
    let turn = Math.abs(sd - pd);
    if (turn > Math.PI) turn = 2 * Math.PI - turn;
    c += 0.8 * turn;
    return c;
  };
  const seat = (i: number) => {
    const r = residues[i];
    let best: [number, number, number] | null = null;
    for (const [sx, sy] of r.sites) {
      for (const extra of [0, 0.5, 1, 1.6, 2.4, 3.5, 5, 7]) {
        const d = REST + radius[i] + extra;
        for (let k = 0; k < 96; k++) {
          const a = (k / 96) * 2 * Math.PI;
          const x = sx + d * Math.cos(a), y = sy + d * Math.sin(a);
          if (!free(i, x, y)) continue;
          const c = cost(i, x, y);
          if (!best || c < best[0] - 1e-9) best = [c, x, y];
        }
      }
    }
    pos[i] = best ? [best[1], best[2]] : null;
  };
  for (const i of order) seat(i);
  for (let pass = 0; pass < 6; pass++) {
    let changed = false;
    for (const i of order) {
      const before = pos[i];
      pos[i] = null;
      seat(i);
      if (
        !before || !pos[i] ||
        Math.hypot(before[0] - pos[i]![0], before[1] - pos[i]![1]) > 1e-6
      ) {
        changed = true;
      }
    }
    if (!changed) break;
  }
  return residues.map((r, i) => ({
    key: r.key,
    x: pos[i]?.[0] ?? cx,
    y: pos[i]?.[1] ?? cy,
    radius: radius[i],
    minor: r.minor,
    unplaced: !pos[i],
  }));
}

/** Contacts of each residue, grouped, with the ligand-side point they use. */
export function residueSites(
  contacts: readonly Contact[],
  at: (i: number) => [number, number],
) {
  const map = new Map<
    string,
    {
      contacts: Contact[];
      sites: [number, number][];
      siteAtoms: number[][];
      weight: number[];
    }
  >();
  for (const c of contacts) {
    const site = c.ligand.map(at).reduce(
      (s, p) =>
        [s[0] + p[0] / c.ligand.length, s[1] + p[1] / c.ligand.length] as [
          number,
          number,
        ],
      [0, 0] as [number, number],
    );
    const entry = map.get(c.key) ??
      { contacts: [], sites: [], siteAtoms: [], weight: [] };
    entry.contacts.push(c);
    entry.sites.push(site);
    entry.siteAtoms.push([...c.ligand]);
    entry.weight.push(c.type === "hydrophobic" ? 0.35 : 1);
    map.set(c.key, entry);
  }
  return map;
}
