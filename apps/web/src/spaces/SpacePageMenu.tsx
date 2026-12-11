import { useGT, T } from "gt-react";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { useContext, useState, type RefObject } from "react";
import {
  ArrowUpRightIcon,
  ClipboardCopyIcon,
  CopyIcon,
  CopyMinusIcon,
  EllipsisIcon,
  FileDownIcon,
  FilePlusIcon,
  FolderInputIcon,
  HistoryIcon,
  LayoutTemplateIcon,
  LinkIcon,
  ListChecksIcon,
  PanelRightIcon,
  Redo2Icon,
  Share2Icon,
  BotIcon,
  Trash2Icon,
  Undo2Icon,
} from "lucide-react";
import { Link, useRouter } from "@tanstack/react-router";
import type { SpacePageNavigationTarget } from "@t2code/client-runtime/spaces";
import type { SpaceId, SpacePageSummary } from "@t2code/contracts/spaces";
import { spacesEnvironment } from "../state/spaces";
import { Button } from "../components/ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
import {
  Menu,
  MenuCheckboxItem,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../components/ui/menu";
import { toastManager } from "../components/ui/toast";
import { useMainAppThreadRef, useNavigateToMainApp } from "../components/sidebar/mainAppLocation";
import { useRightPanelStore } from "../rightPanelStore";
import { openSpaceAskAgent } from "./agent/askAgentState";
import { copySpacePageMarkdown, exportSpacePageMarkdown } from "./agent/pageMarkdown";
import {
  duplicateSpacePage,
  saveOpenDocument,
  setSpacePageTemplate,
  useSpacesFeatures,
} from "./pageActions";
import { openSpacePageHistory } from "./history/historyState";
import { agentReviewSupported, openSpaceAgentReview } from "./review/reviewState";
import { usePageFullWidth } from "./pageWidth";
import type { SpaceSavedHistoryHandle } from "./savedHistory";
import { openSpacePageShareDialog } from "./spacePageShareDialogState";
import type { SpaceRecoveryHandle } from "./SpaceRecoveryControls";
import type { SpaceStructureHandle } from "./SpaceStructureControls";

const NO_HISTORY = { undo: false, redo: false };

interface SpacePageMenuProps {
  readonly target: SpacePageNavigationTarget;
  readonly page: SpacePageSummary;
  readonly isRow: boolean;
  readonly isV2: boolean;
  readonly fullPage: boolean;
  readonly peek: boolean;
  readonly history: RefObject<SpaceSavedHistoryHandle | null>;
  readonly structure: RefObject<SpaceStructureHandle | null>;
  readonly recovery: RefObject<SpaceRecoveryHandle | null>;
  readonly liveSpaceId: () => SpaceId | null;
  readonly onOpenPage: (target: SpacePageNavigationTarget) => void;
}

export function SpacePageMenu({
  target,
  page,
  isRow,
  isV2,
  fullPage,
  peek,
  history,
  structure,
  recovery,
  liveSpaceId,
  onOpenPage,
}: SpacePageMenuProps) {
  const gt = useGT();
  const router = useRouter();
  const registry = useContext(RegistryContext);
  const { environmentId } = target;
  const features = useSpacesFeatures(environmentId);
  const canDuplicate = useAtomValue(spacesEnvironment.duplicatePage.permissionAtom(environmentId));
  const canTemplate = useAtomValue(spacesEnvironment.setPageTemplate.permissionAtom(environmentId));
  const canAsk = useAtomValue(spacesEnvironment.askAgent.permissionAtom(environmentId));
  const mainAppThreadRef = useMainAppThreadRef();
  const navigateToMainApp = useNavigateToMainApp();
  const [fullWidth, setFullWidth] = usePageFullWidth(page.id);
  const [availability, setAvailability] = useState(NO_HISTORY);
  const duplicable = features.pageDuplicate === true && !isRow;
  const isTemplate = page.isTemplate === true;
  const openBeside = fullPage ? mainAppThreadRef : null;
  const openFull = !fullPage && !peek;
  const duplicate = (includeSubpages: boolean) =>
    void saveOpenDocument(registry, environmentId, page.id).then(() =>
      duplicateSpacePage({ environmentId, page, includeSubpages, open: onOpenPage, registry }),
    );
  const afterSave = (run: () => unknown) =>
    void saveOpenDocument(registry, environmentId, page.id).then(run);
  return (
    <Menu
      onOpenChange={(open) => {
        if (open) setAvailability(history.current?.availability() ?? NO_HISTORY);
      }}
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <MenuTrigger
              render={<Button variant="ghost" size="icon-sm" aria-label={gt`More actions`} />}
            />
          }
        >
          <EllipsisIcon />
        </TooltipTrigger>
        <TooltipPopup side="bottom">
          <T>More actions</T>
        </TooltipPopup>
      </Tooltip>
      <MenuPopup align="end">
        {features.agentAsk === true ? (
          <MenuItem
            disabled={!canAsk}
            onClick={() => afterSave(() => openSpaceAskAgent({ environmentId, pageId: page.id }))}
          >
            <BotIcon />
            <T>Ask agent…</T>
          </MenuItem>
        ) : null}
        {duplicable ? (
          <>
            <MenuItem disabled={!canDuplicate} onClick={() => duplicate(true)}>
              <CopyIcon />
              <T>Duplicate</T>
            </MenuItem>
            <MenuItem disabled={!canDuplicate} onClick={() => duplicate(false)}>
              <CopyMinusIcon />
              <T>Duplicate without sub-pages</T>
            </MenuItem>
          </>
        ) : null}
        {isV2 && !isRow ? (
          <>
            <MenuItem onClick={() => structure.current?.openMove()}>
              <FolderInputIcon />
              <T>Move to…</T>
            </MenuItem>
            <MenuItem onClick={() => structure.current?.openChild()}>
              <FilePlusIcon />
              <T>Add sub-page</T>
            </MenuItem>
          </>
        ) : null}
        <MenuItem
          onClick={() => {
            const href = router.buildLocation({
              to: "/spaces/$environmentId/$spaceId/$pageId",
              params: target,
              search: target.blockId ? { block: target.blockId } : {},
            }).href;
            void navigator.clipboard
              .writeText(new URL(href, window.location.origin).toString())
              .then(
                () => toastManager.add({ type: "success", title: gt`Link copied` }),
                () => toastManager.add({ type: "error", title: gt`Couldn't copy link` }),
              );
          }}
        >
          <LinkIcon />
          <T>Copy link</T>
        </MenuItem>
        <MenuItem onClick={() => openSpacePageShareDialog({ environmentId, pageId: page.id })}>
          <Share2Icon />
          <T>Share…</T>
        </MenuItem>
        {isV2 ? (
          <>
            <MenuItem
              onClick={() =>
                afterSave(() => copySpacePageMarkdown({ environmentId, pageId: page.id }))
              }
            >
              <ClipboardCopyIcon />
              <T>Copy as Markdown</T>
            </MenuItem>
            <MenuItem
              onClick={() =>
                afterSave(() => exportSpacePageMarkdown({ environmentId, pageId: page.id }))
              }
            >
              <FileDownIcon />
              <T>Export as Markdown</T>
            </MenuItem>
          </>
        ) : null}
        {duplicable ? (
          <MenuItem
            disabled={!canTemplate}
            onClick={() =>
              void setSpacePageTemplate({
                environmentId,
                pageId: page.id,
                template: !isTemplate,
                registry,
              }).then((saved) => {
                if (saved) registry.update(spacesEnvironment.changed(environmentId), (v) => v + 1);
              })
            }
          >
            <LayoutTemplateIcon />
            {isTemplate ? <T>Remove from templates</T> : <T>Mark as template</T>}
          </MenuItem>
        ) : null}
        <MenuCheckboxItem checked={fullWidth} onCheckedChange={setFullWidth}>
          <T>Full width</T>
        </MenuCheckboxItem>
        <MenuSeparator />
        <MenuItem disabled={!availability.undo} onClick={() => history.current?.run("undo")}>
          <Undo2Icon />
          <T>Undo saved change</T>
        </MenuItem>
        <MenuItem disabled={!availability.redo} onClick={() => history.current?.run("redo")}>
          <Redo2Icon />
          <T>Redo saved change</T>
        </MenuItem>
        {features.pageHistory === true ? (
          <MenuItem
            onClick={() =>
              afterSave(() => openSpacePageHistory({ environmentId, pageId: page.id }))
            }
          >
            <HistoryIcon />
            <T>Version history…</T>
          </MenuItem>
        ) : null}
        {agentReviewSupported(features) ? (
          <MenuItem
            onClick={() =>
              afterSave(() => openSpaceAgentReview({ environmentId, pageId: page.id }))
            }
          >
            <ListChecksIcon />
            <T>Review agent changes…</T>
          </MenuItem>
        ) : null}
        {openBeside || openFull ? <MenuSeparator /> : null}
        {openBeside ? (
          <MenuItem
            onClick={() => {
              const spaceId = liveSpaceId();
              if (!spaceId) return;
              useRightPanelStore.getState().openSpacePage(openBeside, { ...target, spaceId });
              void navigateToMainApp();
            }}
          >
            <PanelRightIcon />
            <T>Open beside chat</T>
          </MenuItem>
        ) : null}
        {openFull ? (
          <MenuItem
            render={
              <Link
                to="/spaces/$environmentId/$spaceId/$pageId"
                params={target}
                search={target.blockId ? { block: target.blockId } : {}}
              />
            }
          >
            <ArrowUpRightIcon />
            <T>Open as full page</T>
          </MenuItem>
        ) : null}
        {isV2 ? (
          <>
            <MenuSeparator />
            <MenuItem onClick={() => recovery.current?.trash()}>
              <Trash2Icon />
              <T>Move to trash</T>
            </MenuItem>
            <MenuItem onClick={() => recovery.current?.openTrash()}>
              <T>View trash</T>
            </MenuItem>
          </>
        ) : null}
      </MenuPopup>
    </Menu>
  );
}
