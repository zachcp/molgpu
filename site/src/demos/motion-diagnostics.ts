import { useResource } from "@use-gpu/live";
import { type RamachandranPoint, useTrajectoryFrame } from "@molgpu/viewer";

/** Mirrors the displayed frame onto the canvas host for the site test. */
export const FrameReadout = () => {
  const frame = useTrajectoryFrame()?.frame ?? null;
  useResource(() => {
    const host = document.querySelector<HTMLElement>("#molecule-canvas");
    if (host && frame !== null) host.dataset.frame = frame.toFixed(3);
  }, [frame]);
  return null;
};

/** Publishes the inset's plotted points on the same host. */
export const publishRama = (points: readonly RamachandranPoint[]) => {
  const host = document.querySelector<HTMLElement>("#molecule-canvas");
  if (!host) return;
  host.dataset.ramaCount = String(points.length);
  host.dataset.ramaFirst = points.length
    ? `${points[0].residue}:${points[0].phi.toFixed(2)},${
      points[0].psi.toFixed(2)
    }`
    : "";
};
