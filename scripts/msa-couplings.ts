// Writes site/assets/contact-map/1crn-mfdca.json: mean-field DCA couplings
// for crambin (1CRN) from the ColabFold UniRef alignment that
// scripts/msa-profiles.ts reads (query 101).
//
//   deno run -A scripts/msa-couplings.ts path/to/uniref.a3m
//
// Columns drop insertions; states are the 20 standard letters plus a gap.
// Sequences weigh 1 / (neighbours at >=80% identity). Pair frequencies mix
// with a uniform background (pseudocount weight 0.5, Morcos et al. 2011).
// Couplings are the inverse of the connected correlation matrix over the
// first 20 states; each pair scores the Frobenius norm of its 20 x 20 block,
// then the average product correction (APC). Scores are relative: larger
// means stronger evidence of coupling, with no physical unit.
import { structureFromBcif } from "../packages/io/src/index.ts";

const ALPHABET = "ACDEFGHIKLMNPQRSTVWY";
const Q = 21; // 20 letters + gap
const IDENTITY = 0.8;
const LAMBDA = 0.5;
const MIN_SEPARATION = 5;
const LONG_RANGE = 24;

const [path] = Deno.args;
if (!path) throw new Error("usage: msa-couplings.ts uniref.a3m");
const block = (await Deno.readTextFile(path)).split("\0")
  .find((b) => b.trim().startsWith(">101"));
if (!block) throw new Error("no crambin (101) block in the alignment");
const records = block.trim().split(/^>/m).filter(Boolean).map((r) =>
  r.split("\n").slice(1).join("").trim().replace(/[a-z]/g, "")
);
const sequence = records[0];
const l = sequence.length;
const rows = records.map((seq) => {
  if (seq.length !== l) throw new Error("bad row length");
  return Uint8Array.from(seq, (c) => {
    const i = ALPHABET.indexOf(c);
    return i < 0 ? 20 : i;
  });
});
const n = rows.length;

// Sequence weights over non-gap columns both sequences align, as in
// scripts/msa-profiles.ts.
const neighbours = new Float64Array(n).fill(1);
for (let s = 0; s < n; s++) {
  for (let t = s + 1; t < n; t++) {
    let same = 0, both = 0;
    for (let c = 0; c < l; c++) {
      if (rows[s][c] !== 20 && rows[t][c] !== 20) {
        both++;
        if (rows[s][c] === rows[t][c]) same++;
      }
    }
    if (both && same >= IDENTITY * both) {
      neighbours[s]++;
      neighbours[t]++;
    }
  }
}
const weights = neighbours.map((k) => 1 / k);
const neff = weights.reduce((a, b) => a + b, 0);

// Single and pair frequencies with pseudocounts.
const d = l * (Q - 1);
const fi = new Float64Array(l * Q);
const fij = new Float64Array(l * Q * l * Q);
rows.forEach((row, s) => {
  const w = weights[s];
  for (let i = 0; i < l; i++) {
    fi[i * Q + row[i]] += w;
    for (let j = 0; j < l; j++) {
      fij[(i * Q + row[i]) * l * Q + j * Q + row[j]] += w;
    }
  }
});
const mix = (x: number, background: number) =>
  (1 - LAMBDA) * x / neff + LAMBDA * background;
for (let k = 0; k < fi.length; k++) fi[k] = mix(fi[k], 1 / Q);
for (let i = 0; i < l; i++) {
  for (let a = 0; a < Q; a++) {
    for (let j = 0; j < l; j++) {
      for (let b = 0; b < Q; b++) {
        const k = (i * Q + a) * l * Q + j * Q + b;
        // The diagonal block keeps single-site frequencies.
        fij[k] = i === j
          ? (a === b ? fi[i * Q + a] : 0)
          : mix(fij[k], 1 / (Q * Q));
      }
    }
  }
}

