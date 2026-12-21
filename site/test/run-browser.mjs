import {
  assert,
  assertAlmostEquals,
  assertEquals,
  assertMatch,
  assertStrictEquals,
  assertStringIncludes,
} from "@std/assert";
import { fromFileUrl } from "@std/path";
import { createServer } from "vite";
import { chromium } from "playwright";
import { webgpuBrowserArgs } from "../../packages/viewer/test/webgpu-browser-args.mjs";
import { demos } from "../src/demos/registry.ts";
import { dihedralAngle } from "@molgpu/table";
import { structureFromBcif } from "@molgpu/io";

// The membrane example, read independently of the page.
const bacteriorhodopsin = await structureFromBcif(
  await Deno.readFile(
    new URL("../../packages/io/test/fixtures/1c3w.bcif", import.meta.url),
  ),
);

// The viewer's dev counters, imported in the page through Vite's /@fs route.
const instrumentationPath = fromFileUrl(
  new URL(
    "../../packages/viewer/src/internal/instrumentation.ts",
    import.meta.url,
  ),
);

// The structure the site loads, for recomputing measurements independently.
const crambin = await structureFromBcif(
  await Deno.readFile(
    new URL("../../packages/io/test/fixtures/1crn.bcif", import.meta.url),
  ),
);

// Wait for rendered molecular output, not a frame count or page compositor
// screenshot. Software-GPU shader compilation can outlast several animation
// frames; a blank canvas must keep waiting and eventually fail the same budget.
const waitForVisibleCanvas = async (page) => {
  const canvas = page.locator("#molecule-canvas canvas");
  await canvas.scrollIntoViewIfNeeded();
  const box = await canvas.boundingBox();
  assert(box && box.width > 0 && box.height > 0, "the demo canvas has a size");
  const rendered = await page.waitForFunction(
    async () => {
      const canvas = document.querySelector("#molecule-canvas canvas");
      if (!canvas) return false;
      const png = canvas.toDataURL("image/png");
      if (!png.startsWith("data:image/png;base64,")) return false;
      const bytes = Uint8Array.from(
        atob(png.slice("data:image/png;base64,".length)),
        (c) => c.charCodeAt(0),
      );
      const bitmap = await createImageBitmap(
        new Blob([bytes], { type: "image/png" }),
      );
      try {
        const snapshot = new OffscreenCanvas(bitmap.width, bitmap.height);
        const context = snapshot.getContext("2d");
        context.drawImage(bitmap, 0, 0);
        const { data } = context.getImageData(
          0,
          0,
          bitmap.width,
          bitmap.height,
        );
        for (let i = 0; i < data.length; i += 4) {
          if (data[i] + data[i + 1] + data[i + 2] > 120) return true;
        }
        return false;
      } finally {
        bitmap.close();
      }
    },
    null,
    { timeout: 30000, polling: 100 },
  );
  await rendered.dispose();
};

// Read the compositor, not an idle swapchain. Default framing must leave a
// margin around rendered slabs at either aspect ratio, without counting labels.
const assertStackFramed = async (page, selector = "[data-stack-canvas]") => {
  const image = await page.locator(selector).screenshot({
    mask: [page.locator(".weights-stage, [data-tip]")],
    maskColor: "#000000",
    // Exclude rounded panel corners and subpixel clipping outside the canvas;
    // neither is part of the WebGPU output whose bounds we are checking.
    style:
      `${selector}, :has(> ${selector}) { border-radius: 0 !important; outline: 2px solid #000 !important; }`,
  });
  const bounds = await page.evaluate(async (bytes) => {
    const bitmap = await createImageBitmap(
      new Blob([new Uint8Array(bytes)], { type: "image/png" }),
    );
    const { width, height } = bitmap;
    const copy = new OffscreenCanvas(width, height);
    const context = copy.getContext("2d");
    context.drawImage(bitmap, 0, 0);
    bitmap.close();
    const { data } = context.getImageData(0, 0, width, height);
    let left = width, right = -1, top = height, bottom = -1, lit = 0;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4;
        if (data[i] + data[i + 1] + data[i + 2] <= 45) continue;
        lit++;
        left = Math.min(left, x);
        right = Math.max(right, x);
        top = Math.min(top, y);
        bottom = Math.max(bottom, y);
      }
    }
    return { left, right, top, bottom, width, height, lit };
  }, Array.from(image));
  assert(bounds.lit > 50, "weight slabs render visible pixels");
  assert(
    bounds.left > bounds.width * 0.01 &&
      bounds.right < bounds.width * 0.99 &&
      bounds.top > bounds.height * 0.01 &&
      bounds.bottom < bounds.height * 0.99,
    `weight slabs fit the canvas with margin: ${JSON.stringify(bounds)}`,
  );
};

// Classify the canvas's lit pixels by Mol*'s secondary-structure palette:
// magenta helix, yellow strand and white coil. Brightness spread within the
// helix pixels shows the cartoon is shaded rather than a flat silhouette.
const cartoonPixels = (page) =>
  page.evaluate(async () => {
    const canvas = document.querySelector("#molecule-canvas canvas");
    const png = canvas.toDataURL("image/png");
    const bytes = Uint8Array.from(
      atob(png.slice("data:image/png;base64,".length)),
      (c) => c.charCodeAt(0),
    );
    const bitmap = await createImageBitmap(
      new Blob([bytes], { type: "image/png" }),
    );
    const snapshot = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = snapshot.getContext("2d");
    context.drawImage(bitmap, 0, 0);
    const { data } = context.getImageData(0, 0, bitmap.width, bitmap.height);
    bitmap.close();
    const counts = {
      area: data.length / 4,
      lit: 0,
      helix: 0,
      sheet: 0,
      coil: 0,
    };
    const helixRed = [];
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i], g = data[i + 1], b = data[i + 2];
      if (r + g + b <= 120) continue;
      counts.lit++;
      if (r > 80 && r > 1.6 * g && b > 1.3 * g) {
        counts.helix++;
        helixRed.push(r);
      } else if (r > 80 && r > 1.6 * b && g > 1.4 * b) counts.sheet++;
      else if (r > 80 && Math.abs(r - g) < 20 && Math.abs(g - b) < 25) {
        counts.coil++;
      }
    }
    // An unlit helix is one flat colour apart from its antialiased edges.
    const brightest = Math.max(0, ...helixRed);
    const shaded = helixRed.filter((r) => r < brightest * 0.8).length;
    return { ...counts, helixShaded: shaded / Math.max(1, counts.helix) };
  });

// The site viewer publishes `data-webgpu` (pending | ready | error) on the
// host. Ready is set inside AutoCanvas, so the canvas element then exists.
const dataIs0 = (page, key, value) =>
  page.waitForFunction(
    ([k, v]) => document.querySelector("#molecule-canvas")?.dataset[k] === v,
    [key, value],
    { timeout: 30000 },
  );

const waitForWebGpu = async (page) => {
  const host = page.locator("#molecule-canvas");
  const settled = await page.waitForFunction(
    () => {
      const state = document.querySelector("#molecule-canvas")?.dataset
        .webgpu;
      return state === "ready" || state === "error" ? state : false;
    },
    null,
    { timeout: 30000, polling: 50 },
  ).catch(async (failure) => {
    throw new Error(
      `WebGPU device not ready after 30 s (state ${await host.getAttribute(
        "data-webgpu",
      )})`,
      { cause: failure },
    );
  });
  const state = await settled.jsonValue();
  await settled.dispose();
  if (state === "error") {
    throw new Error(
      `WebGPU failed: ${await page.locator("[data-webgpu-error]")
        .textContent()}`,
    );
  }
  return { ms: Number(await host.getAttribute("data-webgpu-ms")) };
};

