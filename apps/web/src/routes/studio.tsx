import { createFileRoute, notFound, redirect } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useEffect, useState } from "react";

import { APP_DISPLAY_NAME } from "../branding";
import { StudioWindowAutomationHost } from "../components/studio/StudioAutomationHosts";
import { StudioPanel } from "../components/studio/StudioPanel";
import { StudioWindowOwnerMenu } from "../components/studio/StudioWindowOwnerMenu";
import { studioWindowScope, useStudioStore } from "../components/studio/studioStore";
import {
  parseStudioWindowSearch,
  type StudioWindowSearch,
} from "../components/studio/studioWindow";
import { useStudioWindowOwnerStore } from "../components/studio/studioWindowOwner";
import { useEnvironmentConnectedWithConfig } from "../state/environments";

// A dedicated Studio window: shell-less, but behind the same auth as the app. Each has its own id.
export const Route = createFileRoute("/studio")({
  validateSearch: (search: Record<string, unknown>): Partial<StudioWindowSearch> =>
    parseStudioWindowSearch(search) ?? {},
  beforeLoad: ({ context, search }) => {
    if (
      context.authGateState.status !== "authenticated" &&
      context.authGateState.status !== "hosted-static"
    ) {
      throw redirect({ to: "/pair", replace: true });
    }
    if (search.environmentId === undefined || search.windowId === undefined) throw notFound();
    return {
      studioEnvironmentId: search.environmentId,
      studioScope: studioWindowScope(search.windowId),
      studioWorkspaceRoot: search.cwd ?? null,
    };
  },
  // Once, not in beforeLoad: that runs again on invalidate and would undo a later app choice.
  onEnter: ({ search }) => {
    if (search.windowId === undefined || search.environmentId === undefined) return;
    if (search.app !== undefined) {
      useStudioStore.getState().selectApp(studioWindowScope(search.windowId), search.app);
    }
    useStudioWindowOwnerStore.getState().load(search.windowId, search.environmentId);
  },
  component: StudioWindowRoute,
});

function StudioWindowRoute() {
  const {
    studioEnvironmentId: environmentId,
    studioScope: scope,
    studioWorkspaceRoot: workspaceRoot,
  } = Route.useRouteContext();
  const gt = useGT();
  const connected = useEnvironmentConnectedWithConfig(environmentId);
  // Once the app is up it stays mounted through reconnects: remounting reloads it and loses
  // unsaved work.
  const [started, setStarted] = useState(connected);
  if (connected && !started) setStarted(true);
  const title = gt`Studio`;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- names the browser window; the app's title writer skips this route
  useEffect(() => {
    document.title = `${title} - ${APP_DISPLAY_NAME}`;
  }, [title]);

  return (
    <div className="flex h-dvh min-h-0 flex-col bg-background text-foreground">
      <header className="flex h-10 shrink-0 items-center gap-2 border-b ps-4 pe-2 text-sm font-medium">
        {title}
        <div className="ms-auto flex min-w-0 items-center gap-1.5">
          <StudioWindowOwnerMenu environmentId={environmentId} />
        </div>
      </header>
      {started ? <StudioWindowAutomationHost environmentId={environmentId} scope={scope} /> : null}
      {started && !connected ? (
        <p role="status" className="shrink-0 border-b px-4 py-1.5 text-xs text-muted-foreground">
          {gt`Reconnecting to this environment. Saves fail until it is back.`}
        </p>
      ) : null}
      {started ? (
        <StudioPanel
          environmentId={environmentId}
          scope={scope}
          workspaceRoot={workspaceRoot}
          threadId={null}
          shown
        />
      ) : (
        <p className="m-auto text-sm text-muted-foreground">
          {gt`Waiting for this environment to connect.`}
        </p>
      )}
    </div>
  );
}
