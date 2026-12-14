import { useAtomValue } from "@effect/atom-react";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";

import { RightPanelTabs } from "~/components/RightPanelTabs";
import { useSidebarMobile } from "~/components/ui/sidebar";
import { isElectron } from "~/env";
import { isTerminalFocused } from "~/lib/terminalFocus";
import {
  selectSelectedRightPanelSurface,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "~/rightPanelStore";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { MoorageSurfaceContent, WorkItemSurface } from "./MoorageSurfaceContent";
import { useOpenMode } from "./openMode";

/** Each Project's own right panel, a fixed ref as T3 Code's pull request list has. */
export function projectPanelRef(slug: string) {
  return scopeThreadRef(EnvironmentId.make("products-panel"), ThreadId.make(`project:${slug}`));
}
type PanelRef = ReturnType<typeof projectPanelRef>;

const NONE = new Set<string>();
const NO_LABELS = new Map<string, string>();

function getShortcutContext() {
  return {
    terminalFocus: isTerminalFocused(),
    terminalOpen: false,
    previewFocus: false,
    previewOpen: false,
    modelPickerOpen: false,
    isWeb: !isElectron,
    isDesktop: isElectron,
  };
}

export function useProductsPanel(PRODUCTS_PANEL_REF: PanelRef) {
  const state = useRightPanelStore((store) =>
    selectThreadRightPanelState(store.byThreadKey, PRODUCTS_PANEL_REF),
  );
  const selected = useRightPanelStore((store) =>
    selectSelectedRightPanelSurface(store.byThreadKey, PRODUCTS_PANEL_REF),
  );
  // A phone has no room for a list beside the panel, so an opened item takes the whole page.
  const { isMobile } = useSidebarMobile();
  const surface = state.isOpen && selected?.kind === "moorage" ? selected : null;
  // A modal item leaves the page beside it as it is, with no panel.
  const modal = useOpenMode() === "modal" && !isMobile && surface?.view === "work-item";
  return {
    surface,
    surfaces: state.surfaces,
    modal,
    maximized: surface !== null && !modal && (isMobile || state.maximized === true),
  };
}

/** T3 Code's resizable right panel, holding Moorage tabs beside a Products page. */
export function ProductsRightPanel({
  panelRef: PRODUCTS_PANEL_REF,
}: {
  readonly panelRef: PanelRef;
}) {
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const { surface, surfaces, modal, maximized } = useProductsPanel(PRODUCTS_PANEL_REF);
  if (surface === null) return null;
  if (modal) return <WorkItemSurface surface={surface} threadRef={PRODUCTS_PANEL_REF} />;
  const store = () => useRightPanelStore.getState();
  return (
    <RightPanelTabs
      mode="inline"
      open
      maximized={maximized}
      keybindings={keybindings}
      getShortcutContext={getShortcutContext}
      widthStorageKey="moorage:products-panel-width"
      defaultWidth={typeof window === "undefined" ? 640 : Math.floor(window.innerWidth * 0.45)}
      surfaces={surfaces}
      environmentId={null}
      activeSurfaceId={surface.id}
      pendingSurfaceIds={NONE}
      previewSessions={{}}
      desktopByTabId={{}}
      terminalLabelsById={NO_LABELS}
      onActivate={(next) => store().activateSurface(PRODUCTS_PANEL_REF, next.id)}
      onCloseSurface={(next) => store().closeSurfaces(PRODUCTS_PANEL_REF, [next.id])}
      onCloseSelectedSurfaces={(list) =>
        store().closeSurfaces(
          PRODUCTS_PANEL_REF,
          list.map((entry) => entry.id),
        )
      }
      onCloseOtherSurfaces={(next) => store().closeOtherSurfaces(PRODUCTS_PANEL_REF, next.id)}
      onCloseSurfacesToRight={(next) => store().closeSurfacesToRight(PRODUCTS_PANEL_REF, next.id)}
      onCloseAllSurfaces={() => store().closeAllSurfaces(PRODUCTS_PANEL_REF)}
      onMoveSurfaces={(ids, target) => store().moveSurfaces(PRODUCTS_PANEL_REF, ids, target)}
      onCopyFilePath={() => undefined}
      onAddBrowser={() => undefined}
      onAddBrowserInProfile={() => undefined}
      onAddTerminal={() => undefined}
      onAddDiff={() => undefined}
      onAddFiles={() => undefined}
      onAddPullRequest={() => undefined}
      onAddPullRequests={() => undefined}
      onAddDevice={() => undefined}
      browserAvailable={false}
      terminalAvailable={false}
      diffAvailable={false}
      filesAvailable={false}
      pullRequestAvailable={false}
      pullRequestsAvailable={false}
      deviceAvailable={false}
    >
      <MoorageSurfaceContent surface={surface} threadRef={PRODUCTS_PANEL_REF} />
    </RightPanelTabs>
  );
}