Deno.test("site landing page and maintained gallery routes", async () => {
  const root = fromFileUrl(new URL("../", import.meta.url));
  const server = await createServer({
    root,
    configFile: `${root}vite.config.mjs`,
    server: { host: "127.0.0.1", port: 5190, strictPort: true },
  });
  let browser;
  // The route under test, so a failure names the demo that caused it.
  let route = "landing";
  try {
    await server.listen();
    browser = await chromium.launch({
      channel: "chrome",
      headless: true,
      args: webgpuBrowserArgs,
    });
    const page = await browser.newPage({
      viewport: { width: 960, height: 720 },
    });
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });

    await page.goto("http://127.0.0.1:5190/");
    await page.waitForSelector("#hero-title");
    assertMatch(
      await page.locator("#hero-title").textContent(),
      /composable toolkit/i,
    );
    assertEquals(
      (await page.locator(".package-grid a code").allTextContents()).map(
        (name) => name.trim(),
      ),
      [
        "@molgpu/table",
        "@molgpu/select",
        "@molgpu/fields",
        "@molgpu/io",
        "@molgpu/geo",
        "@molgpu/timeline",
        "@molgpu/dynamics",
        "@molgpu/viewer",
      ],
      "every public package has a card in dependency order",
    );
    for (const link of await page.locator(".package-grid a").all()) {
      assertMatch(
        await link.getAttribute("href"),
        /^https:\/\/github\.com\/zachcp\/molgpu\/blob\/main\/packages\/[\w-]+\/README\.md$/,
        "package documentation links work from deployed pages",
      );
    }
    assertMatch(
      await page.getByRole("link", { name: "API", exact: true })
        .getAttribute("href"),
      /^https:\/\/github\.com\/zachcp\/molgpu\/blob\/main\/packages\/viewer\/README\.md$/,
    );
    const githubLink = page.getByRole("link", { name: "GitHub", exact: true });
    assertStrictEquals(
      await githubLink.getAttribute("href"),
      "https://github.com/zachcp/molgpu",
    );
    await page.setViewportSize({ width: 320, height: 720 });
    assert(
      await githubLink.isVisible(),
      "the repository link remains visible on a narrow viewport",
    );
    assert(
      await githubLink.evaluate((link) =>
        link.getBoundingClientRect().right <= globalThis.innerWidth
      ),
      "the repository link stays inside the viewport",
    );
    await page.setViewportSize({ width: 960, height: 720 });

    const nav = page.getByRole("navigation", { name: "Primary navigation" });
    const experimentsLink = nav.getByRole("link", { name: "Experiments" });
    for (
      const link of [
        experimentsLink,
        page.getByRole("link", { name: "Explore experiments" }),
      ]
    ) {
      await link.click();
      await page.waitForURL("**/#experiments");
      await page.getByRole("heading", { name: "Experiments", level: 1 })
        .waitFor();
      assertEquals(await experimentsLink.getAttribute("aria-current"), "page");
      await nav.getByRole("link", { name: "Overview" }).click();
      await page.waitForSelector("#hero-title");
    }

    // Local data for examples and bundler-free pages is served from /data/
    // and its structure files stay byte-identical to the io fixtures.
    const manifest =
      await (await fetch("http://127.0.0.1:5190/data/manifest.json"))
        .json();
    for (const { file, kind } of manifest.files) {
      const served = await fetch(`http://127.0.0.1:5190/data/${file}`);
      assert(served.ok, `${file} is served`);
      const bytes = new Uint8Array(await served.arrayBuffer());
      assert(bytes.length > 0, `${file} is not empty`);
      if (kind === "structure" || file.endsWith(".pqr")) {
        const fixture = await Deno.readFile(
          fromFileUrl(
            new URL(`../../packages/io/test/fixtures/${file}`, import.meta.url),
          ),
        );
        assertEquals(bytes, fixture, `${file} matches its io fixture`);
      }
    }

    /** WebGPU device acquisition per demo route, in ms (flake evidence). */
    const deviceMs = {};
    for (const { id, title, fixture } of demos) {
      if (
        Deno.env.get("MOLGPU_SITE_DEMO") &&
        Deno.env.get("MOLGPU_SITE_DEMO") !== id
      ) continue;
      route = `#demos/${id}`;
      await page.goto(`http://127.0.0.1:5190/#demos/${id}`);
      await page.waitForSelector(`#molecule-canvas[data-demo="${id}"]`);
      assertStrictEquals(
        (await page.locator("#demo-title").textContent())?.trim(),
        title,
      );
      // The panel shows the example file that runs (0z3.2), not a copy.
      const source = await page.locator(`[data-demo-source="${id}"] pre`)
        .textContent();
      assertStringIncludes(source ?? "", `export const ${id}Scene`);
      assertStringIncludes(source ?? "", "@molgpu/viewer");
      const host = page.locator("#molecule-canvas");
      assertStrictEquals(await host.getAttribute("data-fixture"), fixture);
      assert(Number(await host.getAttribute("data-atom-count")) > 0);
      assert(Number(await host.getAttribute("data-residue-count")) > 0);
      assertStrictEquals(
        await page.locator("[data-webgpu-error]").count(),
        1,
        "each route keeps a status region for WebGPU errors",
      );
      // Each demo mounts a fresh WebGPU root; wait for its device (or its
      // reported failure) instead of a timer, and keep the timing as evidence.
      const gpu = await waitForWebGpu(page);
      deviceMs[id] = gpu.ms;
      assertStrictEquals(
        await page.locator("[data-webgpu-error]").textContent(),
        "",
        "successful mounting clears the loading status",
      );
      await waitForVisibleCanvas(page);
      if (id === demos[0].id) {
        // Save PNG downloads the presented frame at canvas pixel size.
        const [download] = await Promise.all([
          page.waitForEvent("download"),
          page.getByRole("button", { name: "Save PNG" }).click(),
        ]);
        assertStrictEquals(download.suggestedFilename(), `molgpu-${id}.png`);
        await page.waitForSelector('#molecule-canvas[data-capture="done"]');
        const size = await page.evaluate(() => {
          const canvas = document.querySelector("#molecule-canvas canvas");
          return `${canvas.width}x${canvas.height}`;
        });
        assertStrictEquals(await host.getAttribute("data-capture-size"), size);
        const png = await Deno.readFile(await download.path());
        assertEquals(
          [...png.subarray(0, 8)],
          [137, 80, 78, 71, 13, 10, 26, 10],
          "the download is a PNG",
        );
        const lit = await page.evaluate(async (bytes) => {
          const bitmap = await createImageBitmap(
            new Blob([new Uint8Array(bytes)], { type: "image/png" }),
          );
          const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
          const context = canvas.getContext("2d");
          context.drawImage(bitmap, 0, 0);
          const { data } = context.getImageData(
            0,
            0,
            bitmap.width,
            bitmap.height,
          );
          bitmap.close();
          let count = 0;
          for (let i = 0; i < data.length; i += 4) {
            if (data[i] + data[i + 1] + data[i + 2] > 120) count++;
          }
          return count;
        }, [...png]);
        assert(lit > 0, "the saved PNG contains the rendered molecule");
      }
      await host.hover();
      const orbitBox = await host.boundingBox();
      await page.mouse.down();
      await page.mouse.move(
        orbitBox.x + orbitBox.width / 2 + 40,
        orbitBox.y + orbitBox.height / 2 + 20,
        { steps: 4 },
      );
      await page.mouse.up();
      assertStrictEquals(
        await host.getAttribute("data-orbit"),
        "dragging",
        "dragging updates the shared orbit controller",
      );
      // Page scrolling is applied asynchronously, so check the cause directly:
      // after use.gpu's canvas listener (registered first; the orbit controls
      // also stop propagation), the wheel event must be default-prevented.
      await page.evaluate(() => {
        document.querySelector("#molecule-canvas canvas").addEventListener(
          "wheel",
          (event) => {
            globalThis.__wheelPrevented = event.defaultPrevented;
          },
          { once: true },
        );
      });
      await page.mouse.wheel(0, 120);
      await page.waitForFunction(() =>
        document.querySelector("#molecule-canvas")?.dataset.orbit === "zooming"
      );
      assertStrictEquals(
        await page.evaluate(() => globalThis.__wheelPrevented),
        true,
        "zooming the canvas prevents the page from scrolling",
      );
      const dataIs = (key, value) =>
        page.waitForFunction(
          ([k, v]) =>
            document.querySelector("#molecule-canvas")?.dataset[k] === v,
          [key, value],
          { timeout: 30000 },
        );
      const scrubTo = (seconds) =>
        page.getByLabel("Timeline time in seconds").fill(String(seconds));
      if (id === "compose") {
        // Compose starts with the backbone tube alone.
        assertStrictEquals(await host.getAttribute("data-layers"), "tube");
        await page.getByLabel("Tube", { exact: true }).uncheck();
        await page.getByLabel("Cartoon").check();
        await dataIs("layers", "cartoon");
        await waitForVisibleCanvas(page);
        assert(
          Number(await host.getAttribute("data-bond-count")) > 0,
          "the imported structure yields a bond topology for sticks",
        );
        // Cartoon only: the Mol* secondary-structure palette shows.
        const pixels = await cartoonPixels(page);
        console.log("cartoon pixels", JSON.stringify(pixels));
        assert(
          pixels.lit > pixels.area * 0.01,
          `the cartoon covers the frame: ${JSON.stringify(pixels)}`,
        );
        for (const kind of ["helix", "sheet", "coil"]) {
          assert(
            pixels[kind] > pixels.lit * 0.05,
            `${kind} is visible in its secondary-structure colour: ${
              JSON.stringify(pixels)
            }`,
          );
        }
        assert(
          pixels.helixShaded > 0.15,
          `helix faces are shaded, not flat: ${JSON.stringify(pixels)}`,
        );
        await page.getByLabel("Ball and stick").check();
        await page.getByLabel("Glass surface").check();
        await dataIs("layers", "cartoon,sticks,surface");
        await page.getByLabel("Cartoon").uncheck();
        await dataIs("layers", "sticks,surface");

        // The layer list stays in its column: with wide fonts it once ran
        // under the canvas, which then intercepted the checkbox clicks.
        const fieldset = await page.locator("fieldset.timeline-control")
          .boundingBox();
        const canvasBox = await page.locator("#molecule-canvas").boundingBox();
        assert(
          fieldset.x + fieldset.width <= canvasBox.x + 1 ||
            fieldset.y + fieldset.height <= canvasBox.y + 1,
          `layer controls overlap the canvas: ${
            JSON.stringify([fieldset, canvasBox])
          }`,
        );
        // Measure alone: click lit pixels (atoms or bonds) until four atoms
        // are picked; each reported value matches the 1CRN coordinates.
        for (
          const label of ["Ball and stick", "Glass surface"]
        ) {
          await page.getByLabel(label).uncheck();
        }
        await page.getByLabel("Measure (click atoms)").check();
        await dataIs("layers", "measure");
        await waitForVisibleCanvas(page);
        const targets = await page.evaluate(async () => {
          const canvas = document.querySelector("#molecule-canvas canvas");
          const bitmap = await createImageBitmap(
            await new Promise((resolve) => canvas.toBlob(resolve)),
          );
          const snapshot = new OffscreenCanvas(bitmap.width, bitmap.height);
          const context = snapshot.getContext("2d");
          context.drawImage(bitmap, 0, 0);
          const { data } = context.getImageData(
            0,
            0,
            bitmap.width,
            bitmap.height,
          );
          const rect = canvas.getBoundingClientRect();
          const points = [];
          for (let y = 0; y < bitmap.height; y += 9) {
            for (let x = 0; x < bitmap.width; x += 9) {
              const i = 4 * (y * bitmap.width + x);
              if (data[i] + data[i + 1] + data[i + 2] > 300) {
                points.push([
                  rect.left + x * rect.width / bitmap.width,
                  rect.top + y * rect.height / bitmap.height,
                ]);
              }
            }
          }
          bitmap.close();
          return points;
        });
        assert(targets.length > 20, "atoms are drawn for picking");
        const rows = () =>
          page.evaluate(() =>
            document.querySelector("#molecule-canvas").dataset.measureRows ?? ""
          );
        const step = Math.max(1, Math.floor(targets.length / 97));
        const seen = [];
        for (let k = 0; k < targets.length && seen.length < 4; k += step) {
          const before = await rows();
          await page.mouse.click(targets[k][0], targets[k][1]);
          for (let t = 0; t < 10 && (await rows()) === before; t++) {
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          const now = (await rows()).split(",").filter(Boolean).map(Number);
          if (now.length !== seen.length) {
            seen.splice(0, seen.length, ...now);
            const kind = await host.getAttribute("data-measure-kind");
            const value = Number(await host.getAttribute("data-measure-value"));
            const P = crambin.positions;
            const at = (row) => [0, 1, 2].map((c) => P[3 * row + c]);
            if (seen.length === 2) {
              const [a, b] = seen.map(at);
              assertStrictEquals(kind, "distance");
              assertAlmostEquals(
                value,
                Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]),
                1e-4,
              );
            }
            if (seen.length === 4) {
              assertStrictEquals(kind, "dihedral");
              assertAlmostEquals(value, dihedralAngle(P, ...seen), 1e-3);
            }
          }
        }
        assertEquals(seen.length, 4, "four clicks landed on atoms");
        assertMatch(
          await page.locator("[data-measure-readout]").innerText(),
          /dihedral: -?\d+\.\d°/,
        );
        await page.getByRole("button", { name: "Clear" }).click();
        await dataIs("measureRows", "");

        // Figure mode: ground plane, SSAO and a shadow-mapped key light. It
        // and orbiting are pass, light and camera changes: no molecular
        // geometry build, gather, allocation or upload.
        await page.getByLabel("Measure (click atoms)").uncheck();
        await page.getByLabel("Cartoon").check();
        await dataIs("layers", "cartoon");
        await waitForVisibleCanvas(page);
        await page.evaluate(async (url) => {
          const counters = await import(url);
          counters.enableInstrumentation();
          counters.resetCounters();
          globalThis.__figureCounters = counters;
        }, `/@fs${instrumentationPath}`);
        await page.getByLabel("Figure mode").check();
        await dataIs("figure", "shadows");
        await waitForVisibleCanvas(page);
        const canvasBounds = await page.locator("#molecule-canvas canvas")
          .boundingBox();
        await page.mouse.move(
          canvasBounds.x + canvasBounds.width / 2,
          canvasBounds.y + canvasBounds.height / 2,
        );
        await page.mouse.down();
        await page.mouse.move(
          canvasBounds.x + canvasBounds.width / 2 + 60,
          canvasBounds.y + canvasBounds.height / 2,
          { steps: 6 },
        );
        await page.mouse.up();
        await dataIs("orbit", "dragging");
        const figureWork = await page.evaluate(() => {
          const counters = globalThis.__figureCounters;
          const s = counters.snapshotCounters();
          counters.disableInstrumentation();
          return {
            geometryBuilds: s.geometryBuilds,
            gathers: s.gathers,
            allocations: s.allocations,
            uploadBytes: s.uploadBytes,
          };
        });
        assertEquals(
          figureWork,
          { geometryBuilds: 0, gathers: 0, allocations: 0, uploadBytes: 0 },
          "figure mode and orbiting rebuild and upload nothing",
        );

        // Shadow probe (molgpu-sept-jcc). A representation casts iff it draws
        // into use.gpu's depth-only shadow-map pass (labelled "<ShadowPass>
        // Atlas #n" in workbench 0.20.0). Wrapping beginRenderPass records
        // the draws in the last such pass; the ground plane is one of them.
        await page.evaluate(() => {
          const begin = GPUCommandEncoder.prototype.beginRenderPass;
          GPUCommandEncoder.prototype.beginRenderPass = function (descriptor) {
            const pass = begin.call(this, descriptor);
            if (!descriptor.label?.startsWith("<ShadowPass>")) return pass;
            let draws = 0;
            for (const name of ["draw", "drawIndexed", "drawIndirect"]) {
              const call = pass[name].bind(pass);
              pass[name] = (...args) => {
                draws++;
                return call(...args);
              };
            }
            const end = pass.end.bind(pass);
            pass.end = () => {
              globalThis.__shadowDraws = draws;
              globalThis.__shadowPasses = (globalThis.__shadowPasses ?? 0) + 1;
              return end();
            };
            return pass;
          };
        });
        const frameHash = () =>
          page.evaluate(async () => {
            const canvas = document.querySelector("#molecule-canvas canvas");
            const bitmap = await createImageBitmap(
              await new Promise((resolve) => canvas.toBlob(resolve)),
            );
            const snapshot = new OffscreenCanvas(bitmap.width, bitmap.height);
            const context = snapshot.getContext("2d");
            context.drawImage(bitmap, 0, 0);
            const { data } = context.getImageData(
              0,
              0,
              bitmap.width,
              bitmap.height,
            );
            bitmap.close();
            let hash = 0;
            for (let i = 0; i < data.length; i += 4) {
              hash = (hash * 31 + data[i] + data[i + 1] + data[i + 2]) | 0;
            }
            return hash;
          });
        // The displayed frame differs from `before` (the new layer drew) and
        // is unchanged across two captures; its shadow pass is the last one.
        const drawnFrame = async (before) => {
          let previous = before;
          for (const start = Date.now(); Date.now() - start < 60000;) {
            const hash = await frameHash();
            if (hash !== before && hash === previous) return hash;
            previous = hash;
            await new Promise((resolve) => setTimeout(resolve, 250));
          }
          throw new Error("the new layer did not draw within 60 s");
        };
        const shadowProbe = {};
        // Cartoon alone is already showing, so it goes last: every step must
        // change the drawn layer, or no new frame is rendered on demand.
        const probeLayers = [
          ["tube", "Tube"],
          ["sticks", "Ball and stick"],
          ["spacefill", "Spacefill"],
          ["surface", "Glass surface"],
          ["cartoon", "Cartoon"],
        ];
        let frame = await frameHash();
        for (const [layer, label] of probeLayers) {
          for (const [other, otherLabel] of probeLayers) {
            if (other !== layer) await page.getByLabel(otherLabel).uncheck();
          }
          await page.getByLabel(label).check();
          await dataIs("layers", layer);
          frame = await drawnFrame(frame);
          // Draws beyond the ground plane's one are the layer's. A shadow
          // pipeline variant compiles after the colour draw lands, so allow
          // it 10 s (software GPU); a layer that never registers a shadow draw stays at 0.
          const shadowDraws = () =>
            page.evaluate(() => globalThis.__shadowDraws - 1);
          let casts = await shadowDraws();
          for (
            const start = Date.now();
            casts < 1 && Date.now() - start < 10000;
          ) {
            await new Promise((resolve) => setTimeout(resolve, 100));
            casts = await shadowDraws();
          }
          shadowProbe[layer] = casts;
          frame = await frameHash();
        }
        console.log(
          "shadow probe (draws in shadow pass)",
          JSON.stringify(shadowProbe),
        );
        assertEquals(
          shadowProbe,
          { cartoon: 1, tube: 1, sticks: 1, spacefill: 0, surface: 0 },
          "cartoon, opted-in tube and bond sticks cast; atom billboards and transparent surfaces do not",
        );
        await page.getByLabel("Figure mode").uncheck();
        await dataIs("figure", "");
      }
      if (id === "select") {
        // Select starts with sulfur atoms coloured by element.
        assertStrictEquals(
          await page.getByLabel("Selection query").inputValue(),
          "sulfur",
        );
        assertStrictEquals(
          await page.getByLabel("Color field").inputValue(),
          "element",
        );
        const sulfur = Array.from(crambin.topology.atoms.element).filter((e) =>
          e === 16
        ).length;
        await dataIs("selectedCount", String(sulfur));
        await page.getByLabel("Selection query").selectOption("cysteine");
        await dataIs("selectedCount", "36");
        await page.getByLabel("Selection query").selectOption("all");
        await dataIs("selectedCount", String(crambin.topology.atoms.count));
        await page.getByLabel("Selection query").selectOption("site");
        await dataIs("selectedCount", "212");
        await page.getByLabel("Color field").selectOption("charge");
        assertStrictEquals(
          await host.getAttribute("data-charge-provenance"),
          "imported:pqr",
        );
        // Crambin is neutral; applyPqr's hydrogen folding keeps the total.
        const net = Number(await host.getAttribute("data-net-charge"));
        assert(Math.abs(net) < 1e-3, `net charge ${net}`);

        // Example structures (0z3.3): each has its own site preset, and those
        // without shipped charges fall back to element colour.
        for (
          const [structure, atoms, siteAtoms] of [
            ["1tqn", "3999", "191"],
            ["1a4y", "8939", "206"],
            ["1c3w", "2073", "383"],
          ]
        ) {
          await page.getByLabel("Example structure").selectOption(structure);
          await dataIs("fixture", structure);
          await dataIs("atomCount", atoms);
          await dataIs("selectedCount", siteAtoms);
          if (structure === "1c3w") {
            // The membrane preset holds every lipid and squalene atom.
            const { atoms: rows, residues } = bacteriorhodopsin.topology;
            let lipid = 0;
            for (let i = 0; i < rows.count; i++) {
              if (["LI1", "SQU"].includes(residues.comp[rows.residue[i]])) {
                lipid++;
              }
            }
            const selected = Number(
              await host.getAttribute("data-selected-count"),
            );
            assert(
              lipid > 100 && selected > lipid,
              `1C3W preset covers its ${lipid} lipid atoms and the retinal pocket (${selected})`,
            );
            await page.getByLabel("Selection query").selectOption("cysteine");
            await dataIs("selectedCount", "0");
            await page.getByLabel("Selection query").selectOption("site");
            await dataIs("selectedCount", siteAtoms);
          }
          assertStrictEquals(
            await page.getByLabel("Color field").inputValue(),
            "element",
            `${structure} has no shipped charges`,
          );
          assertStrictEquals(await host.getAttribute("data-net-charge"), "");
          await waitForWebGpu(page);
          // Loading text clears only once the new structure has mounted.
          await page.waitForFunction(
            () =>
              document.querySelector("[data-webgpu-error]")?.textContent === "",
            null,
            { timeout: 30000 },
          );
        }
        await page.getByLabel("Example structure").selectOption("1crn");
        await dataIs("fixture", "1crn");
        await dataIs("chargeProvenance", "imported:pqr");

        // Click-to-focus: picking an atom eases the orbit target and radius
        // to its residue through a camera curve, uploading nothing.
        await page.getByLabel("Click to focus").check();
        await waitForVisibleCanvas(page);
        const wideRadius = Number(await host.getAttribute("data-focus-radius"));
        await page.evaluate(async (url) => {
          const counters = await import(url);
          counters.enableInstrumentation();
          counters.resetCounters();
          globalThis.__focusCounters = counters;
        }, `/@fs${instrumentationPath}`);
        const atomPoint = await page.evaluate(async () => {
          const canvas = document.querySelector("#molecule-canvas canvas");
          const bitmap = await createImageBitmap(
            await new Promise((resolve) => canvas.toBlob(resolve)),
          );
          const snapshot = new OffscreenCanvas(bitmap.width, bitmap.height);
          const context = snapshot.getContext("2d");
          context.drawImage(bitmap, 0, 0);
          const { data, width, height } = context.getImageData(
            0,
            0,
            bitmap.width,
            bitmap.height,
          );
          bitmap.close();
          const rect = canvas.getBoundingClientRect();
          // The brightest pixel near the centre is a highlighted atom.
          let best = null, brightest = 0;
          for (let y = Math.floor(height * 0.3); y < height * 0.7; y += 2) {
            for (let x = Math.floor(width * 0.3); x < width * 0.7; x += 2) {
              const i = 4 * (y * width + x);
              const sum = data[i] + data[i + 1] + data[i + 2];
              if (sum > brightest) [best, brightest] = [[x, y], sum];
            }
          }
          return [
            rect.left + best[0] * rect.width / width,
            rect.top + best[1] * rect.height / height,
          ];
        });
        await page.mouse.click(atomPoint[0], atomPoint[1]);
        await page.waitForFunction(
          () => document.querySelector("#molecule-canvas")?.dataset.focusRow,
          null,
          { timeout: 30000 },
        );
        await dataIs("focusDone", "true");
        const row = Number(await host.getAttribute("data-focus-row"));
        const residue = crambin.topology.atoms.residue[row];
        const focusRadius = Number(
          await host.getAttribute("data-focus-radius"),
        );
        const target = (await host.getAttribute("data-focus-target"))
          .split(",").map(Number);
        // The residue's atom bounding box, from the fixture independently.
        const lo = [Infinity, Infinity, Infinity];
        const hi = [-Infinity, -Infinity, -Infinity];
        crambin.topology.atoms.residue.forEach((r, i) => {
          if (r !== residue) return;
          for (let k = 0; k < 3; k++) {
            const v = crambin.positions[3 * i + k];
            lo[k] = Math.min(lo[k], v);
            hi[k] = Math.max(hi[k], v);
          }
        });
        const offset = Math.hypot(
          ...target.map((v, k) => v - (lo[k] + hi[k]) / 2),
        );
        console.log(
          "focus",
          row,
          residue,
          wideRadius,
          "->",
          focusRadius,
          offset,
        );
        assert(
          focusRadius < wideRadius * 0.8 && offset < 1.5,
          `the camera centres residue ${residue} (radius ${wideRadius} -> ${focusRadius}, target ${offset} Å off)`,
        );
        const focusWork = await page.evaluate(() => {
          const counters = globalThis.__focusCounters;
          const s = counters.snapshotCounters();
          counters.disableInstrumentation();
          return {
            geometryBuilds: s.geometryBuilds,
            gathers: s.gathers,
            allocations: s.allocations,
            uploadBytes: s.uploadBytes,
          };
        });
        assertEquals(
          focusWork,
          { geometryBuilds: 0, gathers: 0, allocations: 0, uploadBytes: 0 },
          "a focus move is camera-only",
        );
        await page.getByLabel("Click to focus").uncheck();
        await dataIs("focusRow", "");
      }
      if (id === "surface") {
        assertStrictEquals(
          await page.getByLabel("Surface style").inputValue(),
          "opaque",
        );
        // The opaque neutral surface hides every atom; clipping its near
        // half reveals element-coloured ball-and-stick (red oxygens).
        const redPixels = () =>
          page.evaluate(async () => {
            const canvas = document.querySelector("#molecule-canvas canvas");
            const bitmap = await createImageBitmap(
              await new Promise((resolve) => canvas.toBlob(resolve)),
            );
            const snapshot = new OffscreenCanvas(bitmap.width, bitmap.height);
            const context = snapshot.getContext("2d");
            context.drawImage(bitmap, 0, 0);
            const { data } = context.getImageData(
              0,
              0,
              bitmap.width,
              bitmap.height,
            );
            bitmap.close();
            let red = 0;
            for (let i = 0; i < data.length; i += 4) {
              if (
                data[i] > 120 && data[i] > 2 * data[i + 1] &&
                data[i] > 2 * data[i + 2]
              ) red++;
            }
            return red;
          });
        // The default is the solvent-accessible surface.
        assertStrictEquals(
          await host.getAttribute("data-surface-kind"),
          "accessible",
        );
        await waitForVisibleCanvas(page);
        const before = await redPixels();
        await page.getByLabel("Clip front").fill("0.55");
        await dataIs("clip", "0.55,1");
        // Poll from Deno: Playwright treats an async predicate's promise as
        // truthy, so waitForFunction would not wait for the pixels.
        let after = before;
        for (const start = Date.now(); Date.now() - start < 30000;) {
          after = await redPixels();
          if (after > before + 20) break;
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        console.log("clip red pixels", before, after);
        assert(
          after > before + 20,
          `clipping reveals the atoms inside (${before} -> ${after})`,
        );
        // The back handle cuts the far side on the same slider: through a thin
        // slab the background shows where the far half of the surface was.
        const backgroundPixels = () =>
          page.evaluate(async () => {
            const canvas = document.querySelector("#molecule-canvas canvas");
            const bitmap = await createImageBitmap(
              await new Promise((resolve) => canvas.toBlob(resolve)),
            );
            const snapshot = new OffscreenCanvas(bitmap.width, bitmap.height);
            const context = snapshot.getContext("2d");
            context.drawImage(bitmap, 0, 0);
            const { data } = context.getImageData(
              0,
              0,
              bitmap.width,
              bitmap.height,
            );
            bitmap.close();
            const [r, g, b] = data;
            let background = 0;
            for (let i = 0; i < data.length; i += 4) {
              if (
                Math.abs(data[i] - r) + Math.abs(data[i + 1] - g) +
                    Math.abs(data[i + 2] - b) <= 6
              ) background++;
            }
            return background;
          });
        const open = await backgroundPixels();
        await page.getByLabel("Clip back").fill("0.6");
        await dataIs("clip", "0.55,0.6");
        let slab = open;
        for (const start = Date.now(); Date.now() - start < 30000;) {
          slab = await backgroundPixels();
          if (slab > open + 1000) break;
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        console.log("clip slab background pixels", open, slab);
        assert(
          slab > open + 1000,
          `the back cut removes the far side (${open} -> ${slab})`,
        );
        await page.getByLabel("Clip front").fill("0");
        await page.getByLabel("Clip back").fill("1");
        await dataIs("clip", "0,1");
        await page.getByLabel("Surface type").selectOption("excluded");
        await dataIs("surfaceKind", "excluded");
        await page.getByLabel("Surface type").selectOption("accessible");
        await dataIs("surfaceKind", "accessible");
        await page.getByLabel("Surface color field").selectOption("element");
        await page.getByLabel("Material model").selectOption("normal");
        assertStrictEquals(
          await page.getByLabel("Material model").inputValue(),
          "normal",
        );
        // Look controls are uniform or shader changes: the viewer's dev
        // counters (the same module instance the page runs) must show no SES
        // rebuild, gather, allocation or upload while they change.
        await page.evaluate(async (url) => {
          const counters = await import(url);
          counters.enableInstrumentation();
          counters.resetCounters();
          globalThis.__surfaceCounters = counters;
        }, `/@fs${instrumentationPath}`);
        // Pumice is a new mesh (finer grid, smaller probe). Its vertex
        // buffers upload together once the geometry job lands; wait for that
        // before counting, so the rebuild is not attributed to a look change.
        const meshUploaded = () =>
          page.waitForFunction(
            () => {
              const { detail } = globalThis.__surfaceCounters
                .snapshotCounters();
              return detail["geometryBuilds:surface:mesh"] >= 1 &&
                detail["allocations:indices"] >= 1;
            },
            null,
            { timeout: 30000, polling: 50 },
          );
        await page.getByLabel("Surface style").selectOption("pumice");
        assertStrictEquals(
          await page.getByLabel("Surface style").inputValue(),
          "pumice",
        );
        await dataIs("roughness", "1");
        await dataIs("bump", "0.6,1.2");
        await meshUploaded();
        await page.evaluate(() => globalThis.__surfaceCounters.resetCounters());
        const surfaceWork = () =>
          page.evaluate(() => {
            const s = globalThis.__surfaceCounters.snapshotCounters();
            return {
              geometryBuilds: s.geometryBuilds,
              gathers: s.gathers,
              allocations: s.allocations,
              uploadBytes: s.uploadBytes,
            };
          });
        const look = [
          ["Pumice bump amplitude", "1.2", "bump", "1.2,1.2"],
          ["Pumice bump scale", "2.2", "bump", "1.2,2.2"],
          ["Surface roughness", "0.6", "roughness", "0.6"],
          ["Environment preset", "park", "environment", "park"],
          ["Tone mapping", "aces", "tonemap", "aces"],
        ];
        for (const [label, value, key, expected] of look) {
          const control = page.getByLabel(label);
          if (await control.evaluate((el) => el.tagName === "SELECT")) {
            await control.selectOption(value);
          } else await control.fill(value);
          await dataIs(key, expected);
        }
        await waitForVisibleCanvas(page);
        assertEquals(
          await surfaceWork(),
          { geometryBuilds: 0, gathers: 0, allocations: 0, uploadBytes: 0 },
          "pumice bump, roughness, environment and tone map rebuild nothing",
        );
        await page.getByLabel("Surface style").selectOption("glass");
        await page.getByLabel("Material model").selectOption("matte");
        await dataIs("fresnel", "true");
        await meshUploaded();
        await page.evaluate(() => globalThis.__surfaceCounters.resetCounters());
        await page.getByLabel("Fresnel glass").uncheck();
        await dataIs("fresnel", "false");
        await page.getByLabel("Environment preset").selectOption("road");
        await dataIs("environment", "road");
        await page.getByLabel("Fresnel glass").check();
        await dataIs("fresnel", "true");
        await waitForVisibleCanvas(page);
        const work = await surfaceWork();
        await page.evaluate(() =>
          globalThis.__surfaceCounters.disableInstrumentation()
        );
        assertEquals(
          work,
          { geometryBuilds: 0, gathers: 0, allocations: 0, uploadBytes: 0 },
          "glass Fresnel and environment toggles rebuild nothing",
        );
      }
      if (id === "motion") {
        const snapshotBudget = async (representation) => {
          await page.evaluate(async (url) => {
            const counters = await import(url);
            counters.enableInstrumentation();
            counters.resetCounters();
            globalThis.__snapshotCounters = counters;
          }, `/@fs${instrumentationPath}`);
          await page.getByLabel("Play looping playback").click();
          // Measure work over continuous animation; this interval is a rate
          // budget, not an assumption that a dispatch or readback completed.
          const elapsed = await page.evaluate(async () => {
            const start = performance.now();
            while (performance.now() - start < 1600) {
              await new Promise(requestAnimationFrame);
            }
            return performance.now() - start;
          });
          await page.getByLabel("Pause looping playback").click();
          // A slower GPU can still be mapping the final copy when playback
          // pauses. Observe publication and consumption instead of assuming
          // that pausing completes asynchronous GPU work.
          await page.waitForFunction(
            (representation) => {
              const { detail } = globalThis.__snapshotCounters
                .snapshotCounters();
              return (detail["gathers:coords:snapshot:publish"] ?? 0) > 0 &&
                (detail[`geometryBuilds:${representation}:trace`] ?? 0) > 0;
            },
            representation,
            { timeout: 15_000 },
          );
          const work = await page.evaluate(() => {
            const counters = globalThis.__snapshotCounters;
            const { detail } = counters.snapshotCounters();
            counters.disableInstrumentation();
            return detail;
          });
          const limit = Math.ceil(elapsed / 1000 * 4) + 2;
          const builds = work[`geometryBuilds:${representation}:trace`] ?? 0;
          const copies = work["gathers:coords:snapshot:dispatch"] ?? 0;
          assert(builds > 0, `${representation} follows moving snapshots`);
          assert(
            builds <= limit && copies <= limit,
            `${representation} respects 4 Hz: ${
              JSON.stringify({ elapsed, builds, copies, limit })
            }`,
          );
          assertEquals(
            work["allocations:coords:snapshot"] ?? 0,
            0,
            "new coordinate generations reuse the readback staging buffers",
          );
          console.log(
            "snapshot playback budget",
            representation,
            JSON.stringify({ elapsed, builds, copies, limit }),
          );
        };
        assertStrictEquals(
          await host.getAttribute("data-motion"),
          "trajectory",
        );
        assertStrictEquals(
          await page.getByLabel("Trajectory representation").inputValue(),
          "ball-and-stick",
          "the trajectory opens as element-coloured ball and stick",
        );
        await page.getByLabel("Trajectory representation").selectOption(
          "tube",
        );
        // <Ramachandran> inset: 1CRN's 44 residues with both torsions, drawn
        // only in the bottom-right corner of the canvas.
        await dataIs("ramaCount", "44");
        const insetFirst = await host.getAttribute("data-rama-first");
        const cornerLight = () =>
          page.evaluate(async () => {
            const canvas = document.querySelector("#molecule-canvas canvas");
            const bitmap = await createImageBitmap(
              await new Promise((resolve) => canvas.toBlob(resolve)),
            );
            const snapshot = new OffscreenCanvas(bitmap.width, bitmap.height);
            const context = snapshot.getContext("2d");
            context.drawImage(bitmap, 0, 0);
            const scale = bitmap.width / canvas.getBoundingClientRect().width;
            const box = Math.round(216 * scale), gap = Math.round(16 * scale);
            const lit = (x0, y0) => {
              const { data } = context.getImageData(
                x0,
                y0,
                box - gap,
                box - gap,
              );
              let count = 0;
              for (let i = 0; i < data.length; i += 4) {
                if (data[i] + data[i + 1] + data[i + 2] > 300) count++;
              }
              return count;
            };
            const result = {
              inset: lit(bitmap.width - box, bitmap.height - box),
              opposite: lit(gap, gap),
            };
            bitmap.close();
            return result;
          });
        const corners = await cornerLight();
        console.log("ramachandran inset", JSON.stringify(corners));
        assert(
          corners.inset > 200 && corners.opposite === 0,
          `the inset draws in its corner only: ${JSON.stringify(corners)}`,
        );
        // The inset is a toggle.
        await page.getByLabel("Ramachandran plot").uncheck();
        await dataIs("rama", "false");
        let hidden = corners;
        for (const start = Date.now(); Date.now() - start < 30000;) {
          hidden = await cornerLight();
          if (hidden.inset < corners.inset * 0.3) break;
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        assert(
          hidden.inset < corners.inset * 0.3,
          `turning the plot off removes the inset: ${JSON.stringify(hidden)}`,
        );
        await page.getByLabel("Ramachandran plot").check();
        await dataIs("rama", "true");
        // Scrubbing seeks: frames stream in and the displayed frame follows
        // the looping curve: 59 frame steps over 4 s (2 s → frame 29.5).
        for (
          const [seconds, frame] of [[2, 29.5], [3.5, 51.625], [0.5, 7.375]]
        ) {
          await scrubTo(seconds);
          await page.waitForFunction(
            (want) =>
              Math.abs(
                Number(
                  document.querySelector("#molecule-canvas")?.dataset.frame,
                ) - want,
              ) < 1e-3,
            frame,
            { timeout: 15000 },
          );
        }
        // The inset is live: trajectory frames move its points.
        await page.waitForFunction(
          (first) =>
            document.querySelector("#molecule-canvas")?.dataset.ramaFirst !==
              first,
          insetFirst,
          { timeout: 15000 },
        );
        await snapshotBudget("tube");
        await scrubTo(0.5);
        await page.getByLabel("Trajectory representation").selectOption(
          "ball-and-stick",
        );
        assertStrictEquals(
          await page.getByLabel("Timeline time in seconds").inputValue(),
          "0.5",
          "switching representation preserves trajectory time",
        );
        // Flicker regression (molgpu-sept-icj.7): each new trajectory frame
        // must keep live consumers drawn. Per-generation readiness hid them
        // for a render, so ball-and-stick dropped its bonds and re-created
        // their buffers on every frame.
        await waitForVisibleCanvas(page);
        await page.evaluate(async (url) => {
          const counters = await import(url);
          counters.enableInstrumentation();
          counters.resetCounters();
          globalThis.__playCounters = counters;
        }, `/@fs${instrumentationPath}`);
        for (
          const [seconds, frame] of [[1, 14.75], [1.25, 18.438], [1.5, 22.125]]
        ) {
          await scrubTo(seconds);
          await page.waitForFunction(
            (want) =>
              Math.abs(
                Number(
                  document.querySelector("#molecule-canvas")?.dataset.frame,
                ) - want,
              ) < 1e-2,
            frame,
            { timeout: 15000 },
          );
        }
        const playWork = await page.evaluate(() => {
          const counters = globalThis.__playCounters;
          const { detail } = counters.snapshotCounters();
          counters.disableInstrumentation();
          return {
            endpoints: detail["allocations:endpoints"] ?? 0,
            segments: detail["allocations:segments"] ?? 0,
            positions: detail["allocations:positions"] ?? 0,
          };
        });
        assertEquals(
          playWork,
          { endpoints: 0, segments: 0, positions: 0 },
          "new trajectory frames keep ball-and-stick drawn (no bond or atom rebuild)",
        );

        // Camera move: the scrub also moves the camera toward the cysteines.
        await page.getByLabel("Motion source").selectOption("camera");
        await dataIs("motion", "camera");
        await waitForWebGpu(page);
        const initialRadius = Number(
          await host.getAttribute("data-camera-radius"),
        );
        await scrubTo(2);
        await page.waitForFunction(
          (radius) =>
            Number(
              document.querySelector("#molecule-canvas")?.dataset.cameraRadius,
            ) < radius,
          initialRadius,
        );

        // GPU wobble: the coordinate provider chain mounts and renders.
        await page.getByLabel("Motion source").selectOption("wobble");
        await dataIs("motion", "wobble");
        await waitForWebGpu(page);
        await waitForVisibleCanvas(page);
        await scrubTo(2);
        assertMatch(
          await page.locator(".timeline-control output").first().textContent(),
          /2\.00 s/,
        );
        await snapshotBudget("ribbon");

        // Elastic network: the timeline sets the integrator step, a tug
        // perturbs the run and scrubbing back restores a checkpoint.
        await page.getByLabel("Motion source").selectOption("elastic");
        await dataIs("motion", "elastic");
        await waitForWebGpu(page);
        const stepIs = (step) =>
          page.waitForFunction(
            (want) =>
              document.querySelector("#molecule-canvas")?.dataset
                .elasticStep === String(want),
            step,
            { timeout: 20000 },
          );
        await scrubTo(1);
        await stepIs(500);
        const box = await host.boundingBox();
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.mouse.down({ button: "right" });
        await page.mouse.move(
          box.x + box.width / 2 + 60,
          box.y + box.height / 2 - 30,
          { steps: 4 },
        );
        await scrubTo(2);
        await stepIs(1000);
        await page.mouse.up({ button: "right" });
        assertStrictEquals(await host.getAttribute("data-tug"), "released");
        assertStrictEquals(
          await host.getAttribute("data-perturbed"),
          "true",
          "the tug perturbed the run",
        );
        await scrubTo(0.5);
        await stepIs(250);
      }
      if (id === "volume") {
        assertStrictEquals(await host.getAttribute("data-volume"), "density");
        await page.getByLabel("Slice position").fill("0.8");
        assertMatch(
          await page.locator('[data-output="slice"]').textContent(),
          /80%/,
        );
        await page.waitForFunction(() =>
          Number(
            document.querySelector("#molecule-canvas")?.dataset.sliceIndex,
          ) > 0
        );
        await page.getByLabel("Isosurface level in sigma").fill("1");
        assertMatch(
          await page.locator('[data-output="iso"]').textContent(),
          /1\.0 σ/,
        );
        await page.getByLabel("Volume source").selectOption("potential");
        await dataIs("volume", "potential");
        await page.locator("summary", { hasText: "Advanced" }).click();
        await page.getByLabel("Potential grid spacing").selectOption("1.5");
        await page.getByLabel("Field line seed spacing").selectOption("9");
        await page.getByLabel("Field line distance").selectOption("18");
        await page.waitForFunction(() => {
          const data = document.querySelector("#molecule-canvas")?.dataset;
          return data?.gridSpacing === "1.5" && data?.seedSpacing === "9" &&
            data?.lineDistance === "18";
        });
      }
      assertStrictEquals(
        await page.locator("#molecule-canvas canvas").count(),
        1,
        "re-rendering reuses one canvas instead of stacking new ones",
      );
    }

    // Hashes from the former 16-demo gallery land on the new demos with
    // the matching settings.
    for (
      const [old, id, key, value] of [
        ["ribbon", "compose", "layers", "cartoon"],
        ["efield", "volume", "volume", "potential"],
        ["dynamics", "motion", "motion", "elastic"],
        ["charge", "select", "selectedCount", null],
      ]
    ) {
      route = `legacy #demos/${old}`;
      await page.goto("about:blank");
      await page.goto(`http://127.0.0.1:5190/#demos/${old}`);
      await page.waitForSelector(`#molecule-canvas[data-demo="${id}"]`);
      if (value !== null) await dataIs0(page, key, value);
      assertStrictEquals(
        new URL(page.url()).hash,
        `#demos/${id}`,
        "legacy hashes are rewritten to the current id",
      );
    }
    console.log(`WebGPU device ms per demo: ${JSON.stringify(deviceMs)}`);
    route = "overview and back";
    await page.getByRole("link", { name: "Overview" }).click();
    await page.waitForSelector("#molecule-canvas", { state: "detached" });
    assertStrictEquals(
      await page.locator("canvas").count(),
      0,
      "leaving the demo page disposes its canvas root",
    );
    await page.getByRole("link", { name: "Demos" }).click();
    await page.waitForSelector('#molecule-canvas[data-demo="compose"]');
    await page.waitForSelector("#molecule-canvas canvas");
    assertStrictEquals(
      await page.locator("#molecule-canvas canvas").count(),
      1,
      "returning to demos creates one fresh viewer root",
    );
    route = "responsive gallery";
    const gallery = page.getByRole("navigation", { name: "Demo gallery" });
    assertEquals(await gallery.getByRole("link").count(), 5);
    assertEquals(
      await gallery.getByRole("link", { name: "Compose", exact: true })
        .getAttribute("aria-current"),
      "page",
    );
    for (const width of [320, 390, 720, 960]) {
      await page.setViewportSize({ width, height: 800 });
      assert(
        await page.evaluate(() =>
          document.documentElement.scrollWidth <= globalThis.innerWidth
        ),
        `gallery stays within the ${width}px viewport`,
      );
      if (width <= 720) {
        const stage = await page.locator(".demo-stage").boundingBox();
        const controls = await page.locator(".demo-copy").boundingBox();
        assert(
          stage.y + stage.height <= controls.y,
          "narrow layouts show the molecule before settings",
        );
      }
    }
    const source = page.locator('[data-demo-source="compose"]');
    await source.locator("summary").focus();
    await page.keyboard.press("Enter");
    assert(
      await source.locator("pre").isVisible(),
      "source opens from the keyboard",
    );
    route = "registered representation reveal";
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto("http://127.0.0.1:5190/#experiments/reveal");
    await page.waitForSelector('#experiment-canvas[data-webgpu="ready"]');
    // Sample the actual canvas (not the divider overlay). Endpoint renders
    // independently define the expected pixels on each side of the split.
    const sampleReveal = () =>
      page.evaluate(async () => {
        const canvas = document.querySelector("#experiment-canvas canvas");
        const bitmap = await createImageBitmap(
          await (await fetch(canvas.toDataURL())).blob(),
        );
        const copy = new OffscreenCanvas(100, 60);
        const context = copy.getContext("2d");
        context.drawImage(bitmap, 0, 0, 100, 60);
        bitmap.close();
        return Array.from(context.getImageData(0, 0, 100, 60).data);
      });
    const reveal = page.getByRole("slider", { name: "Representation reveal" });
    await reveal.focus();
    // Poll for molecular pixels: ready means mounted, not compiled shaders.
    let visible = false;
    for (let i = 0; i < 90 && !visible; i++) {
      visible = (await sampleReveal()).some((v, i) => i % 4 !== 3 && v > 100);
      if (!visible) await page.waitForTimeout(1000);
    }
    assert(visible, "reveal renders a molecule");
    await reveal.press("End");
    await page.waitForTimeout(500);
    const atoms = await sampleReveal();
    await reveal.press("Home");
    await page.waitForTimeout(500);
    const cartoon = await sampleReveal();
    assert(
      atoms.some((v, i) => Math.abs(v - cartoon[i]) > 30),
      "the two styles differ",
    );
    await page.evaluate(async (url) => {
      const counters = await import(url);
      counters.enableInstrumentation();
      counters.resetCounters();
      globalThis.__revealCounters = counters;
    }, `/@fs${instrumentationPath}`);
    for (let i = 0; i < 17; i++) await reveal.press("ArrowRight");
    assertEquals(await reveal.getAttribute("aria-valuenow"), "34");
    await page.waitForTimeout(500);
    const mixed = await sampleReveal();
    let wrong = 0;
    for (let i = 0; i < mixed.length; i++) {
      const x = Math.floor(i / 4) % 100;
      if (x >= 32 && x <= 36) continue; // Ignore resampling at the boundary.
      const expected = x < 34 ? atoms[i] : cartoon[i];
      if (Math.abs(mixed[i] - expected) > 2) wrong++;
    }
    assertEquals(
      wrong,
      0,
      "split pixels match the registered full-frame views",
    );
    const handleBox = await reveal.boundingBox();
    const stageBox = await page.locator("#experiment-canvas").boundingBox();
    await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + 70);
    await page.mouse.down();
    await page.mouse.move(
      stageBox.x + stageBox.width * 0.62,
      handleBox.y + 70,
      {
        steps: 3,
      },
    );
    await page.mouse.up();
    assertAlmostEquals(
      Number(await reveal.getAttribute("aria-valuenow")),
      62,
      0.1,
    );
    const revealWork = await page.evaluate(() => {
      const counters = globalThis.__revealCounters;
      const result = counters.snapshotCounters();
      counters.disableInstrumentation();
      return result;
    });
    assertEquals(
      revealWork.geometryBuilds,
      0,
      "divider does not rebuild geometry",
    );
    assertEquals(
      revealWork.uploadBytes,
      0,
      "divider does not upload molecular data",
    );
    const beforeOrbit = await sampleReveal();
    await page.mouse.move(stageBox.x + stageBox.width * 0.8, stageBox.y + 200);
    await page.mouse.down();
    await page.mouse.move(
      stageBox.x + stageBox.width * 0.95,
      stageBox.y + 240,
      {
        steps: 3,
      },
    );
    await page.mouse.up();
    await page.waitForTimeout(500);
    const afterOrbit = await sampleReveal();
    assert(
      beforeOrbit.some((v, i) => Math.abs(v - afterOrbit[i]) > 30),
      "canvas drag orbits the shared camera",
    );
    await page.setViewportSize({ width: 390, height: 844 });
    assert(
      await page.evaluate(() =>
        document.documentElement.scrollWidth <= innerWidth
      ),
      "reveal stays within a narrow viewport",
    );
    await page.getByRole("main").getByRole("link", { name: "Experiments" })
      .click();
    await page.waitForSelector(".experiment-list");
    assertEquals(await page.locator("#experiment-canvas canvas").count(), 0);
    route = "pluckable backbone";
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto("http://127.0.0.1:5190/#experiments/pluck");
    await page.waitForSelector('#experiment-canvas[data-webgpu="ready"]');
    // Capture the compositor: an idle WebGPU swapchain's drawing buffer may
    // already be cleared. Mask the DOM controls, so only molecular pixels count.
    const stringScreenshot = async () =>
      Array.from(
        await page.locator("#experiment-canvas canvas").screenshot({
          mask: [page.locator(".pluck-panel")],
          maskColor: "#000000",
        }),
      );
    const stringPixels = async () =>
      page.evaluate(async (bytes) => {
        const bitmap = await createImageBitmap(
          new Blob([new Uint8Array(bytes)], { type: "image/png" }),
        );
        const copy = new OffscreenCanvas(200, 120);
        const context = copy.getContext("2d");
        context.imageSmoothingEnabled = false;
        context.drawImage(bitmap, 0, 0, 200, 120);
        bitmap.close();
        return Array.from(context.getImageData(0, 0, 200, 120).data);
      }, await stringScreenshot());
    let stringVisible = false;
    for (let i = 0; i < 90 && !stringVisible; i++) {
      stringVisible = (await stringPixels()).some((v, i) =>
        i % 4 === 1 && v > 170
      );
      if (!stringVisible) await page.waitForTimeout(1000);
    }
    assert(stringVisible, "string renders a molecular backbone");
    const restingString = await stringPixels();
    const pluckResidue = page.getByRole("combobox", { name: "Pluck residue" });
    assertEquals(await pluckResidue.locator("option").count(), 44);
    // Release away from the centre to exercise an asymmetric wave.
    await pluckResidue.selectOption("0:7");
    const pluckButton = page.getByRole("button", {
      name: "Pluck",
      exact: true,
    });
    await pluckButton.focus();
    await pluckButton.press("Enter");
    await page.waitForTimeout(200);
    const releasedString = await stringPixels();
    assert(
      restingString.filter((v, i) => Math.abs(v - releasedString[i]) > 20)
        .length > 100,
      "keyboard pluck visibly deforms the backbone",
    );
    await page.waitForTimeout(500);
    const laterString = await stringPixels();
    assert(
      laterString.filter((v, i) => Math.abs(v - releasedString[i]) > 20)
        .length > 100,
      "released string continues moving",
    );
    await page.getByRole("button", { name: "Reset", exact: true }).click();
    let restored = false;
    for (let i = 0; i < 20 && !restored; i++) {
      restored = (await stringPixels()).every((v, i) => v === restingString[i]);
      if (!restored) await page.waitForTimeout(100);
    }
    assert(restored, "reset restores the trace");
    // Pick an actual rendered green line pixel, not a hard-coded atom location.
    const pickPoint = await page.evaluate(async (bytes) => {
      const canvas = document.querySelector("#experiment-canvas canvas");
      const bitmap = await createImageBitmap(
        new Blob([new Uint8Array(bytes)], { type: "image/png" }),
      );
      const { width, height } = bitmap;
      const copy = new OffscreenCanvas(width, height);
      const context = copy.getContext("2d");
      context.drawImage(bitmap, 0, 0);
      bitmap.close();
      const pixels = context.getImageData(0, 0, width, height).data;
      for (let y = 1; y < height - 1; y++) {
        for (let x = Math.ceil(width * 0.6); x < width - 1; x++) {
          const green = (x, y) => pixels[(y * width + x) * 4 + 1] > 170;
          if (green(x, y) && green(x - 1, y) && green(x + 1, y)) {
            const bounds = canvas.getBoundingClientRect();
            return {
              x: bounds.x + (x + 0.5) / width * bounds.width,
              y: bounds.y + (y + 0.5) / height * bounds.height,
            };
          }
        }
      }
      return null;
    }, await stringScreenshot());
    assert(pickPoint, "line has a pickable pixel outside the controls");
    await page.mouse.move(pickPoint.x, pickPoint.y);
    await page.waitForTimeout(500);
    await page.mouse.down({ button: "right" });
    await page.mouse.up({ button: "right" });
    assert(
      await pluckResidue.inputValue() !== "0:7",
      "right-click plucks the picked residue, not the form selection",
    );
    const stringProtein = page.getByRole("combobox", {
      name: "String protein",
    });
    assertEquals(await stringProtein.locator("option").count(), 4);
    for (const id of ["1tqn", "1a4y", "1c3w"]) {
      await stringProtein.selectOption(id);
      await page.waitForSelector(
        `#experiment-canvas[data-webgpu="ready"][data-structure="${id}"]`,
      );
      let proteinVisible = false;
      for (let i = 0; i < 60 && !proteinVisible; i++) {
        proteinVisible = (await stringPixels()).some((v, i) =>
          i % 4 === 1 && v > 170
        );
        if (!proteinVisible) await page.waitForTimeout(500);
      }
      assert(proteinVisible, `${id} renders its backbone`);
      assert(
        await pluckResidue.locator("option").count() > 100,
        `${id} replaces the residue list`,
      );
      const newProtein = await stringPixels();
      assert(
        newProtein.some((v, i) => Math.abs(v - restingString[i]) > 20),
        `${id} replaces the molecular scene`,
      );
      await pluckButton.click();
      await page.waitForTimeout(300);
      const newWave = await stringPixels();
      assert(
        newWave.some((v, i) => Math.abs(v - newProtein[i]) > 20),
        `${id} can be plucked`,
      );
    }
    await stringProtein.selectOption("1crn");
    await page.waitForSelector(
      '#experiment-canvas[data-webgpu="ready"][data-structure="1crn"]',
    );
    assertEquals(await pluckResidue.locator("option").count(), 44);
    await page.setViewportSize({ width: 390, height: 844 });
    const panelBox = await page.locator(".pluck-panel").boundingBox();
    const narrowCanvas = await page.locator("#experiment-canvas canvas")
      .boundingBox();
    assert(
      panelBox.y + panelBox.height <= narrowCanvas.y,
      "narrow controls do not obscure the molecule",
    );
    assert(
      await page.evaluate(() =>
        document.documentElement.scrollWidth <= innerWidth
      ),
      "string experiment has no horizontal overflow",
    );
    route = "Reseek structural alphabet experiment";
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto("http://127.0.0.1:5190/#experiments/reseek");
    const reseekCanvas = page.locator(
      '.reseek-viewport[data-webgpu="ready"] canvas',
    );
    await reseekCanvas.waitFor();
    const letters = page.getByRole("group", { name: "Structural sequence" })
      .getByRole("button");
    assertEquals(await letters.count(), 46);
    const reseekDetail = page.locator(".reseek-detail");
    assertStringIncludes(
      await reseekDetail.innerText(),
      "Source window: 19–25.",
    );
    const initialWindow = await reseekCanvas.screenshot();
    await letters.nth(10).click();
    assertStringIncludes(
      await reseekDetail.innerText(),
      "Source window: 8–14.",
    );
    await letters.nth(10).press("ArrowRight");
    assertEquals(await letters.nth(11).getAttribute("aria-pressed"), "true");
    await letters.nth(11).press("End");
    assertStringIncludes(
      await reseekDetail.innerText(),
      "Carried from residue 43;",
    );
    assertStringIncludes(
      await reseekDetail.innerText(),
      "Source window: 40–46.",
    );
    assert(
      !initialWindow.equals(await reseekCanvas.screenshot()),
      "the rendered molecule changes with the selected window",
    );
    await letters.nth(45).press("Home");
    assertStringIncludes(
      await reseekDetail.innerText(),
      "Carried from residue 4;",
    );
    assertStringIncludes(await reseekDetail.innerText(), "Source window: 1–7.");
    route = "ProteinMPNN experiment";
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto("http://127.0.0.1:5190/#experiments/mpnn?structure=1crn");
    // Crambin: 46 residues, so the model runs in seconds even on SwiftShader.
    await page.waitForSelector(
      '#experiment-canvas[data-mpnn="ready"][data-webgpu="ready"]',
      { timeout: 120_000 },
    );
    const recovery = Number(
      await page.locator("#experiment-canvas").getAttribute("data-recovery"),
    );
    assert(recovery > 0.3 && recovery <= 1, `native recovery ${recovery}`);
    // Dense flows scroll locally; the page, controls and probability strips fit,
    // including the amino-acid picker a chosen-aa colour shows.
    await page.selectOption("[data-metric]", "chosen-conditional");
    for (const width of [1280, 761, 760, 390, 320]) {
      await page.setViewportSize({ width, height: 900 });
      await page.waitForFunction(() =>
        [...document.querySelectorAll(".mpnn-heatmap canvas")].every((canvas) =>
          Math.abs(canvas.clientWidth - canvas.parentElement.clientWidth) <= 1
        )
      );
      assert(
        await page.evaluate(() =>
          document.documentElement.scrollWidth <= innerWidth &&
          [...document.querySelectorAll(
            ".mpnn-layout input, .mpnn-layout select, .mpnn-layout button, [data-map=conditional]",
          )].every((element) => {
            const box = element.getBoundingClientRect();
            return box.width > 0 && box.left >= 0 && box.right <= innerWidth;
          })
        ),
        `ProteinMPNN content fits at ${width}px`,
      );
    }
    const encoderFlow = page.getByRole("region", {
      name: "Encoder: backbone in, structure embeddings out.",
    });
    await page.getByRole("slider", { name: "Forward-pass step" }).focus();
    await page.keyboard.press("Tab");
    assert(
      await encoderFlow.evaluate((element) =>
        element === document.activeElement
      ),
    );
    await page.keyboard.press("ArrowRight", { delay: 100 });
    await page.waitForFunction(() =>
      document.querySelector("[data-flows] [role=region]").scrollLeft > 0
    );
    await page.setViewportSize({ width: 1280, height: 900 });
    // Hovering a residue column of a probability strip selects that residue.
    const stripLocator = page.locator("[data-map=conditional]");
    await stripLocator.scrollIntoViewIfNeeded();
    const strip = await stripLocator.boundingBox();
    await page.mouse.move(
      strip.x + strip.width * (40.5 / 46),
      strip.y + strip.height / 2,
    );
    await page.waitForSelector('#experiment-canvas[data-hovered="40"]');
    assertEquals(await page.locator("[data-bars] b").count(), 21);
    assertEquals(await page.locator("[data-bars] b.native").count(), 1);
    // Colour by a chosen amino acid: P(C) at crambin's six cysteines matches
    // upstream PyTorch's log-probabilities for both existing decodes.
    const cysteines = [...crambin.topology.residues.comp]
      .flatMap((comp, i) => comp === "CYS" ? [i] : []);
    assertEquals(cysteines.length, 6);
    const mpnnReference = JSON.parse(
      await Deno.readTextFile(
        new URL(
          "../../packages/nn/test/fixtures/proteinmpnn-reference.json",
          import.meta.url,
        ),
      ),
    )["1crn"];
    for (
      const [metric, key] of [
        ["chosen-conditional", "all_but_self"],
        ["chosen-structure", "none"],
      ]
    ) {
      await page.selectOption("[data-metric]", metric);
      assertEquals(
        await page.locator("[data-letter-picker]").inputValue(),
        "1",
      );
      for (const i of cysteines) {
        await page.mouse.move(
          strip.x + strip.width * ((i + 0.5) / 46),
          strip.y + strip.height / 2,
        );
        await page.waitForSelector(`#experiment-canvas[data-hovered="${i}"]`);
        const shown = Number(
          await page.locator("[data-chosen-value]").textContent(),
        );
        const expected = Math.exp(mpnnReference[key][i * 21 + 1]);
        assert(
          Math.abs(shown - expected) <= 2e-3,
          `${metric} P(C) at position ${i}: shown ${shown}, upstream ${expected}`,
        );
      }
    }
    // Changing the amino acid recolours the 3D view; the hover stays put.
    const mpnnCanvas = page.locator(".mpnn-viewport canvas");
    const settled = async () => {
      let last = await mpnnCanvas.screenshot();
      for (let tries = 0; tries < 60; tries++) {
        await page.waitForTimeout(250);
        const next = await mpnnCanvas.screenshot();
        if (next.equals(last)) return next;
        last = next;
      }
      throw new Error("the ProteinMPNN view did not settle");
    };
    const cysteineView = await settled();
    await page.selectOption("[data-letter-picker]", String(5));
    await page.waitForSelector('#experiment-canvas[data-letter="G"]');
    assertStringIncludes(
      await page.locator("[data-chosen-caption]").textContent(),
      "P(Gly)",
    );
    assert(
      !cysteineView.equals(await settled()),
      "choosing glycine recolours the structure",
    );
    assertEquals(
      await page.locator("#experiment-canvas").getAttribute("data-hovered"),
      String(cysteines.at(-1)),
    );
    // The precomputed MSA profile joins crambin's SEQRES positions: its strip
    // shows, and the chosen-aa readout equals the fixture's frequency of Cys.
    assertEquals(
      await page.locator("#experiment-canvas").getAttribute("data-msa"),
      "ready",
    );
    assert(await page.locator("[data-map=msa]").isVisible());
    const msaFixture = JSON.parse(
      await Deno.readTextFile(
        new URL("../assets/mpnn/msa-profiles.json", import.meta.url),
      ),
    ).profiles.find((p) => p.entry === "1crn");
    // The sequence logo shows the same MSA profile. Each column's height is its
    // information content in bits, which must equal the value computed directly
    // from the fixture frequencies: log2(21) - Shannon entropy over 20 letters
    // (X contributes 0). This checks the heights independently of the app.
    assert(await page.locator("[data-map=msa-logo]").isVisible());
    const logoBits = JSON.parse(
      await page.locator("[data-map=msa-logo]").getAttribute("data-bits"),
    );
    assertEquals(logoBits.length, msaFixture.frequencies.length);
    const maxBits = Math.log2(21);
    msaFixture.frequencies.forEach((counts, i) => {
      let entropy = 0;
      for (const c of counts) {
        const p = c / 10000;
        if (p > 0) entropy -= p * Math.log2(p);
      }
      assertAlmostEquals(logoBits[i], Math.max(0, maxBits - entropy), 1e-4);
    });
    // Hovering a logo column selects that residue, like the strips do.
    await page.locator("[data-map=msa-logo]").scrollIntoViewIfNeeded();
    const logoBox = await page.locator("[data-map=msa-logo]").boundingBox();
    await page.mouse.move(
      logoBox.x + logoBox.width * ((5 + 0.5) / logoBits.length),
      logoBox.y + logoBox.height / 2,
    );
    await page.waitForSelector('#experiment-canvas[data-hovered="5"]');
    await page.selectOption("[data-letter-picker]", "1");
    await page.selectOption("[data-metric]", "chosen-msa");
    // Screenshots of the 3D view scrolled the page; measure the strip again.
    await stripLocator.scrollIntoViewIfNeeded();
    const msaStrip = await stripLocator.boundingBox();
    for (const i of cysteines) {
      await page.mouse.move(
        msaStrip.x + msaStrip.width * ((i + 0.5) / 46),
        msaStrip.y + msaStrip.height / 2,
      );
      await page.waitForSelector(`#experiment-canvas[data-hovered="${i}"]`);
      assertEquals(
        Number(await page.locator("[data-chosen-value]").textContent()),
        msaFixture.frequencies[i][1] / 10000,
        `MSA frequency of Cys at position ${i}`,
      );
    }
    assertEquals(await page.locator("[data-bars] .m").count(), 21);
    const chosenMsaView = await settled();
    await page.selectOption("[data-metric]", "msa-conservation");
    assert(
      !chosenMsaView.equals(await settled()),
      "MSA conservation recolours the structure",
    );
    // Precomputed ESM-2 masked-marginal scores: a wild-type-relative
    // residueScores value coloured by a chosen substitution. The readout must
    // equal the fixture's delta, and switching the amino acid must recolour.
    assertEquals(
      await page.locator("#experiment-canvas").getAttribute("data-esm"),
      "ready",
    );
    const esmFixture = JSON.parse(
      await Deno.readTextFile(
        new URL("../assets/mpnn/1crn-esm-dms.json", import.meta.url),
      ),
    );
    // The ESM metric reveals the amino-acid picker; choose Met (index 10).
    await page.selectOption("[data-metric]", "chosen-esm");
    await page.selectOption("[data-letter-picker]", "10");
    assertStringIncludes(
      await page.locator("[data-chosen-caption]").textContent(),
      "log P(Met)",
    );
    await stripLocator.scrollIntoViewIfNeeded();
    const esmStrip = await stripLocator.boundingBox();
    await page.mouse.move(
      esmStrip.x + esmStrip.width * (0.5 / 46),
      esmStrip.y + esmStrip.height / 2,
    );
    await page.waitForSelector('#experiment-canvas[data-hovered="0"]');
    assertAlmostEquals(
      Number(await page.locator("[data-chosen-value]").textContent()),
      esmFixture.scores[0][esmFixture.alphabet.indexOf("M")],
      2e-3,
    );
    const esmMetView = await settled();
    await page.selectOption("[data-letter-picker]", "1"); // Cys
    await page.waitForSelector('#experiment-canvas[data-letter="C"]');
    assert(
      !esmMetView.equals(await settled()),
      "choosing another substitution recolours the ESM view",
    );
    await page.selectOption("[data-metric]", "conditional");
    assert(await page.locator("[data-chosen]").isHidden());
    // The forward pass steps through the recorded trace and lights its weights.
    await page.click("[data-next]");
    await page.waitForSelector('#experiment-canvas[data-step="1"]');
    assertEquals(
      await page.locator("[data-map=weights3d]").getAttribute("data-focus"),
      "features.embeddings.linear.weight features.embeddings.linear.bias",
    );
    await page.locator("[data-step-slider]").fill("48");
    await page.waitForSelector('[data-map=weights3d][data-focus="W_s.weight"]');
    // Full mode shows both flows: encoder (backbone) then decoder (sequence).
    assertEquals(await page.locator(".mpnn-flow").count(), 2);
    assertEquals(
      await page.locator(".mpnn-flow-col.active").evaluateAll((els) =>
        els.map((el) => el.dataset.column)
      ),
      ["onehot", "W_s", "h_S"],
    );
    // Encoder-only mode: one flow whose player covers only feature and
    // encoder steps, and the neighbour-graph colouring.
    await page.selectOption("[data-mode-picker]", "encoder");
    await page.waitForSelector('#experiment-canvas[data-mode="encoder"]');
    assertEquals(await page.locator(".mpnn-flow").count(), 1);
    assertEquals(
      await page.locator("[data-flows] .mpnn-flow-col").evaluateAll((els) =>
        els.map((el) => el.dataset.column)
      ),
      ["rbf", "h_E", "enc0", "enc1", "enc2"],
    );
    assertEquals(await page.locator("[data-pipeline] i").count(), 6 + 3 * 14);
    assertEquals(await page.locator("[data-metric]").inputValue(), "neighbors");
    await assertStackFramed(page, "[data-map=weights3d]");
    // Sequence mode starts at the sequence embedding.
    await page.selectOption("[data-mode-picker]", "sequence");
    await page.waitForSelector('#experiment-canvas[data-step="48"]');
    route = "Model layouts experiment";
    // A toy MLP created on the GPU: one slab per weight matrix, coloured
    // from the buffers its forward pass read.
    await page.goto("http://127.0.0.1:5190/#experiments/models?model=toy-mlp");
    await page.waitForSelector('#experiment-canvas[data-model="ready"]', {
      timeout: 60_000,
    });
    assertEquals(
      await page.locator("[data-stack-canvas]").getAttribute("data-planes"),
      "4",
    );
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 900 });
      const controlsFit = await page.evaluate(() => {
        const side = document.querySelector(".models-side");
        const panel = side.getBoundingClientRect();
        return document.documentElement.scrollWidth <= innerWidth &&
          side.scrollWidth <= side.clientWidth &&
          [...side.querySelectorAll("input, select, button")].every((el) => {
            const box = el.getBoundingClientRect();
            return box.width > 0 && box.left >= panel.left &&
              box.right <= panel.right;
          });
      });
      assert(controlsFit, `model controls fit at ${width}px`);
      await assertStackFramed(page);
      await page.click("[data-stack]");
      await page.waitForSelector('[data-arrangement="unstacked"]');
      await assertStackFramed(page);
      await page.click("[data-stack]");
      await page.waitForSelector('[data-arrangement="stacked"]');
    }
    await page.setViewportSize({ width: 1280, height: 900 });
    // Local values retain exact expert names; large packed files retain dtype
    // when only their header is read. Repeated Blob parts avoid allocating a
    // full checkpoint's payload for the header-only scenario.
    const markup =
      '<img src=x onerror="globalThis.checkpointMarkupExecuted=true">';
    for (
      const example of [
        {
          header: {
            bias: { dtype: "F32", shape: [3], data_offsets: [0, 12] },
          },
          values: [1, 2, 3],
          payloadMiB: 0,
          error: "No 2-D weight matrices found in this checkpoint.",
        },
        {
          header: {
            [`layers.0.experts.0.weight${markup}`]: {
              dtype: "F32",
              shape: [2, 3],
              data_offsets: [0, 24],
            },
            "layers.0.experts.1.weight": {
              dtype: "F32",
              shape: [2, 3],
              data_offsets: [24, 48],
            },
          },
          filename: `local ${markup}.safetensors`,
          payloadMiB: 0,
          planes: "2",
          largest: `layers.0.experts.0.weight${markup} [2 × 3]`,
        },
        {
          header: {
            "layers.0.weight": {
              dtype: "U8",
              shape: [8192, 32768],
              data_offsets: [0, 256 * 2 ** 20],
            },
            "layers.0.weight_scale": {
              dtype: "U8",
              shape: [8192, 2048],
              data_offsets: [256 * 2 ** 20, 272 * 2 ** 20],
            },
          },
          payloadMiB: 272,
          planes: "1",
          largest: "layers.0.weight [8192 × 65536]",
        },
      ]
    ) {
      await page.evaluate(({
        header,
        payloadMiB,
        filename = "local.safetensors",
        values = [1, -2, 3, -4, 5, -6, 7, -8, 9, -10, 11, -12],
      }) => {
        const json = new TextEncoder().encode(JSON.stringify(header));
        const prefix = new Uint8Array(8 + json.length);
        new DataView(prefix.buffer).setBigUint64(0, BigInt(json.length), true);
        prefix.set(json, 8);
        const payload = payloadMiB
          ? Array(payloadMiB).fill(new Blob([new Uint8Array(2 ** 20)]))
          : [new Float32Array(values)];
        const transfer = new DataTransfer();
        transfer.items.add(new File([prefix, ...payload], filename));
        const input = globalThis.document.querySelector("[data-file]");
        input.files = transfer.files;
        input.dispatchEvent(new Event("change", { bubbles: true }));
      }, example);
      if (example.error) {
        await page.waitForSelector('#experiment-canvas[data-model="error"]');
        assertStringIncludes(
          await page.locator("[data-stats]").textContent(),
          example.error,
        );
        assertEquals(await page.locator(".weights-stage").count(), 0);
        continue;
      }
      await page.waitForSelector('#experiment-canvas[data-model="ready"]');
      assertEquals(
        await page.locator("[data-stack-canvas]").getAttribute("data-planes"),
        example.planes,
      );
      assertStringIncludes(
        await page.locator("[data-stats]").textContent(),
        example.largest,
      );
      assertEquals(await page.locator("[data-stats] img").count(), 0);
      assertEquals(
        await page.evaluate(() => !!globalThis.checkpointMarkupExecuted),
        false,
        "checkpoint names and filenames must not execute markup",
      );
      if (example.filename) {
        assertStringIncludes(
          await page.locator("[data-stats]").textContent(),
          example.filename,
        );
      }
      assertEquals(await page.locator("[data-widths-row]").isVisible(), false);
      await assertStackFramed(page);
      await page.click("[data-stack]");
      await page.waitForSelector('[data-arrangement="unstacked"]');
      await assertStackFramed(page);
    }
    // A real 4096 x 11008 f32 matrix exceeds the default 128 MiB binding limit.
    // Alternating signs cancel signed means; each tile has a known mean |w|.
    await page.evaluate(async () => {
      const { pageDevice } = await import("/src/demos/viewer.tsx");
      const device = await pageDevice();
      globalThis.modelGpuErrors = [];
      device.addEventListener("uncapturederror", (event) => {
        globalThis.modelGpuErrors.push(event.error.message);
      });
      const rows = 4096, cols = 11008;
      const values = new Float32Array(rows * cols);
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          values[r * cols + c] = (c % 2 ? -1 : 1) *
            (1 + 2 * (Math.floor(r / 32) % 8) + Math.floor(c / 32) % 8);
        }
      }
      const json = new TextEncoder().encode(JSON.stringify({
        "layers.0.weight": {
          dtype: "F32",
          shape: [rows, cols],
          data_offsets: [0, values.byteLength],
        },
      }));
      const prefix = new Uint8Array(8 + json.length);
      new DataView(prefix.buffer).setBigUint64(0, BigInt(json.length), true);
      prefix.set(json, 8);
      const transfer = new DataTransfer();
      transfer.items.add(new File([prefix, values], "tiles.safetensors"));
      const input = globalThis.document.querySelector("[data-file]");
      input.files = transfer.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await page.waitForSelector('#experiment-canvas[data-model="ready"]', {
      timeout: 60_000,
    });
    assertStringIncludes(
      await page.locator("[data-stats]").textContent(),
      "GPU 32 × 32 mean |w| tiles",
    );
    assertStringIncludes(
      await page.locator("[data-stats]").textContent(),
      "[4096 × 11008]",
    );
    await assertStackFramed(page);
    await page.click("[data-stack]");
    await page.waitForSelector('[data-arrangement="unstacked"]');
    await assertStackFramed(page);
    const slab = await page.locator("[data-stack-canvas]").boundingBox();
    const means = [];
    for (const [x, y] of [[0.28, 0.43], [0.65, 0.58]]) {
      await page.mouse.move(slab.x + slab.width * x, slab.y + slab.height * y);
      const tip = page.locator("[data-tip]");
      assert(await tip.isVisible(), "summary tile is pickable");
      const text = await tip.textContent();
      const match = text.match(
        /mean \|w\| · rows (\d+)–\d+, cols (\d+)–\d+ = ([\d.]+)/,
      );
      assert(match, `summary hover labels its range and statistic: ${text}`);
      const expected = 1 + 2 * (Number(match[1]) / 32 % 8) +
        Number(match[2]) / 32 % 8;
      assertEquals(Number(match[3]), expected);
      means.push(expected);
      const box = await tip.boundingBox();
      assert(
        box.x >= slab.x && box.x + box.width <= slab.x + slab.width,
        "summary tooltip fits",
      );
    }
    assert(means[0] !== means[1], "different tiles exercise different means");
    // A 7B catalog model drawn from its safetensors header alone.
    await page.selectOption("[data-model-picker]", "mistralai/Mistral-7B-v0.1");
    await page.waitForSelector('[data-stack-canvas][data-planes="226"]');
    await page.waitForSelector('#experiment-canvas[data-model="ready"]');
    await page.click("[data-stack]");
    await page.waitForSelector(
      '[data-stack-canvas][data-arrangement="unstacked"]',
      { timeout: 30_000 },
    );
    await assertStackFramed(page);
    // NVFP4 banks contribute 384 experts each, not just the dense weights.
    await page.selectOption(
      "[data-model-picker]",
      "thinkingmachines/Inkling-2-Small",
    );
    await page.waitForSelector('[data-stack-canvas][data-planes="712"]');
    await page.waitForSelector('#experiment-canvas[data-model="ready"]');
    const inklingStats = await page.locator("[data-stats]").textContent();
    assertStringIncludes(inklingStats, "594.05B");
    assertStringIncludes(inklingStats, "384 copies per matrix");
    assertStringIncludes(inklingStats, "Shapes from 1,770 tensor headers");
    await assertStackFramed(page);
    await page.click("[data-stack]");
    await page.waitForSelector('[data-arrangement="unstacked"]');
    await assertStackFramed(page);
    route = "Genomic and RNA foundation model layouts";
    for (
      const [id, stages, matrices] of [
        ["TogetherComputer/evo-1-8k-base", 33, 161],
        ["InstaDeepAI/nucleotide-transformer-v2-50m-multi-species", 14, 77],
        ["Taykhoom/RNAErnie", 14, 78],
      ]
    ) {
      await page.selectOption("[data-model-picker]", id);
      await page.waitForSelector(
        `[data-stack-canvas][data-planes="${matrices}"]`,
      );
      await page.waitForSelector('#experiment-canvas[data-model="ready"]');
      assertStringIncludes(
        await page.locator("[data-stats]").textContent(),
        `${stages} stages · ${matrices} matrices`,
      );
      await assertStackFramed(page);
    }
    await page.getByRole("main").getByRole("link", { name: "Experiments" })
      .click();
    await page.waitForSelector(".experiment-list");
    assertEquals(await page.locator("#experiment-canvas canvas").count(), 0);
    assertEquals(
      await page.evaluate(() => globalThis.modelGpuErrors),
      [],
      "model WebGPU errors",
    );
    assertEquals(errors, [], "page has no JavaScript errors");
  } catch (error) {
    throw new Error(`site test failed at ${route}: ${error.message}`, {
      cause: error,
    });
  } finally {
    await browser?.close();
    await server.close();
  }
});

