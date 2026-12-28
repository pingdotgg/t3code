import { studioApp, type StudioAppId } from "@t3tools/contracts/studio";
import { type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useGT, Var } from "gt-react";
import { AlertTriangleIcon, AppWindowIcon, ExternalLinkIcon } from "lucide-react";

import { requestConfirmDialog } from "~/confirmDialog";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { Button } from "../ui/button";
import { EmptyState } from "../ui/empty-state";
import { Spinner } from "../ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { StudioAgentCursor } from "./StudioAgentCursor";
import { StudioAppSwitcher } from "./StudioAppSwitcher";
import { StudioCreditsButton } from "./StudioCredits";
import { StudioShareMenu } from "./StudioShareMenu";
import { studioCapabilityGaps, studioFramePhase, studioFrameUrl } from "./studioPanelModel";
import { studioSession, useStudioStore } from "./studioStore";
import { openStudioWindow } from "./studioWindow";
import { useFigcraftSignIn } from "./useFigcraftSignIn";
import { useStudioDocument } from "./useStudioDocument";
import { useStudioFrame, useStudioFrameForwarding } from "./useStudioFrame";
import { useStudioInstall } from "./useStudioInstall";

/** One app in the panel: installs it, frames it and connects to it. Keyed by app, so switching replaces it. */
export function StudioAppView(props: {
  readonly environmentId: EnvironmentId;
  readonly scope: string;
  readonly threadId: string | null;
  readonly workspaceRoot: string | null;
  /** The thread whose panel shows the tab; null in a Studio window or while hidden. */
  readonly viewer: ScopedThreadRef | null;
  readonly appId: StudioAppId;
  readonly httpBaseUrl: string;
}) {
  const { environmentId, scope, threadId, workspaceRoot, appId, httpBaseUrl } = props;
  const gt = useGT();
  const view = useOwnerWindow();
  const app = studioApp(appId);
  const documentPath = useStudioStore(
    (store) => studioSession(store.sessions, scope).document?.relativePath ?? null,
  );
  const selectApp = useStudioStore((store) => store.selectApp);
  const install = useStudioInstall(environmentId, appId);

  const {
    state: frameState,
    connection,
    nonce,
    frameRef,
    forwardedRef,
  } = useStudioFrame({
    scope,
    appId,
    documentPath,
    view,
  });
  const studioDocument = useStudioDocument({
    scope,
    environmentId,
    threadId,
    workspaceRoot,
    connection: connection,
    ready: frameState.ready,
  });
  const signIn = useFigcraftSignIn({
    environmentId,
    appId,
    connection: connection,
    ready: frameState.ready,
  });
  useStudioFrameForwarding(forwardedRef, studioDocument.events);

  const gaps = studioCapabilityGaps(frameState);
  const notices = [
    gaps.files
      ? gt`This ${{ app: app.name }} version opens and saves files with your browser, not in the project.`
      : null,
    gaps.api ? gt`Agents can't control this ${{ app: app.name }} version yet.` : null,
    studioDocument.notice,
    signIn.notice,
  ].filter((notice): notice is string => notice !== null);

  const switchApp = async (nextAppId: StudioAppId) => {
    if (frameState.dirty) {
      const message = gt`${{ app: app.name }} has unsaved changes. Discard them and open ${{ next: studioApp(nextAppId).name }}?`;
      const confirmed =
        (await requestConfirmDialog(message, { variant: "destructive" }, view)) ??
        view.confirm(message);
      if (!confirmed) return;
    }
    selectApp(scope, nextAppId);
  };

  const phase = studioFramePhase(frameState);
  const frameUrl =
    install.state.status === "installed"
      ? studioFrameUrl({
          httpBaseUrl,
          basePath: install.state.basePath,
          // A pop-out is an about:blank page: its location says "null", its inherited origin does not.
          hubOrigin: view.origin,
          urlFlags: app.urlFlags,
          nonce: nonce,
        })
      : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b px-2 py-1.5">
        <StudioAppSwitcher activeAppId={appId} onSelect={(next) => void switchApp(next)} />
        <div className="ms-auto flex min-w-0 items-center gap-1.5">
          {studioDocument.documentName !== null ? (
            <span className="truncate text-muted-foreground text-xs" dir="auto">
              {studioDocument.documentName}
            </span>
          ) : null}
          {frameState.dirty ? (
            <span
              role="img"
              aria-label={gt`Unsaved changes`}
              className="size-2 shrink-0 rounded-full bg-foreground/60"
            />
          ) : null}
          {props.viewer ? <StudioShareMenu scope={scope} viewer={props.viewer} /> : null}
          <StudioCreditsButton environmentId={environmentId} />
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={gt`Open in new window`}
                  onClick={() =>
                    openStudioWindow({
                      environmentId,
                      appId,
                      workspaceRoot,
                      // The thread whose Studio this is: the one viewing it, else its owner.
                      owner: props.viewer?.threadId ?? (threadId as ThreadId | null),
                    })
                  }
                >
                  <ExternalLinkIcon />
                </Button>
              }
            />
            <TooltipPopup>
              <T>Open in new window</T>
            </TooltipPopup>
          </Tooltip>
        </div>
      </div>
      {notices.length > 0 ? (
        <div className="flex shrink-0 flex-col gap-0.5 border-b px-3 py-1.5 text-muted-foreground text-xs">
          {notices.map((notice) => (
            <p key={notice}>{notice}</p>
          ))}
        </div>
      ) : null}
      <div className="relative min-h-0 flex-1">
        {frameUrl !== null ? (
          <iframe
            key={frameUrl}
            ref={frameRef}
            src={frameUrl}
            // The server's CSP sandbox, repeated so any page the frame navigates to stays sandboxed.
            sandbox="allow-scripts allow-downloads allow-popups allow-forms"
            title={gt`${{ app: app.name }} in Studio`}
            allow="fullscreen; clipboard-read; clipboard-write"
            className="absolute inset-0 size-full border-0"
          />
        ) : null}
        <StudioAgentCursor scope={scope} />
        {install.state.status === "installing" ? (
          <StudioOverlay>
            <EmptyState
              icon={<Spinner />}
              title={
                <T>
                  Downloading <Var>{app.name}</Var>…
                </T>
              }
              description={<T>First open only.</T>}
            />
          </StudioOverlay>
        ) : install.state.status === "failed" ? (
          <StudioOverlay>
            <EmptyState
              icon={<AlertTriangleIcon />}
              title={
                <T>
                  <Var>{app.name}</Var> could not be installed
                </T>
              }
              description={install.state.message ?? undefined}
              primaryAction={
                <Button size="sm" onClick={install.retry}>
                  <T>Retry</T>
                </Button>
              }
            />
          </StudioOverlay>
        ) : phase === "loading" ? (
          <StudioOverlay>
            <EmptyState
              icon={<Spinner />}
              title={
                <T>
                  Starting <Var>{app.name}</Var>…
                </T>
              }
            />
          </StudioOverlay>
        ) : phase === "failed" ? (
          <StudioOverlay>
            <EmptyState
              icon={<AppWindowIcon />}
              title={
                <T>
                  <Var>{app.name}</Var> failed to start
                </T>
              }
              description={frameState.failure ?? undefined}
            />
          </StudioOverlay>
        ) : null}
      </div>
    </div>
  );
}

function StudioOverlay(props: { readonly children: React.ReactNode }) {
  return (
    <div className="absolute inset-0 flex items-center justify-center bg-background">
      {props.children}
    </div>
  );
}
