import { assertEquals, assertRejects, assertStrictEquals } from "@std/assert";
import { attributeColumn } from "@molgpu/table";
import { loadChargedCrambin, loadStructure } from "../src/demos/data.ts";

Deno.test("gallery shares loads, retries failures and caches successful data", async () => {
  const original = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = async (input) => {
    const name = String(input);
    const first = !requests.includes(name);
    requests.push(name);
    if (first) return new Response(null, { status: 503 });
    return new Response(
      await Deno.readFile(new URL(`../public/data/${name}`, import.meta.url)),
    );
  };
  try {
    const structure = () => loadStructure("1crn.bcif", "Crambin");
    await assertRejects(structure, Error, "Crambin");
    const loading = structure();
    assertStrictEquals(structure(), loading);
    const data = await loading;
    assertStrictEquals(await structure(), data);

    const charges = () => loadChargedCrambin(data, "1crn-amber.pqr");
    await assertRejects(charges, Error, "503");
    const retry = charges();
    assertStrictEquals(charges(), retry);
    const charged = await retry;
    assertStrictEquals(await charges(), charged);
    assertEquals(
      attributeColumn(charged, "partialCharge")?.provenance,
      "imported:pqr",
    );
    assertEquals(requests, [
      "1crn.bcif",
      "1crn.bcif",
      "1crn-amber.pqr",
      "1crn-amber.pqr",
    ]);
  } finally {
    globalThis.fetch = original;
  }
});