Deno.test("ligand pose inspector compares 8EYE in WebGPU", async () => {
  const root = fromFileUrl(new URL("../", import.meta.url));
  const server = await createServer({
    root,
    configFile: `${root}vite.config.mjs`,
    server: { host: "127.0.0.1", port: 5191, strictPort: true },
  });
  let browser;
  try {
    await server.listen();
    browser = await chromium.launch({
      channel: "chrome",
      args: webgpuBrowserArgs,
    });
    const page = await browser.newPage({
      viewport: { width: 1280, height: 820 },
    });
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });
    await page.goto("http://127.0.0.1:5191/#experiments/ligand-pose");
    const canvas = page.locator(
      '#ligand-pose-viewport[data-webgpu="ready"] canvas',
    );
    await canvas.waitFor();
    // Independent PDB/SDF minima, rounded to the two decimals shown in the UI,
    // with each pose's typed contacts (a hydrogen bond kept, a halogen gained).
    for (
      const name of [
        "THR 576, Lost, experimental 2.70 Å, no typed contact, predicted 7.63 Å, no typed contact",
        "THR 492, Gained, experimental 8.29 Å, no typed contact, predicted 3.54 Å, halogen bond",
        "GLY 460, Retained, experimental 2.76 Å, hydrogen bond, predicted 2.81 Å, hydrogen bond",
      ]
    ) {
      assertEquals(
        await page.getByRole("button", { name, exact: true }).count(),
        1,
      );
    }
    const modes = page.getByRole("group", { name: "Ligand pose", exact: true });
    const originalCanvas = await canvas.elementHandle();
    const colorCounts = async () => {
      const bytes = await canvas.screenshot();
      return await page.evaluate(async (png) => {
        const bitmap = await createImageBitmap(
          new Blob([Uint8Array.from(png)]),
        );
        const context = new OffscreenCanvas(bitmap.width, bitmap.height)
          .getContext("2d");
        context.drawImage(bitmap, 0, 0);
        const { data } = context.getImageData(
          0,
          0,
          bitmap.width,
          bitmap.height,
        );
        bitmap.close();
        let teal = 0, orange = 0;
        for (let i = 0; i < data.length; i += 4) {
          const [r, g, b] = [data[i], data[i + 1], data[i + 2]];
          if (g > 100 && g > r + 40 && b > r + 35) teal++;
          if (r > 120 && r > g + 30 && g > b + 30) orange++;
        }
        return [teal > 30, orange > 30];
      }, Array.from(bytes));
    };
    for (
      const [mode, expected] of [
        ["Overlay", [true, true]],
        ["Experimental", [true, false]],
        ["Predicted", [false, true]],
      ]
    ) {
      const button = modes.getByRole("button", { name: mode });
      await button.click();
      assertEquals(await button.getAttribute("aria-pressed"), "true");
      const deadline = performance.now() + 15_000;
      let colors;
      do colors = await colorCounts(); while (
        String(colors) !== String(expected) && performance.now() < deadline
      );
      assertEquals(colors, expected, `${mode} canvas ligand colors`);
    }
    assert(
      await canvas.evaluate(
        (current, original) => current === original,
        originalCanvas,
      ),
    );
    const lost = page.getByRole("button", { name: /^THR 576, Lost/ });
    await lost.press("Enter");
    assertEquals(await lost.getAttribute("aria-pressed"), "true");
    await page.getByRole("main").getByRole("link", { name: "Experiments" })
      .click();
    await page.getByRole("link", { name: "Ligand pose inspector" }).waitFor();
    assertEquals(await page.locator("#ligand-pose-viewport canvas").count(), 0);
    assertEquals(errors, [], "no page or uncaptured WebGPU errors");
  } finally {
    await browser?.close();
    await server.close();
  }
});

