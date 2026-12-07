import type { LinkedView } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate, useParams } from "@tanstack/react-router";
import { T, Var } from "gt-react";
import { useRef, useState } from "react";

import { useAssetUrlRefresh } from "~/assets/assetUrls";
import { useLongLivedAssetUrl } from "~/assets/longLivedAssetUrls";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "~/components/WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { isElectron } from "~/env";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { usePrimaryEnvironment } from "~/state/environments";
import { primaryServerSettingsAtom } from "~/state/server";
import { Button } from "../ui/button";
import { Empty, EmptyContent, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { SidebarInset } from "../ui/sidebar";
import { Spinner } from "../ui/spinner";
import { LinkedViewIcon } from "./LinkedViewIcon";

// The theme a view reads to look like T3; it gets these again whenever its frame loads.
const THEME_TOKENS = [
  "--background",
  "--foreground",
  "--card",
  "--card-foreground",
  "--muted",
  "--muted-foreground",
  "--primary",
  "--primary-foreground",
  "--accent",
  "--accent-foreground",
  "--border",
  "--ring",
  "--radius",
  "--font-sans",
  "--font-mono",
] as const;

function themeTokens(): Record<string, string> {
  const style = getComputedStyle(document.documentElement);
  return Object.fromEntries(
    THEME_TOKENS.map((name) => [name, style.getPropertyValue(name).trim()]),
  );
}

export function LinkedViewPage() {
  const { viewId } = useParams({ from: "/_chat/views/$viewId" });
  const view = useAtomValue(primaryServerSettingsAtom).linkedViews.find(
    (candidate: LinkedView) => candidate.id === viewId,
  );
  const environmentId = usePrimaryEnvironment()?.environmentId ?? null;
  // The frame keeps the first URL it loads for this view, so later mints do not reload the page.
  const [loaded, setLoaded] = useState<{ viewId: string; src: string } | null>(null);
  const adopted = loaded?.viewId === viewId ? loaded.src : null;
  const url = useLongLivedAssetUrl(view === undefined || adopted !== null ? null : environmentId, {
    _tag: "linked-view",
    viewId,
  });
  if (adopted === null && url._tag === "Success") setLoaded({ viewId, src: url.url });
  const resource = { _tag: "linked-view" as const, viewId };
  const refresh = useAssetUrlRefresh(environmentId, resource);
  const [retrying, setRetrying] = useState(false);
  const retry = () => {
    setRetrying(true);
    void refresh()
      .then((src) => src !== null && setLoaded({ viewId, src }))
      .catch(() => undefined)
      .finally(() => setRetrying(false));
  };
  const frame = useRef<HTMLIFrameElement>(null);
  const navigate = useNavigate();

  // The frame has an opaque origin, so "*" is the only target; it holds nothing but the theme.
  const sendTheme = () =>
    frame.current?.contentWindow?.postMessage({ type: "t3:theme", tokens: themeTokens() }, "*");

  const onMessage = (event: MessageEvent) => {
    if (event.source !== frame.current?.contentWindow) return;
    const data = event.data as { type?: unknown; environmentId?: unknown; threadId?: unknown };
    if (
      data?.type === "t3:open-thread" &&
      typeof data.environmentId === "string" &&
      typeof data.threadId === "string"
    ) {
      void navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: data.environmentId, threadId: data.threadId },
      });
    }
  };

  return (
    <SidebarInset
      {...workspaceAreaProps("linked-view", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <WorkspacePageHeader electron={isElectron} className="relative bg-background">
        <WorkspaceBreadcrumb ariaLabel={view?.label ?? viewId}>
          <WorkspaceBreadcrumbItem current>
            <h1 className="truncate">{view?.label ?? viewId}</h1>
          </WorkspaceBreadcrumbItem>
        </WorkspaceBreadcrumb>
      </WorkspacePageHeader>
      {adopted !== null ? (
        <iframe
          ref={(element) => {
            frame.current = element;
            if (element === null) return;
            const listener = (event: MessageEvent) => onMessage(event);
            window.addEventListener("message", listener);
            return () => window.removeEventListener("message", listener);
          }}
          className="min-h-0 w-full flex-1 border-0 bg-background"
          title={view?.label ?? viewId}
          src={adopted}
          onLoad={sendTheme}
          // Without allow-same-origin the view gets an opaque origin, its own process in
          // Chromium, and no access to T3's storage or credentials.
          sandbox="allow-scripts allow-forms allow-popups"
          referrerPolicy="no-referrer"
        />
      ) : view !== undefined && url._tag !== "Failure" ? (
        <div className="flex min-h-0 flex-1 items-center justify-center">
          <Spinner />
        </div>
      ) : (
        <Empty>
          <EmptyMedia variant="icon">
            <LinkedViewIcon name={view?.icon ?? ""} />
          </EmptyMedia>
          <EmptyHeader>
            <EmptyTitle>
              {view === undefined ? (
                <T>This view is no longer in the server's settings</T>
              ) : (
                <T>
                  <Var>{view.label}</Var> could not be opened
                </T>
              )}
            </EmptyTitle>
          </EmptyHeader>
          {view !== undefined ? (
            <EmptyContent>
              <Button variant="outline" disabled={retrying} onClick={retry}>
                <T>Try again</T>
              </Button>
            </EmptyContent>
          ) : null}
        </Empty>
      )}
    </SidebarInset>
  );
}
