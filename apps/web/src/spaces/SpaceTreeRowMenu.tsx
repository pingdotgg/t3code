import { useGT, T } from "gt-react";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { CopyIcon, EllipsisIcon, FolderInputIcon, Trash2Icon } from "lucide-react";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { SpacePageId, SpacePageSummary } from "@t2code/contracts/spaces";
import { Button } from "../components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../components/ui/menu";
import { spacesEnvironment, useSpacesAvailability } from "../state/spaces";
import { duplicateSpacePage, useSpacesFeatures } from "./pageActions";

export interface SpaceTreeRowAction {
  readonly id: number;
  readonly kind: "move" | "trash";
  readonly page: SpacePageSummary;
  readonly parentPageId: SpacePageId | null;
}

export function SpaceTreeRowMenu({
  environmentId,
  page,
  parentPageId,
  version,
  tabIndex,
  onAction,
  onNavigate,
}: {
  environmentId: EnvironmentId;
  page: SpacePageSummary;
  parentPageId: SpacePageId | null;
  version: 1 | 2;
  tabIndex: number;
  onAction: (action: Pick<SpaceTreeRowAction, "kind" | "page" | "parentPageId">) => void;
  onNavigate: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const features = useSpacesFeatures(environmentId);
  const writable = useSpacesAvailability(environmentId) === "writable";
  const canDuplicate = useAtomValue(spacesEnvironment.duplicatePage.permissionAtom(environmentId));
  const canMove = useAtomValue(spacesEnvironment.movePage.permissionAtom(environmentId));
  const canTrash = useAtomValue(spacesEnvironment.trashPage.permissionAtom(environmentId));
  const title = page.title || gt`Untitled page`;
  const duplicate = features.pageDuplicate === true;
  const move = version === 2 && page.location !== undefined;
  const trash = version === 2 && features.recovery === true;
  if (!duplicate && !move && !trash) return null;
  const copy = (includeSubpages: boolean) =>
    void duplicateSpacePage({
      environmentId,
      page,
      includeSubpages,
      open: (target) => {
        onNavigate();
        void navigate({
          to: "/spaces/$environmentId/$spaceId/$pageId",
          params: {
            environmentId: target.environmentId,
            spaceId: target.spaceId,
            pageId: target.pageId,
          },
          search: {},
        });
      },
    });
  return (
    <span className="opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 has-data-popup-open:opacity-100 pointer-coarse:opacity-100">
      <Menu>
        <MenuTrigger
          render={
            <Button
              data-space-action
              tabIndex={tabIndex}
              variant="ghost"
              size="icon-xs"
              aria-label={gt`Page actions for ${{ title }}`}
            />
          }
        >
          <EllipsisIcon />
        </MenuTrigger>
        <MenuPopup align="end">
          {duplicate ? (
            <>
              <MenuItem disabled={!writable || !canDuplicate} onClick={() => copy(true)}>
                <CopyIcon />
                <T>Duplicate</T>
              </MenuItem>
              {page.hasChildren === false ? null : (
                <MenuItem disabled={!writable || !canDuplicate} onClick={() => copy(false)}>
                  <CopyIcon />
                  <T>Duplicate without sub-pages</T>
                </MenuItem>
              )}
            </>
          ) : null}
          {move ? (
            <MenuItem
              disabled={!writable || !canMove}
              onClick={() => onAction({ kind: "move", page, parentPageId })}
            >
              <FolderInputIcon />
              <T>Move to…</T>
            </MenuItem>
          ) : null}
          {trash ? (
            <MenuItem
              disabled={!writable || !canTrash}
              onClick={() => onAction({ kind: "trash", page, parentPageId })}
            >
              <Trash2Icon />
              <T>Move to trash</T>
            </MenuItem>
          ) : null}
        </MenuPopup>
      </Menu>
    </span>
  );
}