Deno.test("interaction morph scrubs 1T46 and 1EVE from 3D to a diagram", async () => {
  const root = fromFileUrl(new URL("../", import.meta.url));
  const server = await createServer({
    root,
    configFile: `${root}vite.config.mjs`,
    server: { host: "127.0.0.1", port: 5192, strictPort: true },
  });
  let browser;
  try {
    await server.listen();
    browser = await chromium.launch({
      channel: "chrome",
      args: webgpuBrowserArgs,
    });
    const page = await browser.newPage({
      viewport: { width: 1280, height: 860 },
    });
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });
    await page.addInitScript(() => {
      const fetch = globalThis.fetch.bind(globalThis);
      const gate = Promise.withResolvers();
      globalThis.releaseAntibody = gate.resolve;
      let failDonepezil = true;
      globalThis.fetch = async (input, options) => {
        const url = String(input);
        if (url.endsWith("/1vfb.bcif")) {
          globalThis.antibodyRequested = true;
          await gate.promise;
        }
        if (url.endsWith("/1eve.bcif") && failDonepezil) {
          failDonepezil = false;
          return new Response(null, { status: 503 });
        }
        return fetch(input, options);
      };
    });
    // RDKit.js comes from its pinned CDN build: this test needs network.
    await page.goto("http://127.0.0.1:5192/#experiments/interaction-morph");
    await page.evaluate(async () => {
      const { pageDevice } = await import("/src/demos/viewer.tsx");
      globalThis.morphGpuErrors = [];
      (await pageDevice()).addEventListener("uncapturederror", (event) => {
        globalThis.morphGpuErrors.push(event.error.message);
      });
    });
    const viewport = page.locator("#interaction-morph-viewport");
    const canvas = page.locator(
      '#interaction-morph-viewport[data-webgpu="ready"] canvas',
    );
    await canvas.waitFor({ timeout: 90_000 });
    const contacts = page.getByRole("group", { name: "Contacts", exact: true })
      .getByRole("button");
    assertEquals(await contacts.count(), 18);
    // The contact rules on 1T46, checked independently against the PLIP
    // oracle in interaction-morph.test.ts; here only that the page shows them.
    assertEquals(
      await page.getByRole("button", {
        name: "Thr670, Hydrogen bond, 2.95 Å",
        exact: true,
      }).count(),
      1,
    );
    const slider = page.getByRole("slider", { name: "Morph time" });
    const original = await canvas.elementHandle();
    for (const seconds of [8, 4, 0, 8]) {
      await slider.fill(String(seconds * 1000));
      await page.waitForFunction(
        (t) =>
          document.querySelector("#interaction-morph-viewport")?.dataset
            .time === t,
        seconds.toFixed(3),
      );
    }
    // Play resumes forward from a scrubbed start, and replays from the end.
    const play = page.getByRole("button", { name: "Play" });
    for (const beat of ["Protein", "Diagram"]) {
      await page.getByRole("button", { name: beat, exact: true }).click();
      await play.click();
      await page.waitForFunction(() => {
        const t = Number(
          document.querySelector("#interaction-morph-viewport")?.dataset.time,
        );
        return t > 0.2 && t < 7;
      });
      await play.click();
      assertEquals(await play.getAttribute("aria-pressed"), "false");
    }
    await slider.fill("8000");
    await page.getByRole("button", { name: /Thr670, Hydrogen bond/ }).click();
    const donepezil = page.getByRole("button", { name: /donepezil/ });
    const antibody = page.getByRole("button", { name: /D1\.3/ });
    // Deliberately finish an older load after the latest choice is published.
    await antibody.click();
    await page.waitForFunction(() => globalThis.antibodyRequested);
    await donepezil.click();
    await page.getByText("Unable to load", { exact: false }).waitFor();
    // The same choice retries a failed load instead of reusing its rejection.
    await donepezil.click();
    await page.waitForFunction(() =>
      document.querySelector(".morph")?.parentElement?.dataset.complex ===
        "1eve"
    );
    const antibodyResponse = page.waitForResponse("**/1vfb.bcif");
    await page.evaluate(() => globalThis.releaseAntibody());
    await (await antibodyResponse).finished();
    const stale = await page.waitForFunction(
      () =>
        document.querySelector(".morph")?.parentElement?.dataset.complex ===
          "1vfb",
      null,
      { timeout: 2000 },
    ).catch((error) => {
      if (error.name !== "TimeoutError") throw error;
      return null;
    });
    assertEquals(
      stale,
      null,
      "a superseded load cannot replace the current complex",
    );
    assertEquals(await donepezil.getAttribute("aria-pressed"), "true");
    assertEquals(await contacts.count(), 9);
    assert(
      await canvas.evaluate((now, before) => now === before, original),
      "switching complexes keeps the canvas",
    );
    assertEquals(await viewport.getAttribute("data-time"), "8.000");
    // An antibody–antigen interface takes the same canvas and timeline.
    await antibody.click();
    await page.waitForFunction(() =>
      document.querySelector(".morph")?.parentElement?.dataset.complex ===
        "1vfb"
    );
    assertEquals(await contacts.count(), 23);
    assertEquals(
      await page.getByRole("button", {
        name: "Tyr101 H, Hydrogen bond, 3.04 Å",
        exact: true,
      }).count(),
      1,
    );
    // An interface names each source and its colour.
    assertEquals(
      await page.locator(".morph-sources").innerText(),
      "Light chain\nHeavy chain\nLysozyme",
    );
    await page.getByRole("button", { name: /MHC class I HLA-A2/ }).click();
    await page.waitForFunction(() =>
      document.querySelector(".morph")?.parentElement?.dataset.complex ===
        "2vll"
    );
    assertEquals(await contacts.count(), 32);
    assertStringIncludes(
      await page.getByRole("button", { name: /Lys146, Salt bridge/ })
        .innerText(),
      "Leu9 OXT",
    );
    assertEquals(
      await page.getByRole("button", {
        name: "Tyr7, Hydrogen bond, 2.90 Å",
        exact: true,
      }).count(),
      1,
    );
    for (const seconds of [0, 8]) {
      await slider.fill(String(seconds * 1000));
      await page.waitForFunction(
        (t) =>
          document.querySelector("#interaction-morph-viewport")?.dataset
            .time === t,
        seconds.toFixed(3),
      );
    }
    await page.getByRole("main").getByRole("link", { name: "Experiments" })
      .click();
    await page.getByRole("link", { name: "Interaction morph" }).waitFor();
    assertEquals(await page.locator("#interaction-morph-viewport").count(), 0);
    assertEquals(errors, [], "no unexpected page or console errors");
    assertEquals(await page.evaluate(() => globalThis.morphGpuErrors), []);
  } finally {
    await browser?.close();
    await server.close();
  }
});

