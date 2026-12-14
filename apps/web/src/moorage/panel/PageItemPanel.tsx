/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { XIcon } from "lucide-react";
import { Suspense, useEffect, useEffectEvent } from "react";

import { PreviewPanelShell } from "~/components/preview/PreviewPanelShell";
import { Button } from "~/components/ui/button";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { isEditableFocused } from "~/lib/editableFocus";
import { registerCommands } from "~/shortcuts/dispatcher";
import type { WorkRowView } from "../products/model";
import { useProducts } from "../products/store";
import { Gone, ItemWindow, WorkItemView } from "./MoorageSurfaceContent";
import { setOpenMode, useOpenMode } from "./openMode";
import { findItem } from "./workItem";
import type { WhereActions } from "./WorkItemWhere";

/** Where the page's open item stands. It covers the list where there is no room for both. */
export function useItemPlace(openKey: string | null) {
  const remembered = useOpenMode();
  const narrow = useMediaQuery("max-lg");
  if (openKey === null) return null;
  return { mode: remembered, narrow, covers: narrow || remembered === "full" };
}

const OVERLAY = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]';

/** The item the page's address names, beside its list, over it, or in a window. */
export function PageItemPanel({
  openKey,
  place: { mode, narrow, covers },
  list,
  onMove,
  onClose,
  ...where
}: WhereActions & {
  /** The open item, as `project:number`. */
  readonly openKey: string;
  readonly place: NonNullable<ReturnType<typeof useItemPlace>>;
  readonly list: ReadonlyArray<WorkRowView>;
  readonly onMove: (row: WorkRowView) => void;
  readonly onClose: () => void;
}) {
  const row = findItem(useProducts(), openKey);
  const inWindow = mode === "modal" && !narrow && row !== undefined;
  const escape = useEffectEvent((event: KeyboardEvent) => {
    // A dialog or menu closes itself first, and so does a window that holds the item.
    if (event.key !== "Escape" || event.defaultPrevented || inWindow) return false;
    if (isEditableFocused(event.target)) return false;
    if (event.target instanceof Element && event.target.closest(OVERLAY)) return false;
    event.preventDefault();
    onClose();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Escape works wherever the focus is, so the window's key dispatcher hears it
  useEffect(() => registerCommands({}, { onKeyDown: (event) => escape(event) }), []);

  const content = row ? (
    <Suspense>
      <WorkItemView
        row={row}
        list={list}
        mode={narrow ? null : mode}
        covers={narrow}
        onMode={setOpenMode}
        onMove={onMove}
        onClose={onClose}
        {...where}
      />
    </Suspense>
  ) : (
    <div className="flex items-start justify-between p-1">
      <Gone>This item is gone.</Gone>
      <Button size="icon-sm" variant="ghost" aria-label="Close item" onClick={onClose}>
        <XIcon />
      </Button>
    </div>
  );
  if (inWindow)
    return (
      <ItemWindow row={row} onClose={onClose}>
        {content}
      </ItemWindow>
    );
  return (
    <PreviewPanelShell
      mode="inline"
      workspaceArea
      workspaceLabel="Open item"
      maximized={covers}
      widthStorageKey="moorage:products-panel-width"
      defaultWidth={typeof window === "undefined" ? 640 : Math.floor(window.innerWidth * 0.45)}
      restoreFocusOnUnmount={(origin) =>
        origin ?? document.querySelector<HTMLElement>(`[data-work-item="${CSS.escape(openKey)}"]`)
      }
    >
      {content}
    </PreviewPanelShell>
  );
}
