// GPU parity for @molgpu/nn: every kernel against its CPU reference on Deno's
// built-in WebGPU (no browser), plus buffer ownership. Shapes are deliberately
// not multiples of the 64-thread workgroup. Run with `deno task test:nn:gpu`.
import {
  assert,
  assertEquals,
  assertLessOrEqual,
  assertRejects,
  assertThrows,
} from "@std/assert";
import {
  gatherRows,
  type GpuTensor,
  indexTensor,
  layerNorm,
  layoutFromSteps,
  linear,
  logSoftmax,
  neighborSum,
  NnRuntime,
  parseSafetensors,
  PROTEIN_MPNN_POSITIONS,
  ProteinMpnn,
  proteinMpnnGraph,
  proteinMpnnGraphGpu,
  proteinMpnnInput,
  ProteinMpnnTrace,
  type Tensor,
  tensor,
  TOP_PAIRS_EMPTY,
} from "../src/index.ts";

const adapter = await navigator.gpu?.requestAdapter();
if (!adapter) throw new Error("no WebGPU adapter: these tests need a GPU");
const device = await adapter.requestDevice();
const errors: string[] = [];
device.addEventListener("uncapturederror", (event) => {
  errors.push((event as GPUUncapturedErrorEvent).error.message);
});

let seed = 12345;
const random = (shape: number[], scale = 1): Tensor => {
  const t = tensor(shape);
  for (let i = 0; i < t.data.length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    t.data[i] = (seed / 2 ** 32 * 2 - 1) * scale;
  }
  return t;
};

async function expectParity(
  rt: NnRuntime,
  gpu: GpuTensor,
  cpu: Tensor,
  tolerance: number,
): Promise<void> {
  assertEquals(gpu.shape, cpu.shape);
  const out = await rt.read(gpu);
  let worst = 0;
  for (let i = 0; i < cpu.data.length; i++) {
    worst = Math.max(worst, Math.abs(out[i] - cpu.data[i]));
  }
  assertLessOrEqual(worst, tolerance);
}

Deno.test("nn GPU kernels match the CPU references", async (t) => {
  const rt = new NnRuntime(device);
  try {
    await t.step("linear with bias and GELU", async () => {
      const x = random([37, 130]), w = random([21, 130], 0.2);
      const b = random([21]);
      const [gx, gw, gb] = [x, w, b].map((v) => rt.upload(v));
      await expectParity(rt, rt.linear(gx, gw, gb), linear(x, w, b), 1e-5);
      await expectParity(
        rt,
        rt.linear(gx, gw, undefined, "gelu"),
        linear(x, w, undefined, "gelu"),
        1e-5,
      );
    });
    await t.step("GELU across [-8, 8]", async () => {
      const x = tensor(
        [161, 1],
        Array.from({ length: 161 }, (_, i) => -8 + i / 10),
      );
      const w = tensor([1, 1], [1]);
      await expectParity(
        rt,
        rt.linear(rt.upload(x), rt.upload(w), undefined, "gelu"),
        linear(x, w, undefined, "gelu"),
        1e-6,
      );
    });
    await t.step("layerNorm with residual", async () => {
      const x = random([67, 128], 3), r = random([67, 128]);
      const gamma = random([128]), beta = random([128]);
      await expectParity(
        rt,
        rt.layerNorm(rt.upload(x), rt.upload(gamma), rt.upload(beta), {
          residual: rt.upload(r),
        }),
        layerNorm(x, gamma, beta, { residual: r }),
        1e-5,
      );
    });
    await t.step("gatherRows from a [L, K] neighbour index", async () => {
      const x = random([50, 7]);
      const index = indexTensor(
        [50, 9],
        Array.from({ length: 450 }, (_, i) => (i * 37 + 11) % 50),
      );
      await expectParity(
        rt,
        rt.gatherRows(rt.upload(x), rt.uploadIndex(index)),
        gatherRows(x, index),
        0,
      );
    });
    await t.step("neighborSum with mask and scale", async () => {
      const x = random([23, 48, 5]);
      const mask = tensor(
        [23, 48],
        Array.from({ length: 23 * 48 }, (_, i) => i % 3 ? 1 : 0),
      );
      await expectParity(
        rt,
        rt.neighborSum(rt.upload(x), { mask: rt.upload(mask), scale: 30 }),
        neighborSum(x, { mask, scale: 30 }),
        1e-6,
      );
    });
    await t.step("logSoftmax over 21 letters", async () => {
      const x = random([97, 21], 20);
      await expectParity(rt, rt.logSoftmax(rt.upload(x)), logSoftmax(x), 1e-5);
    });
    await t.step("chained ops stay on the GPU until read", async () => {
      const x = random([19, 16]), w = random([16, 16], 0.3), b = random([16]);
      const gamma = random([16]), beta = random([16]);
      const [gx, gw, gb, gg, gbeta] = [x, w, b, gamma, beta].map((v) =>
        rt.upload(v)
      );
      const gpu = rt.logSoftmax(
        rt.layerNorm(rt.linear(gx, gw, gb, "gelu"), gg, gbeta, {
          residual: gx,
        }),
      );
      const cpu = logSoftmax(
        layerNorm(linear(x, w, b, "gelu"), gamma, beta, { residual: x }),
      );
      await expectParity(rt, gpu, cpu, 1e-5);
    });
  } finally {
    rt.destroy();
  }
  await device.queue.onSubmittedWorkDone();
  assertEquals(errors, [], "uncaptured WebGPU errors");
});

