import { useGT } from "gt-react";
import { AuthPreviewOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { PreviewAnnotationPayload } from "@t3tools/contracts/ipc";

import type { ComposerImageAttachment } from "~/composerDraftStore";
import { usePreviewAvailable } from "~/browser/previewRuntime";
import { useEnvironmentScope } from "~/state/session";

import { useExternalBrowserThread } from "./ExternalBrowserApprovals";
import { ExternalBrowserBanner } from "./ExternalBrowserBanner";
import { ExternalBrowserLiveView } from "./ExternalBrowserLiveView";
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
  // A thread bound to the user's own browser never uses a built-in tab, so its panel shows that
  // browser even when the panel opened on one before the binding arrived.
  const inUserBrowser = useExternalBrowserThread(threadRef).state.clientId !== null;
  if (canOperatePreview && inUserBrowser) {
    return (
      <PreviewPanelShell mode={mode}>
        <ExternalBrowserBanner threadRef={threadRef} />
        <ExternalBrowserLiveView threadRef={threadRef} visible={visible} />
      </PreviewPanelShell>
    );
  }
  if (!canOperatePreview || !available) {
    return (
      <PreviewPanelShell mode={mode}>
        <ExternalBrowserBanner threadRef={threadRef} />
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
      <ExternalBrowserBanner threadRef={threadRef} />
      <PreviewView
        threadRef={threadRef}
        {...(tabId !== undefined ? { tabId } : {})}
        configuredUrls={configuredUrls}
        visible={visible}
        {...(onSendAnnotation ? { onSendAnnotation } : {})}
      />
    </PreviewPanelShell>
  );
}