// Connected correlations over the first Q - 1 states, then invert.
const m = new Float64Array(d * d);
for (let i = 0; i < l; i++) {
  for (let a = 0; a < Q - 1; a++) {
    for (let j = 0; j < l; j++) {
      for (let b = 0; b < Q - 1; b++) {
        m[(i * (Q - 1) + a) * d + j * (Q - 1) + b] =
          fij[(i * Q + a) * l * Q + j * Q + b] - fi[i * Q + a] * fi[j * Q + b];
      }
    }
  }
}
const inverse = new Float64Array(d * d);
for (let r = 0; r < d; r++) inverse[r * d + r] = 1;
// Gauss-Jordan with partial pivoting.
for (let c = 0; c < d; c++) {
  let pivot = c;
  for (let r = c + 1; r < d; r++) {
    if (Math.abs(m[r * d + c]) > Math.abs(m[pivot * d + c])) pivot = r;
  }
  if (pivot !== c) {
    for (let k = 0; k < d; k++) {
      [m[c * d + k], m[pivot * d + k]] = [m[pivot * d + k], m[c * d + k]];
      [inverse[c * d + k], inverse[pivot * d + k]] = [
        inverse[pivot * d + k],
        inverse[c * d + k],
      ];
    }
  }
  const p = m[c * d + c];
  for (let k = 0; k < d; k++) {
    m[c * d + k] /= p;
    inverse[c * d + k] /= p;
  }
  for (let r = 0; r < d; r++) {
    const f = m[r * d + c];
    if (r === c || f === 0) continue;
    for (let k = 0; k < d; k++) {
      m[r * d + k] -= f * m[c * d + k];
      inverse[r * d + k] -= f * inverse[c * d + k];
    }
  }
}

// Frobenius norm of each pair's coupling block, then APC.
const raw = new Float64Array(l * l);
for (let i = 0; i < l; i++) {
  for (let j = i + 1; j < l; j++) {
    let s = 0;
    for (let a = 0; a < Q - 1; a++) {
      for (let b = 0; b < Q - 1; b++) {
        s += inverse[(i * (Q - 1) + a) * d + j * (Q - 1) + b] ** 2;
      }
    }
    raw[i * l + j] = raw[j * l + i] = Math.sqrt(s);
  }
}
const rowMean = Array.from({ length: l }, (_, i) => {
  let s = 0;
  for (let j = 0; j < l; j++) if (j !== i) s += raw[i * l + j];
  return s / (l - 1);
});
const mean = rowMean.reduce((a, b) => a + b, 0) / l;
const score = (i: number, j: number) =>
  raw[i * l + j] - rowMean[i] * rowMean[j] / mean;
const upper = Array.from(
  { length: l },
  (_, i) =>
    Array.from(
      { length: Math.max(0, l - i - MIN_SEPARATION) },
      (_, k) => Number(score(i, i + MIN_SEPARATION + k).toFixed(5)),
    ),
);

// Report top L/5 long-range precision against the crystal structure
// (Cβ, or Cα for glycine, within 8 Å), the rule the contact map page uses.
const data = await structureFromBcif(
  await Deno.readFile(
    new URL("../packages/io/test/fixtures/1crn.bcif", import.meta.url),
  ),
);
const { atoms } = data.topology;
const point = new Map<number, number>();
for (let a = 0; a < atoms.count; a++) {
  const r = atoms.residue[a];
  if (atoms.name[a] === "CB" || (atoms.name[a] === "CA" && !point.has(r))) {
    point.set(r, a);
  }
}
const distance = (i: number, j: number) => {
  const a = 3 * point.get(i)!, b = 3 * point.get(j)!, p = data.positions;
  return Math.hypot(p[a] - p[b], p[a + 1] - p[b + 1], p[a + 2] - p[b + 2]);
};
const top = [];
for (let i = 0; i < l; i++) {
  for (let j = i + LONG_RANGE; j < l; j++) top.push([score(i, j), i, j]);
}
top.sort((a, b) => b[0] - a[0]);
const best = top.slice(0, Math.floor(l / 5));
const hits = best.filter(([, i, j]) => distance(i, j) < 8).length;
console.log(
  `1crn: L ${l}, ${n} sequences, Neff ${neff.toFixed(1)}, ` +
    `top L/5 long-range precision ${hits}/${best.length}`,
);

await Deno.writeTextFile(
  new URL("../site/assets/contact-map/1crn-mfdca.json", import.meta.url),
  JSON.stringify({ sequence, upper }) + "\n",
);