Deno.test("nn tile summaries window oversized buffers without changing their values", async () => {
  const rt = new NnRuntime(device);
  try {
    // Odd row stride forces padding at the second aligned window; both axes
    // have partial final tiles. Alternating signs distinguish mean |w| from |mean w|.
    const x = tensor(
      [65, 67],
      Array.from(
        { length: 65 * 67 },
        (_, i) => (i % 2 ? -1 : 1) * (Math.floor(i / 67) * 100 + i % 67 + 1),
      ),
    );
    const gx = rt.upload(x);
    const summary = rt.tileMeanAbs(gx);
    const unchanged = rt.copy(gx);
    // Release before reading, exercising submission and ownership of the input windows.
    rt.release(gx);
    assertEquals(summary.shape, [3, 3]);
    const expected = [
      1566.5,
      1598.5,
      1616,
      4766.5,
      4798.5,
      4816,
      6416.5,
      6448.5,
      6466,
    ];
    const actual = await rt.read(summary);
    for (let i = 0; i < expected.length; i++) {
      // Normalization avoids overflow but introduces f32 rounding in each term.
      assertLessOrEqual(Math.abs(actual[i] - expected[i]) / expected[i], 1e-6);
    }
    assertEquals(await rt.read(unchanged), x.data);
    rt.release(summary, unchanged);
    // A finite mean at the top of the f32 range must not overflow its sum.
    // Full tiles are constant |max|; partial columns average [max/4, max/2, max, 0].
    const max = 3.4028234663852886e38;
    const extreme = tensor([33, 36]);
    for (let r = 0; r < 33; r++) {
      for (let c = 0; c < 36; c++) {
        extreme.data[r * 36 + c] = c < 32
          ? (c % 2 ? -max : max)
          : [max / 4, -max / 2, max, 0][c - 32];
      }
    }
    const extremeMeans = await rt.read(rt.tileMeanAbs(rt.upload(extreme)));
    assertEquals(
      [...extremeMeans],
      [max, max * 7 / 16, max, max * 7 / 16].map(Math.fround),
    );
    assertEquals([...await rt.read(rt.tileMeanAbs(rt.zeros([1, 4])))], [0]);
    // A genuinely oversized buffer: devices promote smaller requested limits
    // to the default. Constant tiles give exact independently known means.
    const cols = 8193;
    const rows = 32 * Math.ceil(
          device.limits.maxStorageBufferBindingSize / (32 * cols * 4),
        ) + 1;
    const large = tensor([rows, cols]);
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        large.data[r * cols + c] = (c % 2 ? -1 : 1) *
          (10 * Math.floor(r / 32) + Math.floor(c / 32) + 1);
      }
    }
    const source = rt.upload(large);
    assert(source.buffer.size > device.limits.maxStorageBufferBindingSize);
    const tiles = rt.tileMeanAbs(source);
    rt.release(source);
    assertEquals(tiles.shape, [Math.ceil(rows / 32), 257]);
    const means = await rt.read(tiles);
    for (let r = 0; r < tiles.shape[0]; r++) {
      for (let c = 0; c < 257; c++) {
        assertEquals(means[r * 257 + c], 10 * r + c + 1);
      }
    }
    assertThrows(() => rt.tileMeanAbs(rt.zeros([0, 3])), Error, "non-empty");
  } finally {
    rt.destroy();
    await device.queue.onSubmittedWorkDone();
  }
  assertEquals(errors, [], "uncaptured WebGPU errors");
});

