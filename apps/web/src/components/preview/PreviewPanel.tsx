import { T, useGT } from "gt-react";
import {
  AuthPreviewOperateScope,
  type PreviewAnnotationPayload,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useId, useState } from "react";

import type { ComposerImageAttachment } from "~/composerDraftStore";
import { usePreviewAvailable } from "~/browser/previewRuntime";
import { cn } from "~/lib/utils";
import { useEnvironmentScope } from "~/state/session";

import { NetworkInspectorPanel } from "./network/NetworkInspectorPanel";
import { emptyTabNetworkState } from "./network/networkState";
import { PreviewPanelShell, type PreviewPanelMode } from "./PreviewPanelShell";
import { PreviewView } from "./PreviewView";

interface Props {
  mode: PreviewPanelMode;
  threadRef: ScopedThreadRef;
  tabId?: string | null;
  configuredUrls?: ReadonlyArray<string> | undefined;
  visible: boolean;
  onSendAnnotation?: (
    annotation: PreviewAnnotationPayload,
    image: ComposerImageAttachment | null,
  ) => void;
}

type PreviewSurfaceTab = "browser" | "network";

// The panel is presented empty and disabled until a capture bridge exists. These
// no-ops are only reachable if a control escapes `disabled`; they never invent data.
const captureUnavailable = () => {};

/*
 * Integration point for the desktop CDP capture hook (E10). There is no network
 * stream in the web preview today: apps/desktop/src/preview/network/CDP_HOOK.md
 * routes `Network.requestWillBeSent`, `Network.responseReceived`,
 * `Network.loadingFinished` and `Network.loadingFailed` from the Manager's single
 * `BrowserControlSession.onMessage` into a tab-keyed registry, then publishes a
 * `NetworkInspectorTabSnapshot` (apps/desktop/src/preview/network/types.ts) over
 * the desktop preview bridge. Feed that snapshot's requests/overrides here and
 * route the panel's add/remove/toggle callbacks back to the same registry once
 * the bridge event exists. Until then, requests stay empty — never synthesised.
 */
function NetworkInspectorSurface() {
  const gt = useGT();
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0 border-b border-border/60 bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
        <p>
          <T>Live network capture is not connected in this build.</T>
        </p>
        <p className="mt-0.5">
          {gt`Requests appear here when the desktop preview bridge publishes a NetworkInspectorTabSnapshot for this tab.`}
        </p>
      </div>
      <NetworkInspectorPanel
        requests={emptyTabNetworkState.requests}
        overrides={emptyTabNetworkState.overrides}
        onAddOverride={captureUnavailable}
        onRemoveOverride={captureUnavailable}
        onToggleOverride={captureUnavailable}
        disabled
      />
    </div>
  );
}

export function PreviewPanel({
  mode,
  threadRef,
  tabId,
  configuredUrls,
  visible,
  onSendAnnotation,
}: Props) {
  const available = usePreviewAvailable(threadRef.environmentId);
  const gt = useGT();
  const canOperatePreview = useEnvironmentScope(threadRef.environmentId, AuthPreviewOperateScope);
  const [surfaceTab, setSurfaceTab] = useState<PreviewSurfaceTab>("browser");
  const tabIdBase = useId();
  const browserTabId = `${tabIdBase}-browser`;
  const networkTabId = `${tabIdBase}-network`;
  const browserPanelId = `${tabIdBase}-browser-panel`;
  const networkPanelId = `${tabIdBase}-network-panel`;

  if (!canOperatePreview || !available) {
    return (
      <PreviewPanelShell mode={mode}>
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
          <p className="max-w-sm text-sm text-muted-foreground">
            {canOperatePreview
              ? gt`Preview is only available in the T3 Code desktop app.`
              : gt`Pair this client again with preview access to control browser previews.`}
          </p>
        </div>
      </PreviewPanelShell>
    );
  }

  return (
    <PreviewPanelShell mode={mode}>
      <div
        role="tablist"
        aria-label={gt`Browser panel views`}
        className="flex h-9 shrink-0 items-center gap-1 border-b border-border px-2"
      >
        <button
          type="button"
          role="tab"
          id={browserTabId}
          aria-controls={browserPanelId}
          aria-selected={surfaceTab === "browser"}
          className={cn(
            "cursor-pointer rounded-md px-2.5 py-1 text-xs",
            surfaceTab === "browser"
              ? "bg-muted text-foreground"
              : "text-muted-foreground hover:text-foreground",
          )}
          onClick={() => setSurfaceTab("browser")}
        >
          <T>Browser</T>
        </button>
        <button
          type="button"
          role="tab"
          id={networkTabId}
          aria-controls={networkPanelId}
          aria-selected={surfaceTab === "network"}
          className={cn(
            "cursor-pointer rounded-md px-2.5 py-1 text-xs",
            surfaceTab === "network"
              ? "bg-muted text-foreground"
              : "text-muted-foreground hover:text-foreground",
          )}
          onClick={() => setSurfaceTab("network")}
        >
          <T>Network</T>
        </button>
      </div>
      {surfaceTab === "browser" ? (
        <div
          role="tabpanel"
          id={browserPanelId}
          aria-labelledby={browserTabId}
          className="flex min-h-0 flex-1 flex-col"
        >
          <PreviewView
            threadRef={threadRef}
            {...(tabId !== undefined ? { tabId } : {})}
            configuredUrls={configuredUrls}
            visible={visible}
            {...(onSendAnnotation ? { onSendAnnotation } : {})}
          />
        </div>
      ) : (
        <div
          role="tabpanel"
          id={networkPanelId}
          aria-labelledby={networkTabId}
          className="flex min-h-0 flex-1 flex-col"
        >
          <NetworkInspectorSurface />
        </div>
      )}
    </PreviewPanelShell>
  );
}
