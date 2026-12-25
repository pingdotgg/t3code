import { useEffect, useRef } from "react";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import SpaceRecoveryControls, { type SpaceRecoveryHandle } from "./SpaceRecoveryControls";
import SpaceStructureControls, { type SpaceStructureHandle } from "./SpaceStructureControls";
import type { SpaceTreeRowAction } from "./SpaceTreeRowMenu";

/** Mounts the dialog owners the page menu uses and fires the one action picked from a tree row. */
export default function SpaceTreeRowActions({
  environmentId,
  action,
  onClose,
}: {
  environmentId: EnvironmentId;
  action: SpaceTreeRowAction;
  onClose: () => void;
}) {
  const structure = useRef<SpaceStructureHandle>(null);
  const recovery = useRef<SpaceRecoveryHandle>(null);
  const { kind, page, parentPageId } = action;
  // oxlint-disable-next-line t2code/no-unreasoned-state-sync -- the controls own their dialogs and open only through an imperative handle once mounted.
  useEffect(() => {
    if (kind === "move") structure.current?.openMove();
    else recovery.current?.trash();
  }, [kind]);
  return kind === "move" ? (
    <SpaceStructureControls
      ref={structure}
      target={{ environmentId, spaceId: page.spaceId, pageId: page.id }}
      location={page.location}
      current={() => true}
      onClose={onClose}
    />
  ) : (
    <SpaceRecoveryControls
      ref={recovery}
      environmentId={environmentId}
      pageId={page.id}
      spaceId={page.spaceId}
      parentPageId={parentPageId}
    />
  );
}