Deno.test("nn runtime owns its tensors and leaves wrapped buffers alone", async () => {
  const usage = 0x0080 | 0x0004 | 0x0008; // STORAGE | COPY_SRC | COPY_DST
  const external = device.createBuffer({ size: 16, usage });
  device.queue.writeBuffer(external, 0, new Float32Array([1, 2, 3, 4]));
  const rt = new NnRuntime(device);
  const weights = rt.uploadWeights(new Map([["w", tensor([1, 2], [2, -1])]]));
  const w = weights.get("w")!;
  assert(w.owned && w.buffer.label === "molgpu:nn:w");
  // The buffer a renderer would bind is the one the matmul reads.
  const y = rt.linear(rt.wrap(external, [2, 2]), w);
  assertEquals([...await rt.read(y)], [0, 2]);
  rt.destroy();

  // The wrapped buffer survives the runtime and is still usable.
  const second = new NnRuntime(device);
  const copy = second.linear(
    second.wrap(external, [2, 2]),
    second.upload(tensor([1, 2], [1, 0])),
  );
  assertEquals([...await second.read(copy)], [1, 3]);
  second.destroy();
  external.destroy();
  await device.queue.onSubmittedWorkDone();
  assertEquals(errors, [], "uncaptured WebGPU errors");
});

Deno.test("GPU top pairs rank each head like topResiduePairs", async () => {
  const { structureFromBcif } = await import("@molgpu/io");
  const { residuePairs, topResiduePairs } = await import("@molgpu/table");
  const data = await structureFromBcif(
    await Deno.readFile(
      new URL("../../io/test/fixtures/1crn.bcif", import.meta.url),
    ),
  );
  const span = 24, heads = 6, minSeparation = 5, k = 7;
  const residues = Uint32Array.from({ length: span }, (_, i) => i);
  // Small integer scores force many ties among the top pairs, so the GPU result
  // only matches topResiduePairs if it breaks ties by sequence order too. Some
  // scored entries are NaN holes, which both the kernel and the oracle skip,
  // and the last head keeps too few pairs to fill k ranks.
  let seed = 7;
  const rand = () =>
    (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) /
    2 ** 32;
  const stack = new Float32Array(heads * span * span);
  const matrices: Float32Array[] = [];
  for (let h = 0; h < heads; h++) {
    const values = new Float32Array(span * span).fill(NaN);
    for (let i = 0; i < span; i++) {
      for (let j = i + minSeparation; j < span; j++) {
        const sparse = h === heads - 1
          ? !(i < 3 && j === i + minSeparation) // only (0,5), (1,6), (2,7)
          : (i * 5 + j) % 13 === 0;
        const v = sparse ? NaN : Math.round(rand() * 4);
        values[i * span + j] = values[j * span + i] = v;
      }
    }
    values.forEach((v, idx) => stack[h * span * span + idx] = v);
    matrices.push(values);
  }

  const rt = new NnRuntime(device);
  try {
    const gpu = rt.topPairs(
      rt.upload({ shape: [heads, span, span], data: stack }),
      { k, minSeparation },
    );
    const out = await rt.read(gpu) as Uint32Array;
    let sawTies = false, sawEmpty = false;
    for (let h = 0; h < heads; h++) {
      const pairs = residuePairs(data, {
        residues,
        values: matrices[h],
        units: "score",
        provenance: "computed:test",
      });
      const expected = topResiduePairs(pairs, k, { minSeparation });
      for (let r = 0; r < k; r++) {
        const slot = out[h * k + r];
        if (r < expected.length) {
          const { i, j, value } = expected[r];
          assertEquals(slot, i * span + j, `head ${h} rank ${r} index`);
          assertEquals(
            stack[h * span * span + slot],
            value,
            `head ${h} rank ${r} value`,
          );
          if (r > 0 && expected[r - 1].value === value) sawTies = true;
        } else {
          assertEquals(slot, TOP_PAIRS_EMPTY, `head ${h} rank ${r} empty`);
          sawEmpty = true;
        }
      }
    }
    // The fixture must actually exercise tie-breaking and the empty sentinel.
    assert(sawTies, "tied top values");
    assert(sawEmpty, "a head with fewer than k scored pairs");
  } finally {
    rt.destroy();
  }
  await device.queue.onSubmittedWorkDone();
  assertEquals(errors, [], "uncaptured WebGPU errors");
});