for (const deviceScaleFactor of [1, 2]) {
  Deno.test(`predicted contact map links pair selection and WebGPU picking at ${deviceScaleFactor}×`, async () => {
    const root = fromFileUrl(new URL("../", import.meta.url));
    const server = await createServer({
      root,
      configFile: `${root}vite.config.mjs`,
      server: { host: "127.0.0.1", port: 5193, strictPort: true },
    });
    let browser;
    try {
      await server.listen();
      browser = await chromium.launch({
        channel: "chrome",
        args: webgpuBrowserArgs,
      });
      const page = await browser.newPage({
        viewport: { width: 1280, height: 900 },
        deviceScaleFactor,
      });
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      page.on("console", (message) => {
        if (message.type() === "error") errors.push(message.text());
      });
      await page.goto("http://127.0.0.1:5193/#experiments/contact-map");
      const map = page.locator(".contact-plot canvas");
      const structure = page.locator(
        '#contact-map-viewport[data-webgpu="ready"] canvas',
      );
      const status = page.locator("#contact-map-selection");
      await structure.waitFor();
      const box = await map.boundingBox();
      const clickCell = (row, col) =>
        map.click({
          position: {
            x: box.width * (col + 0.5) / 80,
            y: box.height * (row + 0.5) / 80,
          },
        });
      const readPixel = (position) =>
        map.evaluate(
          (canvas, [x, y]) =>
            Array.from(canvas.getContext("2d").getImageData(x, y, 1, 1).data),
          position,
        );
      // Raw RR source record: 61 78 0 8 0.88456. The PDB author IDs
      // are not the 1-based sequence indices used in the prediction.
      const pairPixel = await readPixel([77, 60]);
      assertEquals(pairPixel[3], 255);
      assertEquals(await readPixel([60, 77]), [145, 216, 190, 255]);
      assertEquals(await readPixel([24, 63]), [18, 28, 44, 255]);
      assertEquals(
        await map.evaluate((canvas) => {
          const { data } = canvas.getContext("2d").getImageData(0, 0, 80, 80);
          let count = 0;
          for (let row = 0; row < 80; row++) {
            for (let col = 0; col < row - 4; col++) {
              const i = (row * 80 + col) * 4;
              if (
                data[i] === 145 && data[i + 1] === 216 && data[i + 2] === 190
              ) count++;
            }
          }
          return count;
        }),
        195,
      );
      assertEquals(
        await page.locator("#contact-map-precision").textContent(),
        "195 observed contacts (separation ≥5). Top L/5 long-range precision (separation ≥24): 15/16 (93.75%).",
      );
      assert(
        await readPixel([60, 61]).then((pixel) => pixel[0] < pairPixel[0]),
      );
      await clickCell(77, 60);
      assertStringIncludes(
        await status.textContent(),
        "Row: VAL 154 · Column: ALA 137 · Score: 0.88456 · Crystal:",
      );
      await clickCell(60, 77);
      assertStringIncludes(
        await status.textContent(),
        "Row: ALA 137 · Column: VAL 154 · Score: 0.88456 · Crystal:",
      );
      const viewport = await structure.boundingBox();
      const deadline = performance.now() + 20_000;
      let markers;
      do {
        markers = await page.evaluate(async (png) => {
          const bitmap = await createImageBitmap(
            new Blob([Uint8Array.from(png)]),
          );
          const { width, height } = bitmap;
          const context = new OffscreenCanvas(width, height).getContext("2d");
          context.drawImage(bitmap, 0, 0);
          bitmap.close();
          const { data } = context.getImageData(0, 0, width, height);
          const colors = [[0, 0, 0], [0, 0, 0]];
          for (let i = 0; i < data.length; i += 4) {
            const [r, g, b] = [data[i], data[i + 1], data[i + 2]];
            const sum = g > 140 && g > r + 55 && b > r + 35
              ? colors[0]
              : r > 165 && r > g + 35 && g > b + 35
              ? colors[1]
              : null;
            if (sum) {
              sum[0]++;
              sum[1] += i / 4 % width;
              sum[2] += Math.floor(i / 4 / width);
            }
          }
          return colors.map(([count, x, y]) =>
            count > 15 ? [x / count / width, y / count / height] : null
          );
        }, Array.from(await structure.screenshot()));
      } while (markers.includes(null) && performance.now() < deadline);
      assert(
        markers.every(Boolean),
        "both selected endpoints are visible on the structure",
      );
      const [x, y] = markers[1];
      await page.mouse.click(
        viewport.x + x * viewport.width,
        viewport.y + y * viewport.height,
      );
      await page.waitForFunction(
        () =>
          /^Row: [A-Z]{3} \d+\.$/.test(
            document.querySelector("#contact-map-selection").textContent,
          ),
        null,
        { timeout: 5000 },
      );
      assertEquals(await status.textContent(), "Row: VAL 154.");
      assertEquals(await page.locator(".contact-marker-row").isVisible(), true);
      assertEquals(
        await page.locator(".contact-marker-column").isVisible(),
        false,
      );
      await clickCell(56, 32); // Lowest allowed separation (24); ranked hit.
      assertEquals(
        await status.textContent(),
        "Row: GLY 133 · Column: VAL 109 · Score: 0.77752 · Crystal: 5.83 Å (contact) · Long-range #4: hit.",
      );
      await clickCell(24, 63); // The only miss among the 16 ranked predictions.
      assertEquals(
        await status.textContent(),
        "Row: ALA 101 · Column: VAL 140 · Score: 0.75745 · Crystal: 12.16 Å (no contact) · Long-range #8: miss.",
      );
      await clickCell(60, 64);
      assertStringIncludes(await status.textContent(), "Not scored");
      await map.press("ArrowRight");
      assertStringIncludes(await status.textContent(), "Score: 0.24303");
      await map.press("Escape");
      assertEquals(await status.textContent(), "No residue selected.");
      assertEquals(
        await page.locator(".contact-marker-row").isVisible(),
        false,
      );
      // Selecting a row recolours the beads by their score with it.
      const unselected = await structure.screenshot();
      await clickCell(56, 32);
      let recoloured = false;
      for (let tries = 0; tries < 40 && !recoloured; tries++) {
        await page.waitForTimeout(250);
        recoloured = !unselected.equals(await structure.screenshot());
      }
      assert(recoloured, "the selected row recolours the structure");
      // The crambin couplings share the page through the residue-pair contract.
      await page.selectOption("[data-dataset]", "1crn");
      await page.waitForSelector(
        '#contact-map-viewport[data-webgpu="ready"] canvas',
      );
      await page.waitForFunction(() =>
        /precision/.test(
          document.querySelector("#contact-map-precision")?.textContent ?? "",
        )
      );
      assertStringIncludes(
        await page.locator("#contact-map-precision").textContent(),
        "Top L/5 long-range precision (separation ≥24): 4/9 (44.44%).",
      );
      assertEquals(
        await page.locator(".contact-plot canvas").getAttribute("width"),
        "46",
      );
      await page.locator(".contact-plot canvas").press("ArrowRight");
      await page.locator(".contact-plot canvas").press("ArrowRight");
      assertStringIncludes(await status.textContent(), "Not scored");
      // The scrubbable ESM-2 attention dataset: a stack of attention heads
      // reached through the residue-pair contract, with a layer/head scrubber.
      // It defaults to the best head (L1 H13), whose crystal-contact precision
      // matches the fixture.
      await page.selectOption("[data-dataset]", "esm");
      await page.waitForFunction(() =>
        /66\.67%/.test(
          document.querySelector("#contact-map-precision")?.textContent ?? "",
        )
      );
      assertEquals(await page.locator("[data-layer]").inputValue(), "0");
      assertEquals(await page.locator("[data-head]").inputValue(), "12");
      assertStringIncludes(
        await page.locator("[data-head-info]").textContent(),
        "layer 1, head 13 · best head for crystal contacts",
      );
      const esmBest = await page.locator(".contact-plot canvas").screenshot();
      // Scrubbing to another head rebuilds the whole page: the map redraws, the
      // precision changes, and the head-info line drops the best-head label.
      await page.selectOption("[data-layer]", { value: "4" });
      await page.selectOption("[data-head]", { value: "0" });
      await page.waitForFunction(() =>
        /11\.11%/.test(
          document.querySelector("#contact-map-precision")?.textContent ?? "",
        )
      );
      const headInfo = await page.locator("[data-head-info]").textContent();
      assertStringIncludes(headInfo, "layer 5, head 1");
      assert(
        !headInfo.includes("best head"),
        "a non-best head is not labelled",
      );
      assert(
        !esmBest.equals(
          await page.locator(".contact-plot canvas").screenshot(),
        ),
        "scrubbing to another head redraws the map",
      );
      await page.getByRole("main").getByRole("link", { name: "Experiments" })
        .click();
      await page.getByRole("link", { name: "Predicted contact map" }).waitFor();
      assertEquals(await structure.count(), 0);
      assertEquals(errors, [], "no page or uncaptured WebGPU errors");
    } finally {
      await browser?.close();
      await server.close();
    }
  });
}
