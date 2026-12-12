import { useStructureResource } from "../structure/structure-context.ts";
import { useTimelineTime } from "../timeline-context.ts";
import { sampleCamera } from "./camera-curve.ts";
import type {
  CameraCurve,
  CameraPose,
  FocusOptions,
  StructureResource,
} from "../types.ts";

/** Sample at the timeline time using the nearest Structure's CPU data.
 * Focus does not follow descendant trajectory or transform providers. */
export function useStructureCameraCurve(
  curve: CameraCurve,
  options?: FocusOptions,
): CameraPose {
  return useCameraCurve(curve, useStructureResource(), options);
}

/** Sample at the timeline time using an explicit CPU resource, even outside Structure. */
export function useCameraCurve(
  curve: CameraCurve,
  resource: StructureResource,
  options?: FocusOptions,
): CameraPose {
  return sampleCamera(curve, useTimelineTime(), resource, options);
}