Deno.test("ProteinMPNN matches upstream PyTorch on three structures", async (t) => {
  const { structureFromBcif } = await import("@molgpu/io");
  const fixtures = new URL("./fixtures/", import.meta.url);
  const reference = JSON.parse(
    await Deno.readTextFile(new URL("proteinmpnn-reference.json", fixtures)),
  );
  const rt = new NnRuntime(device);
  const weights = parseSafetensors(
    await Deno.readFile(new URL("proteinmpnn_v_48_020.safetensors", fixtures)),
  );
  const model = new ProteinMpnn(rt, rt.uploadWeights(weights));
  try {
    for (const name of ["1crn", "1ema", "1a4y"]) {
      await t.step(name, async () => {
        const expected = reference[name];
        const input = proteinMpnnInput(
          await structureFromBcif(
            await Deno.readFile(
              new URL(`../../io/test/fixtures/${name}.bcif`, import.meta.url),
            ),
          ),
        );
        const encoding = model.encode(input);
        assertEquals(
          [...await rt.read(encoding.neighbors)],
          expected.neighbors,
        );
        const worst: Record<string, number> = {};
        for (
          const [mode, visible, key] of [
            ["structure", "none", "none"],
            ["order", expected.order, "order_log_probs"],
            ["all-but-self", "all-but-self", "all_but_self"],
          ] as const
        ) {
          const logProbs = model.decode(encoding, visible);
          const out = await rt.read(logProbs);
          rt.release(logProbs);
          let max = 0;
          for (let i = 0; i < out.length; i++) {
            max = Math.max(max, Math.abs(out[i] - expected[key][i]));
          }
          worst[mode] = max;
        }
        model.release(encoding);
        console.log(name, input.sequence.length, worst);
        for (const max of Object.values(worst)) assertLessOrEqual(max, 1e-3);
      });
    }
  } finally {
    rt.destroy();
  }
  await device.queue.onSubmittedWorkDone();
  assertEquals(errors, [], "uncaptured WebGPU errors");
});

