import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T } from "gt-react";
import { PlugZapIcon, PowerOffIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { useEnvironmentConnectedWithConfig, useEnvironmentHttpBaseUrl } from "~/state/environments";
import { EmptyState } from "../ui/empty-state";
import { StudioAppView } from "./StudioAppView";
import { studioSession, useStudioStore } from "./studioStore";
import { markStudioTabUsed } from "./studioTabs";
import { useStudioEnabled } from "./useStudioEnabled";

/** One Studio tab: an app switcher over every Craft app. */
export function StudioPanel(props: {
  readonly environmentId: EnvironmentId;
  /** The tab's `studioTabScope`, or `studioWindowScope(id)` in a dedicated window. */
  readonly scope: string;
  /** The thread's workspace root, when it has one; workspace files open and save against it. */
  readonly workspaceRoot: string | null;
  /** The owner thread of the tab; null in a dedicated Studio window. */
  readonly threadId: string | null;
  /** False while no panel shows the tab: the app keeps running, hidden. */
  readonly shown: boolean;
  /** The thread whose panel shows the tab, for sharing; null when hidden or in a Studio window. */
  readonly viewer?: ScopedThreadRef | null;
}) {
  const { environmentId } = props;
  const enabled = useStudioEnabled(environmentId);
  const connected = useEnvironmentConnectedWithConfig(environmentId);
  const liveHttpBaseUrl = useEnvironmentHttpBaseUrl(environmentId);
  const appId = useStudioStore((store) => studioSession(store.sessions, props.scope).appId);
  // A reconnect briefly has no base URL; keep the last one so the app's frame is not torn down.
  const [lastBase, setLastBase] = useState({ environmentId, url: liveHttpBaseUrl });
  if (
    liveHttpBaseUrl !== null &&
    (lastBase.url !== liveHttpBaseUrl || lastBase.environmentId !== environmentId)
  )
    setLastBase({ environmentId, url: liveHttpBaseUrl });
  const httpBaseUrl =
    liveHttpBaseUrl ?? (lastBase.environmentId === environmentId ? lastBase.url : null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Feeds the module-level recency that open requests use to pick a Studio tab.
  useEffect(() => {
    if (props.shown) markStudioTabUsed(props.scope);
  }, [props.shown, props.scope]);
  // While disconnected the settings are unknown, so only a connected server's "off" unmounts the
  // app; a running app survives a reconnect.
  const knownOff = connected && !enabled;
  const [appMounted, setAppMounted] = useState(false);
  const showApp = !knownOff && (enabled || appMounted) && httpBaseUrl !== null;
  if (showApp !== appMounted && (showApp || knownOff)) setAppMounted(showApp);

  return (
    <div
      data-studio-panel={props.scope}
      // Never display:none: a hidden tab keeps running and laying out in the keep-alive layer.
      className="flex min-h-0 flex-1 flex-col"
    >
      {knownOff ? (
        <div className="flex flex-1 items-center justify-center">
          <EmptyState
            icon={<PowerOffIcon />}
            title={<T>Studio is off</T>}
            description={<T>Turn it on for this environment in Settings, under Labs.</T>}
          />
        </div>
      ) : showApp ? (
        <StudioAppView
          key={appId}
          environmentId={environmentId}
          scope={props.scope}
          threadId={props.threadId}
          workspaceRoot={props.workspaceRoot}
          viewer={props.viewer ?? null}
          appId={appId}
          httpBaseUrl={httpBaseUrl}
        />
      ) : enabled && httpBaseUrl === null ? (
        <div className="flex flex-1 items-center justify-center">
          <EmptyState
            icon={<PlugZapIcon />}
            title={<T>Studio needs a direct connection to this environment</T>}
          />
        </div>
      ) : null}
    </div>
  );
}
