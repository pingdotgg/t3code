import { useGT, T } from "gt-react";
import { lazy, Suspense } from "react";
import { Link, useRouter } from "@tanstack/react-router";
import {
  ArrowUpRightIcon,
  CopyIcon,
  EllipsisIcon,
  FolderInputIcon,
  Trash2Icon,
} from "lucide-react";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { SpacePageSummary } from "@t2code/contracts/spaces";
import { Button } from "../components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../components/ui/menu";
import { duplicateSpacePage } from "./pageActions";
import type { SpaceRecoveryHandle } from "./SpaceRecoveryControls";
import type { SpaceStructureHandle } from "./SpaceStructureControls";

const SpaceStructureControls = lazy(() => import("./SpaceStructureControls"));
const SpaceRecoveryControls = lazy(() => import("./SpaceRecoveryControls"));

interface SpaceLibraryRowActions {
  readonly duplicate: boolean;
  readonly move: boolean;
  readonly trash: boolean;
}
export interface SpaceLibraryRowAction {
  readonly kind: "move" | "trash";
  readonly page: SpacePageSummary;
  readonly nonce: number;
}

export function SpaceLibraryRowMenu({
  environmentId,
  page,
  actions,
  onAct,
}: {
  environmentId: EnvironmentId;
  page: SpacePageSummary;
  actions: SpaceLibraryRowActions;
  onAct: (kind: SpaceLibraryRowAction["kind"], page: SpacePageSummary) => void;
}) {
  const gt = useGT();
  const router = useRouter();
  const label = gt`Actions for ${{ title: page.title || gt`Untitled page` }}`;
  return (
    <Menu>
      <MenuTrigger render={<Button variant="ghost" size="icon-sm" aria-label={label} />}>
        <EllipsisIcon />
      </MenuTrigger>
      <MenuPopup align="end">
        <MenuItem
          render={
            <Link
              to="/spaces/$environmentId/$spaceId/$pageId"
              params={{ environmentId, spaceId: page.spaceId, pageId: page.id }}
              search={{}}
            />
          }
        >
          <ArrowUpRightIcon />
          <T>Open</T>
        </MenuItem>
        {actions.duplicate ? (
          <MenuItem
            onClick={() =>
              void duplicateSpacePage({
                environmentId,
                page,
                includeSubpages: true,
                open: (target) =>
                  void router.navigate({
                    to: "/spaces/$environmentId/$spaceId/$pageId",
                    params: {
                      environmentId: target.environmentId,
                      spaceId: target.spaceId,
                      pageId: target.pageId,
                    },
                    search: {},
                  }),
              })
            }
          >
            <CopyIcon />
            <T>Duplicate</T>
          </MenuItem>
        ) : null}
        <MenuItem disabled={!actions.move} onClick={() => onAct("move", page)}>
          <FolderInputIcon />
          <T>Move to…</T>
        </MenuItem>
        <MenuItem disabled={!actions.trash} onClick={() => onAct("trash", page)}>
          <Trash2Icon />
          <T>Move to trash</T>
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

const alwaysCurrent = () => true;
const openMove = (handle: SpaceStructureHandle | null) => handle?.openMove();
const trashPage = (handle: SpaceRecoveryHandle | null) => handle?.trash();

/** Mounts the move or trash owner for the one row being acted on; the handle fires once it loads. */
export function SpaceLibraryRowHost({
  environmentId,
  action,
  onClose,
}: {
  environmentId: EnvironmentId;
  action: SpaceLibraryRowAction;
  onClose: () => void;
}) {
  const { page } = action;
  return (
    <Suspense fallback={null}>
      {action.kind === "move" ? (
        <SpaceStructureControls
          key={action.nonce}
          ref={openMove}
          target={{ environmentId, spaceId: page.spaceId, pageId: page.id }}
          location={page.location}
          current={alwaysCurrent}
          onClose={onClose}
        />
      ) : (
        <SpaceRecoveryControls
          key={action.nonce}
          ref={trashPage}
          environmentId={environmentId}
          pageId={page.id}
          spaceId={page.spaceId}
          parentPageId={page.location?.kind === "child" ? page.location.parentPageId : null}
        />
      )}
    </Suspense>
  );
}