Deno.test("ProteinMPNN trace records every step of the forward pass", async () => {
  const { structureFromBcif } = await import("@molgpu/io");
  const fixtures = new URL("./fixtures/", import.meta.url);
  const rt = new NnRuntime(device);
  const checkpoint = parseSafetensors(
    await Deno.readFile(new URL("proteinmpnn_v_48_020.safetensors", fixtures)),
  );
  const model = new ProteinMpnn(rt, rt.uploadWeights(checkpoint));
  try {
    const input = proteinMpnnInput(
      await structureFromBcif(
        await Deno.readFile(
          new URL("../../io/test/fixtures/1crn.bcif", import.meta.url),
        ),
      ),
    );
    const l = input.sequence.length;
    const plain = model.encode(input);
    const untraced = await rt.read(model.decode(plain, "all-but-self"));
    model.release(plain);

    const trace = new ProteinMpnnTrace(rt);
    const encoding = model.encode(input, { trace });
    const logProbs = model.decode(
      encoding,
      "all-but-self",
      input.sequence,
      { trace },
    );
    const traced = await rt.read(logProbs);
    assertEquals(traced, untraced, "tracing changes the result");

    const { steps } = trace;
    // 6 feature steps, 14 per encoder layer, the sequence embedding, 9 per
    // decoder layer, logits and log-softmax.
    assertEquals(steps.length, 6 + 3 * 14 + 1 + 3 * 9 + 2);
    const stages = ["features", "encoder", "sequence", "decoder", "output"];
    for (let i = 1; i < steps.length; i++) {
      const [a, b] = [steps[i - 1], steps[i]];
      const order = stages.indexOf(b.stage) - stages.indexOf(a.stage);
      assert(order > 0 || (order === 0 && b.layer >= a.layer), b.name);
    }
    for (const step of steps) {
      assertEquals(step.values.shape, [l, step.shape[step.shape.length - 1]]);
      for (const name of step.weights) assert(checkpoint.has(name), name);
    }
    // The traced layout holds every 2-D checkpoint weight exactly once, in
    // the stages that read them: features, 3 encoder layers, the sequence
    // embedding, 3 decoder layers, output.
    const layout = layoutFromSteps(steps, checkpoint);
    const names = layout.stages.flatMap((s) => s.matrices.map((m) => m.name));
    const matrices = [...checkpoint].filter(([, w]) => w.shape.length === 2);
    assertEquals(names.length, matrices.length);
    assertEquals(new Set(names), new Set(matrices.map(([name]) => name)));
    assertEquals(layout.stages.map((s) => s.label), [
      "features",
      "encoder 1",
      "encoder 2",
      "encoder 3",
      "sequence",
      "decoder 1",
      "decoder 2",
      "decoder 3",
      "output",
    ]);

    const values = await trace.read();
    assertEquals(steps.at(-1)!.name, "log-softmax");
    assertEquals(values.at(-1), traced);
    const outputs = steps.filter((s) => s.name === "norm2 → h_V");
    for (let i = 0; i < 3; i++) {
      assertEquals(values[outputs[i].index], await rt.read(encoding.layers[i]));
    }
    // Edge activations are kept as their mean over the K neighbours.
    const lastEdges = steps.findLast((s) => s.name === "norm3 → h_E")!;
    const [, k, c] = encoding.edges.shape;
    const edges = await rt.read(encoding.edges);
    let worst = 0;
    for (let i = 0; i < l; i++) {
      for (let j = 0; j < c; j++) {
        let sum = 0;
        for (let e = 0; e < k; e++) sum += edges[(i * k + e) * c + j];
        worst = Math.max(
          worst,
          Math.abs(sum / k - values[lastEdges.index][i * c + j]),
        );
      }
    }
    assertLessOrEqual(worst, 1e-5);

    trace.release();
    assertEquals(trace.steps.length, 0);
    rt.release(logProbs);
    model.release(encoding);
  } finally {
    rt.destroy();
  }
  await device.queue.onSubmittedWorkDone();
  assertEquals(errors, [], "uncaptured WebGPU errors");
});

