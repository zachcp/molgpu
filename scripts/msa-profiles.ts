// Writes site/assets/mpnn/msa-profiles.json: amino-acid frequencies per
// SEQRES position for the ProteinMPNN experiment's structures, from a
// ColabFold MMseqs2 UniRef search (https://api.colabfold.com, mode "env").
// Submit the four entity sequences below as queries 101-104, download the
// result and pass its uniref.a3m:
//
//   deno run -A scripts/msa-profiles.ts path/to/uniref.a3m
//
// Each column drops insertions (lower case) and counts only the 20 standard
// letters. A sequence weighs 1 / (sequences within 80% identity of it over
// columns both align), and one uniform pseudo-sequence keeps every letter
// above zero. Rows are stored in 1/10000 units that sum to exactly 10000.

const ALPHABET = "ACDEFGHIKLMNPQRSTVWY";
const IDENTITY = 0.8;
const PSEUDOCOUNT = 1;
const SCALE = 10000;
const QUERIES: Record<string, { entry: string; entity: string }> = {
  "101": { entry: "1crn", entity: "1" },
  "102": { entry: "1ema", entity: "1" },
  "103": { entry: "1a4y", entity: "1" },
  "104": { entry: "1a4y", entity: "2" },
};

const [path] = Deno.args;
if (!path) throw new Error("usage: msa-profiles.ts uniref.a3m");
const blocks = (await Deno.readTextFile(path)).split("\0")
  .filter((b) => b.trim());

const profiles = blocks.map((block) => {
  const records = block.trim().split(/^>/m).filter(Boolean).map((r) => {
    const [header, ...lines] = r.split("\n");
    return { id: header.split(/\s/)[0], seq: lines.join("").trim() };
  });
  const query = QUERIES[records[0].id];
  if (!query) throw new Error(`unexpected query ${records[0].id}`);
  const sequence = records[0].seq;
  const l = sequence.length;
  // Aligned rows as alphabet indices, 255 for gaps and non-standard letters.
  const rows = records.map(({ seq }) => {
    const aligned = seq.replace(/[a-z]/g, "");
    if (aligned.length !== l) throw new Error(`bad row length in ${query}`);
    return Uint8Array.from(aligned, (c) => {
      const i = ALPHABET.indexOf(c);
      return i < 0 ? 255 : i;
    });
  });
  const n = rows.length;
  const neighbours = new Float64Array(n).fill(1);
  for (let s = 0; s < n; s++) {
    for (let t = s + 1; t < n; t++) {
      let same = 0, both = 0;
      const a = rows[s], b = rows[t];
      for (let c = 0; c < l; c++) {
        if (a[c] !== 255 && b[c] !== 255) {
          both++;
          if (a[c] === b[c]) same++;
        }
      }
      if (both && same >= IDENTITY * both) {
        neighbours[s]++;
        neighbours[t]++;
      }
    }
  }
  const weights = neighbours.map((k) => 1 / k);
  const frequencies = Array.from({ length: l }, (_, c) => {
    const counts = new Float64Array(ALPHABET.length).fill(
      PSEUDOCOUNT / ALPHABET.length,
    );
    rows.forEach((row, s) => {
      if (row[c] !== 255) counts[row[c]] += weights[s];
    });
    const total = counts.reduce((x, y) => x + y, 0);
    // Largest remainder keeps each stored row summing to exactly SCALE.
    const exact = [...counts].map((v) => (v / total) * SCALE);
    const out = exact.map(Math.floor);
    const order = exact.map((v, i) => [v - out[i], i]).sort((x, y) =>
      y[0] - x[0]
    );
    const missing = SCALE - out.reduce((x, y) => x + y, 0);
    for (let k = 0; k < missing; k++) {
      out[order[k][1]]++;
    }
    return out;
  });
  const neff = weights.reduce((x, y) => x + y, 0);
  console.log(
    `${query.entry} entity ${query.entity}: L ${l}, ${n} sequences, Neff ${
      neff.toFixed(1)
    }`,
  );
  return {
    ...query,
    sequence,
    sequences: n,
    neff: Math.round(neff * 10) / 10,
    frequencies,
  };
});

const out = new URL("../site/assets/mpnn/msa-profiles.json", import.meta.url);
await Deno.mkdir(new URL(".", out), { recursive: true });
await Deno.writeTextFile(
  out,
  JSON.stringify({
    source:
      "ColabFold MMseqs2 API (mode env), UniRef100 hits from uniref.a3m, 2026-12-14",
    method:
      `columns of the query without insertions; 20 standard letters; sequence weight 1/(neighbours at >=${
        IDENTITY * 100
      }% identity); ${PSEUDOCOUNT} uniform pseudo-sequence`,
    alphabet: ALPHABET,
    scale: SCALE,
    profiles,
  }) + "\n",
);
