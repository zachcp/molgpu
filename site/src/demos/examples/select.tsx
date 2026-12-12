/** @jsx LiveReact.createElement */
import { React as LiveReact } from "@use-gpu/live";
import { byCharge, byElement } from "@molgpu/fields";
import {
  and,
  chain,
  comp,
  element,
  or,
  type SelectionQuery,
  within,
} from "@molgpu/select";
import {
  BallAndStick,
  PickingProvider,
  Spacefill,
  usePicking,
} from "@molgpu/viewer";
import type { SceneOptions } from "../options.ts";
import type { StructureId } from "../registry.ts";

/** Each structure's site of interest, as a reusable query. */
const SITES: Record<StructureId, SelectionQuery> = {
  "1crn": within(5, comp(["CYS"])),
  "1tqn": within(5, comp(["HEM"])),
  // Inhibitor (chain A) atoms within 5 Å of angiogenin (chain B).
  "1a4y": and(chain("A"), within(5, chain("B"))),
  // Archaeal lipids and squalene (the bilayer the crystal kept), plus the
  // protein atoms within 4 Å of retinal.
  "1c3w": or(comp(["LI1", "SQU"]), within(4, comp(["RET"]))),
};

const QUERIES = { cysteine: comp(["CYS"]), sulfur: element(16) };

/** Report the atom row under each left press to the page. */
const FocusListener = ({ onPick }: { onPick: (row: number) => void }) => {
  usePicking({ onPick: (hit) => hit && onPick(hit.atom) });
  return null;
};

/** Select + color: a query drawn over a dimmed context. */
export const selectScene = (options: SceneOptions) => {
  const { selectionMode, onSelectionStatus } = options;
  const color = options.fieldMode === "charge"
    ? byCharge({ domain: [-0.8, 0.8] })
    : byElement();
  const focus = options.onFocusPick;
  // Translucent context, so a buried site (a heme pocket) stays visible. With
  // click-to-focus it is also what a click picks.
  const context = (
    <Spacefill
      scale={0.35}
      color={[0.3, 0.33, 0.4, 1]}
      opacity={0.18}
      mode="oit"
      pickable={!!focus}
    />
  );
  return [
    focus
      ? (
        <PickingProvider>
          {context}
          <FocusListener onPick={focus} />
        </PickingProvider>
      )
      : context,
    selectionMode === "all"
      ? (
        <Spacefill
          scale={0.6}
          color={color}
          onSelectionStatus={onSelectionStatus}
        />
      )
      : (
        <BallAndStick
          select={selectionMode === "site"
            ? SITES[options.structure]
            : QUERIES[selectionMode]}
          onSelectionStatus={onSelectionStatus}
          ball={0.35}
          stick={0.28}
          color={color}
        />
      ),
  ];
};