Deno.test("ProteinMPNN reads its weights from the GPU buffers it exposes", async () => {
  const { structureFromBcif } = await import("@molgpu/io");
  const fixtures = new URL("./fixtures/", import.meta.url);
  const rt = new NnRuntime(device);
  const checkpoint = parseSafetensors(
    await Deno.readFile(new URL("proteinmpnn_v_48_020.safetensors", fixtures)),
  );
  const weights = rt.uploadWeights(checkpoint);
  const model = new ProteinMpnn(rt, weights);
  try {
    assertEquals(model.layers, { encoder: 3, decoder: 3 });
    // Every buffer holds exactly the checkpoint tensor under its name.
    for (const [name, cpu] of checkpoint) {
      const gpu = weights.get(name)!;
      assertEquals(gpu.shape, cpu.shape, name);
      assertEquals(await rt.read(gpu), cpu.data, name);
    }
    const input = proteinMpnnInput(
      await structureFromBcif(
        await Deno.readFile(
          new URL("../../io/test/fixtures/1crn.bcif", import.meta.url),
        ),
      ),
    );
    const l = input.sequence.length;
    const encoding = model.encode(input);
    const run = async (visible: "none" | "all-but-self") => {
      const t = model.decode(encoding, visible);
      const out = await rt.read(t) as Float32Array;
      rt.release(t);
      return out;
    };
    const write = (name: string, data: Float32Array) =>
      device.queue.writeBuffer(weights.get(name)!.buffer, 0, data);
    const baseline = {
      none: await run("none"),
      all: await run("all-but-self"),
    };

    // Raising W_out's bias for alanine on the GPU raises P(A) everywhere:
    // the output layer reads that buffer, not a copy.
    const bias = checkpoint.get("W_out.bias")!.data;
    write("W_out.bias", bias.map((v, a) => a === 0 ? v + 4 : v));
    const raised = await run("none");
    for (let i = 0; i < l; i++) {
      assert(raised[i * 21] > baseline.none[i * 21], `P(A) at ${i}`);
    }
    write("W_out.bias", bias);

    // Zeroing W_s (the sequence embedding) changes only sequence-conditioned
    // output: amino acids enter through that buffer and only in the decoder.
    write(
      "W_s.weight",
      new Float32Array(checkpoint.get("W_s.weight")!.data.length),
    );
    assertEquals(await run("none"), baseline.none);
    const blind = await run("all-but-self");
    let changed = 0;
    for (let i = 0; i < blind.length; i++) {
      changed = Math.max(changed, Math.abs(blind[i] - baseline.all[i]));
    }
    assert(changed > 0.1, `W_s zeroed changed log-probs by only ${changed}`);
    // Restoring the buffers restores the output bit for bit.
    write("W_s.weight", checkpoint.get("W_s.weight")!.data);
    assertEquals(await run("all-but-self"), baseline.all);
    model.release(encoding);
  } finally {
    rt.destroy();
  }
  await device.queue.onSubmittedWorkDone();
  assertEquals(errors, [], "uncaptured WebGPU errors");
});

Deno.test("GPU graph features match the CPU reference on real structures", async (t) => {
  const { structureFromBcif } = await import("@molgpu/io");
  const rt = new NnRuntime(device);
  try {
    // Two real backbones: 1crn has a single chain, 1a4y has four, which
    // exercises the across-chain positional class (65).
    for (const name of ["1crn", "1a4y"]) {
      await t.step(name, async () => {
        const input = proteinMpnnInput(
          await structureFromBcif(
            await Deno.readFile(
              new URL(`../../io/test/fixtures/${name}.bcif`, import.meta.url),
            ),
          ),
        );
        const cpu = proteinMpnnGraph(input);
        const gpu = proteinMpnnGraphGpu(rt, input);
        assertEquals(gpu.length, cpu.length);
        assertEquals(gpu.k, cpu.k);
        // The neighbour graph must match index for index: any boundary swap
        // from f32 vs f64 distance would change which residues the encoder
        // sees, so the forward pass would diverge, not just round.
        assertEquals([...await rt.read(gpu.neighbors)], [...cpu.neighbors]);
        // RBF differs only by f32 vs the CPU's f64 distances (worst ~3e-6 on
        // [0, 1] values), far inside the 1e-3 forward-pass parity tolerance.
        await expectParity(
          rt,
          gpu.rbf,
          {
            shape: [cpu.length, cpu.k, cpu.rbf.length / (cpu.length * cpu.k)],
            data: cpu.rbf,
          },
          1e-5,
        );
        // The positional one-hot the encoder's edge embedding reads: exactly
        // one 1 per edge, at the CPU's relative-position class.
        const positions = PROTEIN_MPNN_POSITIONS;
        const onehot = new Float32Array(cpu.length * cpu.k * positions);
        cpu.positional.forEach((cls, e) => onehot[e * positions + cls] = 1);
        await expectParity(
          rt,
          gpu.onehot,
          { shape: [cpu.length, cpu.k, positions], data: onehot },
          0,
        );
        rt.release(gpu.neighbors, gpu.rbf, gpu.onehot);
      });
    }
  } finally {
    rt.destroy();
  }
  await device.queue.onSubmittedWorkDone();
  assertEquals(errors, [], "uncaptured WebGPU errors");
});

