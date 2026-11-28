import type { ShaderSource } from "@use-gpu/shader";
import { getSource } from "@use-gpu/workbench";
import { chainTo } from "@use-gpu/shader/wgsl";

// Read a shared per-atom column through a u32 row column, so a drawn instance
// k samples atom row index[k]. A selection or bond draw uploads only its rows;
// the per-atom columns stay shared and coordinate edits never regather them.
/** `source` read at `index` rows; `source` itself when there is no index. */
export function indexed(
  source: ShaderSource,
  index: ShaderSource | null,
  format: "f32" | "vec3<f32>" | "vec4<f32>",
): ShaderSource {
  return index
    ? chainTo(
      getSource({ name: "getIndex", format: "u32", args: ["u32"] }, index),
      getSource({ name: "getData", format, args: ["u32"] }, source),
    )
    : source;
}
