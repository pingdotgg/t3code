import { useGT, T } from "gt-react";
import { useRouter } from "@tanstack/react-router";
import {
  CornerDownRightIcon,
  ExpandIcon,
  LinkIcon,
  MoreHorizontalIcon,
  PanelRightIcon,
  Trash2Icon,
} from "lucide-react";
import { memo } from "react";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { SpacePageId } from "@t2code/contracts/spaces";

import { Menu, MenuItem, MenuPopup, MenuShortcut, MenuTrigger } from "~/components/ui/menu";
import { isMacPlatform } from "~/lib/utils";
import { toastManager } from "~/components/ui/toast";
import type { GridHandlers } from "./tableTypes";

export function CopyLinkItem({
  environmentId,
  spaceId,
  pageId,
}: {
  readonly environmentId: EnvironmentId;
  readonly spaceId: string;
  readonly pageId: string;
}) {
  const gt = useGT();

  const router = useRouter();
  return (
    <MenuItem
      onClick={() => {
        const href = router.buildLocation({
          to: "/spaces/$environmentId/$spaceId/$pageId",
          params: { environmentId, spaceId, pageId },
        }).href;
        void navigator.clipboard.writeText(new URL(href, window.location.origin).toString()).then(
          () => toastManager.add({ type: "success", title: gt`Link copied` }),
          () => toastManager.add({ type: "error", title: gt`Couldn't copy link` }),
        );
      }}
    >
      <LinkIcon />
      <T>Copy link</T>
    </MenuItem>
  );
}

const REVEAL =
  "opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100 data-popup-open:opacity-100";
const BUTTON =
  "inline-flex h-5 items-center justify-center gap-1 rounded-sm border bg-background px-1 text-xs text-muted-foreground outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

/** Open and the row menu on the title cell; visible on row hover or focus. */
export const RowActions = memo(function RowActions({
  pageId,
  spaceId,
  environmentId,
  canTrash,
  grid,
}: {
  readonly pageId: SpacePageId;
  readonly spaceId: string;
  readonly environmentId: EnvironmentId;
  readonly canTrash: boolean;
  readonly grid: GridHandlers;
}) {
  const gt = useGT();

  return (
    <span className="ms-auto flex shrink-0 items-center gap-0.5 ps-1">
      <button
        type="button"
        tabIndex={-1}
        aria-label={gt`Open row`}
        className={`${BUTTON} ${REVEAL}`}
        onClick={(event) => {
          event.stopPropagation();
          grid.open(pageId);
        }}
      >
        <ExpandIcon className="size-3" />
        <T>Open</T>
      </button>
      <Menu>
        <MenuTrigger
          render={
            <button
              type="button"
              aria-label={gt`Row actions`}
              aria-keyshortcuts="Shift+F10 ContextMenu"
              tabIndex={-1}
              className={`${BUTTON} w-5 ${REVEAL}`}
              onClick={(event) => event.stopPropagation()}
            />
          }
        >
          <MoreHorizontalIcon className="size-3.5" />
        </MenuTrigger>
        <MenuPopup align="end">
          <MenuItem onClick={() => grid.open(pageId)}>
            <ExpandIcon />
            <T>Open</T>
            <MenuShortcut>{isMacPlatform(navigator.platform) ? "⌘↵" : gt`Ctrl+Enter`}</MenuShortcut>
          </MenuItem>
          <MenuItem onClick={() => grid.open(pageId, "side_peek")}>
            <PanelRightIcon />
            <T>Open in side peek</T>
          </MenuItem>
          <MenuItem onClick={() => grid.open(pageId, "full_page")}>
            <ExpandIcon />
            <T>Open as full page</T>
          </MenuItem>
          <CopyLinkItem environmentId={environmentId} spaceId={spaceId} pageId={pageId} />
          {grid.canSubItems && canTrash ? (
            <MenuItem onClick={() => grid.addSubItem(pageId)}>
              <CornerDownRightIcon />
              <T>Add sub-item</T>
            </MenuItem>
          ) : null}
          {canTrash ? (
            <MenuItem variant="destructive" onClick={() => grid.trash(pageId)}>
              <Trash2Icon />
              Delete
            </MenuItem>
          ) : null}
        </MenuPopup>
      </Menu>
    </span>
  );
});
