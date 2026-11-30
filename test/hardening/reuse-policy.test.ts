import { assertEquals, assertMatch } from "@std/assert";
import { fromFileUrl } from "@std/path";
import { reuseAdvisories } from "../../scripts/check-hardening.mjs";
import { inspectReuse } from "../../scripts/reuse-policy.mjs";

const root = fromFileUrl(new URL("../../", import.meta.url));
const compose =
  "@link fn row(i: u32) -> u32; @link fn data(i: u32) -> vec3<f32>; @export fn sample(i: u32) -> vec3<f32> { return data(row(i)); }";
const rules = (code: string, path = "control.tsx") =>
  inspectReuse(path, code).map((finding) => finding.rule);

Deno.test("reuse prompts locate synchronous and asynchronous pipeline calls", () => {
  const findings = inspectReuse(
    "render.ts",
    "// device.createRenderPipeline({});\ndevice.createRenderPipeline({});\nawait other.createRenderPipelineAsync({});",
  );
  assertEquals(
    findings.map(({ path, line, rule }) => ({ path, line, rule })),
    [2, 3].map((line) => ({
      path: "render.ts",
      line,
      rule: "review-raw-render-pipeline",
    })),
  );
  assertMatch(findings[0].message, /receiver type is not verified/);
  // A name alone cannot prove that this is a GPUDevice method.
  assertEquals(rules("createRenderPipeline({});"), [
    "review-raw-render-pipeline",
  ]);
});

Deno.test("reuse manual controls require WebGPU and all three listener names in one file", () => {
  const listeners = [
    "on('pointerdown', f);",
    "canvas.addEventListener('pointermove', f);",
    "canvas.addEventListener('wheel', f);",
  ];
  const context = "canvas.getContext('webgpu');";
  const findings = inspectReuse(
    "controls.ts",
    `\n${context}\n${listeners.join("\n")}`,
  );
  assertEquals(findings.map(({ line, rule }) => ({ line, rule })), [{
    line: 2,
    rule: "review-manual-webgpu-controls",
  }]);
  for (let missing = 0; missing < listeners.length; missing++) {
    assertEquals(
      rules(context + listeners.filter((_, i) => i !== missing).join("")),
      [],
    );
  }
  assertEquals(rules(listeners.join("")), []);
  assertEquals(rules(context), []);
  assertEquals(
    rules("canvas.getContext('2d');" + listeners.join("")),
    [],
  );
});

Deno.test("reuse accessor composition matches only the explicit nested accessor form", () => {
  assertEquals(rules("\nwgsl`" + compose + "`;"), [
    "review-shader-composition",
  ]);
  assertEquals(
    inspectReuse("shader.ts", "\nwgsl`" + compose + "`;")[0].line,
    2,
  );
  for (
    const shader of [
      compose.replace("data(row(i))", "data(row(i)) * 2.0"),
      compose.replace("data(row(i))", "data(other(i))"),
      compose.replace("data(row(i))", "other(row(i))"),
      compose.replace("data(row(i))", "data(row(j))"),
      compose.replace("sample(i: u32) -> vec3<f32>", "sample(i: u32) -> f32"),
      compose.replace("data(row(i))", "${expression}"),
    ]
  ) assertEquals(rules("wgsl`" + shader + "`;"), [], shader);
  assertEquals(rules("other`" + compose + "`;"), []);
});

Deno.test("reuse render-host keys do not classify ordinary keyed marks or literal host keys", () => {
  for (const host of ["LiveCanvas", "AutoCanvas", "WebGPU", "GPU.WebGPU"]) {
    assertEquals(rules(`<${host}\n key={epoch} />`), [
      "review-keyed-render-host",
    ]);
    assertEquals(rules(`<${host} key={epoch}></${host}>`), [
      "review-keyed-render-host",
    ]);
    for (const key of ['"static"', '{"static"}', "{42}", "{`static`}"]) {
      assertEquals(rules(`<${host} key=${key} />`), []);
    }
  }
  assertEquals(rules("<Mark key={item.id} />"), []);
  assertEquals(rules("<LiveCanvas camera={camera} />"), []);
  assertEquals(
    inspectReuse("host.tsx", "<LiveCanvas\n key={epoch} />")[0].line,
    2,
  );
});

Deno.test("reuse negative controls leave raw compute, upstream controls, strings and comments alone", () => {
  for (
    const code of [
      "use(UpstreamOrbitControls, {});",
      "device.createComputePipeline({}); await device.createComputePipelineAsync({});",
      "// device.createRenderPipeline({});\n/* device.createRenderPipelineAsync({}); */",
      "const message = 'device.createRenderPipeline({})'; // canvas.getContext('webgpu')",
      "const message = " + JSON.stringify("wgsl`" + compose + "`;") + ";",
      "// wgsl`" + compose + "`;",
      'const message = "<LiveCanvas key={epoch} />";',
      "// <LiveCanvas key={epoch} />",
      "canvas.getContext('webgpu'); const fake = \"on('pointerdown', f); on('pointermove', f); on('wheel', f);\";",
    ]
  ) assertEquals(rules(code), [], code);
});