Deno.test("GPU-featurized encode matches the CPU-featurized forward pass", async () => {
  const { structureFromBcif } = await import("@molgpu/io");
  const fixtures = new URL("./fixtures/", import.meta.url);
  const rt = new NnRuntime(device);
  const weights = parseSafetensors(
    await Deno.readFile(new URL("proteinmpnn_v_48_020.safetensors", fixtures)),
  );
  const model = new ProteinMpnn(rt, rt.uploadWeights(weights));
  try {
    const input = proteinMpnnInput(
      await structureFromBcif(
        await Deno.readFile(
          new URL("../../io/test/fixtures/1crn.bcif", import.meta.url),
        ),
      ),
    );
    const cpu = model.encode(input);
    const gpu = model.encodeGpu(input);
    // The GPU builder picked the same neighbours the CPU builder did.
    assertEquals(
      [...await rt.read(gpu.neighbors)],
      [...await rt.read(cpu.neighbors)],
    );
    // Decoding both encodings gives the same log-probabilities within f32:
    // only the RBF's f32-vs-f64 rounding differs, well under the 1e-3 the
    // PyTorch parity test allows.
    let worst = 0;
    for (const visible of ["none", "all-but-self"] as const) {
      const a = await rt.read(model.decode(cpu, visible));
      const b = await rt.read(model.decode(gpu, visible));
      for (let i = 0; i < a.length; i++) {
        worst = Math.max(worst, Math.abs(a[i] - b[i]));
      }
    }
    assertLessOrEqual(worst, 1e-3);
    model.release(cpu);
    model.release(gpu);
  } finally {
    rt.destroy();
  }
  await device.queue.onSubmittedWorkDone();
  assertEquals(errors, [], "uncaptured WebGPU errors");
});

Deno.test("readRange serves one residue's graph slices without a full readback", async () => {
  const { structureFromBcif } = await import("@molgpu/io");
  const fixtures = new URL("./fixtures/", import.meta.url);
  const rt = new NnRuntime(device);
  const weights = parseSafetensors(
    await Deno.readFile(new URL("proteinmpnn_v_48_020.safetensors", fixtures)),
  );
  const model = new ProteinMpnn(rt, rt.uploadWeights(weights));
  try {
    const input = proteinMpnnInput(
      await structureFromBcif(
        await Deno.readFile(
          new URL("../../io/test/fixtures/1crn.bcif", import.meta.url),
        ),
      ),
    );
    const cpu = proteinMpnnGraph(input);
    const gpu = model.encodeGpu(input);
    const { k } = gpu;
    const width = gpu.rbf.shape[2];
    // The explorer reads one hovered residue's slices, not the whole graph:
    // readRange of the neighbour and RBF buffers must equal that residue's CPU
    // block exactly (neighbours) and within f32 (RBF). Pick residues across
    // the chain, including the ends.
    for (const i of [0, 7, 23, input.sequence.length - 1]) {
      const neighbors = await rt.readRange(gpu.neighbors, i * k, k);
      assertEquals(
        [...neighbors],
        [...cpu.neighbors.subarray(i * k, (i + 1) * k)],
        `residue ${i} neighbours`,
      );
      const rbf = await rt.readRange(gpu.rbf, i * k * width, k * width);
      assertEquals(rbf.length, k * width);
      const expected = cpu.rbf.subarray(i * k * width, (i + 1) * k * width);
      let worst = 0;
      for (let j = 0; j < rbf.length; j++) {
        worst = Math.max(worst, Math.abs(rbf[j] - expected[j]));
      }
      assertLessOrEqual(worst, 1e-5, `residue ${i} RBF`);
    }
    // A slice past the end is rejected rather than reading other residues.
    await assertRejects(
      () => rt.readRange(gpu.neighbors, input.sequence.length * k, k),
      Error,
      "readRange",
    );
    model.release(gpu);
  } finally {
    rt.destroy();
  }
  await device.queue.onSubmittedWorkDone();
  assertEquals(errors, [], "uncaptured WebGPU errors");
});
