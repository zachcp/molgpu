/**
 * RDKit.js (BSD-3) from a pinned CDN build. Both files are checked against
 * their SHA-384 before the module is evaluated, so the CDN cannot substitute a
 * different build. The same loader runs in the browser and in Deno tests.
 */
export const RDKIT_VERSION = "2026.9.3";
const BASE = `https://cdn.jsdelivr.net/npm/@rdkit/rdkit@${RDKIT_VERSION}/dist/`;
const SHA384 = {
  "RDKit_minimal.js":
    "A2aVw/9NJmIGkU0hL+6EGZxDfqOTb+jXBHRcms54z2ez3MwsgGng3kaS68KwVNfn",
  "RDKit_minimal.wasm":
    "zwo1gVQMVlSJSXU5Wwx14AyhzpQ4RsyDPxdYODHHq+aAqAdGLn3VjTNqpL67tiHS",
} as const;

/** The subset of RDKit.js MinimalLib this experiment uses. */
export interface RDKitMol {
  is_valid(): boolean;
  get_smiles(): string;
  get_json(): string;
  get_substruct_matches(query: RDKitMol, details?: string): string;
  set_new_coords(useCoordGen: boolean): boolean;
  delete(): void;
}
export interface RDKitModule {
  version(): string;
  get_mol(input: string, details?: string): RDKitMol | null;
  get_qmol(smarts: string): RDKitMol | null;
}

const fetchVerified = async (name: keyof typeof SHA384) => {
  const response = await fetch(BASE + name);
  if (!response.ok) {
    throw new Error(`Unable to load RDKit.js ${name} (${response.status})`);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-384", bytes));
  if (btoa(String.fromCharCode(...digest)) !== SHA384[name]) {
    throw new Error(`RDKit.js ${name} does not match its pinned hash`);
  }
  return bytes;
};

let loading: Promise<RDKitModule> | null = null;

/** Load RDKit.js once per page (or test process). */
export const loadRDKit = (): Promise<RDKitModule> =>
  loading ??= (async () => {
    const [js, wasm] = await Promise.all([
      fetchVerified("RDKit_minimal.js"),
      fetchVerified("RDKit_minimal.wasm"),
    ]);
    // Emscripten treats any global `process` (Deno has one) as Node and then
    // calls `require`; hide it so browser and Deno take the same web path.
    const scope = new Proxy(globalThis, {
      get: (target, key) =>
        key === "process" ? undefined : Reflect.get(target, key),
    });
    const init = new Function(
      "globalThis",
      `${new TextDecoder().decode(js)}\n;return initRDKitModule;`,
    )(scope) as (options: object) => Promise<RDKitModule>;
    return await init({
      wasmBinary: wasm,
      locateFile: (f: string) => BASE + f,
    });
  })().catch((error) => {
    loading = null;
    throw error;
  });