async function run(args: string[]) {
  const output = await new Deno.Command(Deno.execPath(), {
    args,
    cwd: root,
    stdout: "piped",
    stderr: "piped",
  }).output();
  return {
    code: output.code,
    stdout: new TextDecoder().decode(output.stdout),
    stderr: new TextDecoder().decode(output.stderr),
  };
}

Deno.test("reuse-only CLI emits readable and JSON advisories with status zero and scoped paths", async () => {
  const args = [
    "run",
    "-A",
    "scripts/check-hardening.mjs",
    "--reuse",
    "test/hardening/reuse-fixture",
  ];
  const readable = await run(args);
  assertEquals(readable.code, 0, readable.stderr);
  assertMatch(readable.stdout, /1 \(non-blocking\)/);
  assertMatch(
    readable.stdout,
    /test\/hardening\/reuse-fixture\/pipeline\.mjs:3 {2}review-raw-render-pipeline/,
  );
  // Overlapping scopes must not duplicate findings.
  const json = await run([...args, "test/hardening/reuse-fixture", "--json"]);
  assertEquals(json.code, 0, json.stderr);
  const report = JSON.parse(json.stdout);
  assertEquals(report.results, []);
  assertEquals(report.advisories.length, 1);
  assertEquals(
    report.advisories[0].path,
    "test/hardening/reuse-fixture/pipeline.mjs",
  );
  assertEquals(report.advisories[0].line, 3);
});

Deno.test("reuse scanning includes a site positive control only when requested", () => {
  // Real source discovery, synthetic contents: prove site coverage even when
  // the current checkout has no findings, without writing outside our scope.
  const read = Deno.readTextFileSync;
  Deno.readTextFileSync = (path) =>
    String(path).replaceAll("\\", "/").endsWith("/site/src/main.tsx")
      ? "device.createRenderPipeline({});"
      : "";
  try {
    const dirs = [
      fromFileUrl(new URL("../../packages/viewer", import.meta.url)),
    ];
    assertEquals(reuseAdvisories(dirs, false), []);
    assertEquals(
      reuseAdvisories(dirs, true).map(({ path, line, rule }) => ({
        path,
        line,
        rule,
      })),
      [{
        path: "site/src/main.tsx",
        line: 1,
        rule: "review-raw-render-pipeline",
      }],
    );
  } finally {
    Deno.readTextFileSync = read;
  }
});

Deno.test("reuse default scopes match package sources plus site/src, excluding tests", async () => {
  const args = [
    "run",
    "-A",
    "scripts/check-hardening.mjs",
    "--reuse",
    "--json",
  ];
  const defaults = await run(args);
  assertEquals(defaults.code, 0, defaults.stderr);
  const packages = [
    ...Deno.readDirSync(new URL("../../packages", import.meta.url)),
  ]
    .filter((entry) => entry.isDirectory)
    .map((entry) => entry.name);
  const scoped = await run([...args, ...packages, "site/src"]);
  assertEquals(scoped.code, 0, scoped.stderr);
  assertEquals(JSON.parse(defaults.stdout), JSON.parse(scoped.stdout));
  for (const finding of JSON.parse(defaults.stdout).advisories) {
    assertMatch(finding.path, /^(packages\/[^/]+\/src|site\/src)\//);
  }
  const missing = await run([...args, "test/hardening/reuse-fixture/missing"]);
  assertEquals(missing.code, 1);
});

Deno.test("hardening reporter ignores advisories for status but preserves every H1–H6 failure", async () => {
  // Exercise the same reporting/exit decision as normal hardening without
  // running publish, package checks or GPU suites.
  for (const criterion of [undefined, "H1", "H2", "H3", "H4", "H5", "H6"]) {
    const results = [{
      name: "control",
      fails: criterion ? { [criterion]: ["deliberate failure"] } : {},
    }];
    const advisories = inspectReuse(
      "control.ts",
      "device.createRenderPipeline({});",
    );
    const output = await run([
      "eval",
      `import { reportHardening } from './scripts/check-hardening.mjs';
       Deno.exit(reportHardening(${JSON.stringify(results)}, ${
        JSON.stringify(advisories)
      }, { json: true }));`,
    ]);
    assertEquals(output.code, criterion ? 1 : 0, output.stderr);
    assertEquals(
      JSON.parse(output.stdout),
      results,
      "legacy JSON array stays compatible",
    );
    assertMatch(output.stderr, /control.ts:1 {2}review-raw-render-pipeline/);
  }
});
