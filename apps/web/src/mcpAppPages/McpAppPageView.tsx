import type { EnvironmentId, McpAppPagesState } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT, Var } from "gt-react";
import { RefreshCwIcon } from "lucide-react";
import { useEffect, type ReactNode } from "react";

import { McpAppFrameView } from "../components/chat/McpAppFrame";
import { Button } from "../components/ui/button";
import { SidebarInset } from "../components/ui/sidebar";
import { Spinner } from "../components/ui/spinner";
import { WorkspacePageHeader } from "../components/WorkspacePageHeader";
import { isElectron } from "../env";
import { workspaceAreaProps } from "../lib/workspaceFocus";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useEnvironmentQuery } from "../state/query";
import { serverEnvironment } from "../state/server";
import {
  frameKey,
  keepAliveKeys,
  nextFramePool,
  pageAppId,
  poolKey,
  type PooledPageFrame,
} from "./framePool";
import { MCP_APP_HOST_CONTROLS_CSS } from "./hostControls";
import { formatAppPageHeading, formatAppPageTitle } from "./pageLabels";
import { PageMessageDialog } from "./PageMessageDialog";
import { encodeMcpAppPageOpenKey, mcpAppPages, mcpAppPagesConnectionKey } from "./state";
import { usePageHandlers } from "./usePageHandlers";

const NO_HIDDEN_APPS: ReadonlyArray<string> = [];

function findPage(state: McpAppPagesState | null, pageTool: string) {
  if (state?._tag !== "ready") return undefined;
  for (const app of state.apps) {
    const page = app.pages.find((candidate) => candidate.pageTool === pageTool);
    if (page !== undefined) return { app, page };
  }
  return undefined;
}

function PooledPage(props: {
  readonly entry: PooledPageFrame;
  readonly active: boolean;
  readonly state: McpAppPagesState | null;
  readonly hidden: ReadonlyArray<string>;
}) {
  const { entry } = props;
  const found = findPage(props.state, entry.pageTool);
  const appId = pageAppId(entry.pageTool);
  const { handlers, messageRequest } = usePageHandlers({
    environmentId: entry.environmentId,
    pageTool: entry.pageTool,
    appId,
    active: props.active,
    rowId: entry.rowId,
    toolCall: entry.toolCall,
    state: props.state,
    hidden: props.hidden,
  });
  return (
    <>
      <McpAppFrameView
        environmentId={entry.environmentId}
        target={{ pageTool: entry.pageTool }}
        app={entry.document}
        toolCall={entry.toolCall}
        active={props.active}
        handlers={handlers}
        hostControlsCss={MCP_APP_HOST_CONTROLS_CSS}
      />
      {!props.active || messageRequest === null ? null : (
        <PageMessageDialog
          environmentId={entry.environmentId}
          appTitle={formatAppPageTitle(found?.page.title, appId)}
          request={messageRequest}
        />
      )}
    </>
  );
}

/**
 * An app page outside threads. Opening one calls its tool once; while the user moves between
 * pages, the ones visited stay mounted in the background, so returning to one shows it as it was.
 */
export function McpAppPageView(props: {
  readonly environmentId: EnvironmentId;
  readonly pageTool: string;
  /** A sidebar row of this page: the page opens with the row's arguments. */
  readonly rowId: string | null;
}): ReactNode {
  const { environmentId, pageTool, rowId } = props;
  const gt = useGT();
  useAtomValue(mcpAppPages.pagesChangedListener(environmentId));
  const pagesQuery = useEnvironmentQuery(mcpAppPages.pages({ environmentId, input: {} }));
  const state = pagesQuery.data;
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const connection = settings === null ? null : mcpAppPagesConnectionKey(settings);
  const hidden = settings?.mcpAppPages.hidden ?? NO_HIDDEN_APPS;
  const found = findPage(state, pageTool);
  // Settings hide an app even while the listing that names it is down.
  const appHidden = hidden.includes(pageAppId(pageTool));
  const row =
    rowId === null
      ? null
      : found?.app.rows.find(
          (candidate) => candidate.id === rowId && candidate.pageTool === pageTool,
        );
  const pool = useAtomValue(mcpAppPages.framePool);
  const targetKey = connection === null ? null : poolKey({ environmentId, connection, pageTool });
  const reloadGen = useAtomValue(mcpAppPages.reloadGeneration(targetKey ?? ""));
  const refreshGen = useAtomValue(mcpAppPages.refreshGeneration(targetKey ?? ""));
  const combinedGeneration = reloadGen + refreshGen;
  const pooled = pool.find((entry) => poolKey(entry) === targetKey);
  // While the listing loads or the server cannot be reached, an open page keeps working.
  const listingDown = state === null || state._tag === "unreachable";
  const available = found !== undefined || (listingDown && pooled !== undefined);
  const target =
    connection === null || appHidden || !available
      ? undefined
      : { environmentId, connection, pageTool, rowId };
  // A row that leaves the list, such as one the app just marked done, keeps its open frame.
  const want = row === undefined && pooled?.rowId !== rowId ? undefined : target;
  const wantKey = want === undefined ? null : targetKey;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks the mounted page in the shared page pool registry
  useEffect(() => mcpAppPages.activatePage(appAtomRegistry, wantKey), [wantKey]);
  const openArguments = row === null ? {} : row === undefined ? undefined : row.arguments;
  const openArgumentsJson = openArguments === undefined ? null : JSON.stringify(openArguments);
  const active = want === undefined ? undefined : pooled;
  const activeArgumentsJson =
    active === undefined ? null : JSON.stringify(active.toolCall.arguments ?? {});
  const activeMatches =
    active !== undefined &&
    active.rowId === rowId &&
    (active.refreshGeneration ?? 0) === combinedGeneration &&
    (openArgumentsJson === null || activeArgumentsJson === openArgumentsJson);
  const openKey =
    want !== undefined && openArguments !== undefined && !activeMatches
      ? encodeMcpAppPageOpenKey({
          environmentId: want.environmentId,
          connection: want.connection,
          pageTool: want.pageTool,
          rowId: want.rowId,
          arguments: openArguments,
          reloadGeneration: combinedGeneration,
        })
      : null;
  const openResult = useAtomValue(
    openKey === null ? mcpAppPages.idleOpenResultAtom : mcpAppPages.openedPage(openKey),
  );
  const cachedReadyFrame =
    openKey !== null && openResult._tag === "Success" && openResult.value._tag === "Ready"
      ? openResult.value.frame
      : undefined;
  const displayActive = activeMatches ? active : (cachedReadyFrame ?? active);
  const visiblePool = nextFramePool(
    pool,
    displayActive,
    keepAliveKeys({ environmentId, connection, state, hidden, pool }),
  );
  const failureMessage =
    openKey !== null && openResult._tag === "Success" && openResult.value._tag === "Failed"
      ? openResult.value.message
      : null;

  const reopen = () => {
    pagesQuery.refresh();
    mcpAppPages.reopen(appAtomRegistry, wantKey);
  };

  const heading = formatAppPageHeading({
    pageTitle: found?.page.title,
    pageTool,
    rowTitle: row?.title,
  });
  // A row that failed to open hides the frame still showing the previous row.
  const shown = displayActive !== undefined && failureMessage === null;
  const status = shown ? null : failureMessage !== null ? (
    <>
      <p>
        <T>
          Unable to open <Var>{heading}</Var>: <Var>{failureMessage}</Var>
        </T>
      </p>
      <Button onClick={reopen} size="sm" variant="outline">
        <T>Try again</T>
      </Button>
    </>
  ) : state === null ? (
    pagesQuery.error === null ? (
      <Spinner className="size-5" />
    ) : (
      <p>{pagesQuery.error}</p>
    )
  ) : state._tag === "off" ? (
    <p>
      <T>App pages are off on this environment.</T>
    </p>
  ) : state._tag === "denied" ? (
    <p>
      <T>
        <Var>{state.server}</Var> refused access: <Var>{state.detail}</Var>
      </T>
    </p>
  ) : state._tag === "unreachable" ? (
    <p>
      <T>
        <Var>{state.server}</Var> could not be reached: <Var>{state.detail}</Var>
      </T>
    </p>
  ) : found === undefined ? (
    <p>
      <T>This page is not available.</T>
    </p>
  ) : appHidden ? (
    <p>
      <T>This app is hidden.</T>
    </p>
  ) : row === undefined ? (
    <p>
      <T>This row is not available.</T>
    </p>
  ) : (
    <Spinner className="size-5" />
  );

  return (
    <SidebarInset
      {...workspaceAreaProps("home", 1, heading)}
      role="main"
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background">
        {isElectron ? <WorkspacePageHeader electron /> : null}
        <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-border border-b px-4">
          <h1 className="truncate font-semibold text-foreground text-sm">{heading}</h1>
          <Button
            aria-label={gt`Reload ${{ page: heading }}`}
            onClick={reopen}
            size="xs"
            type="button"
            variant="ghost"
          >
            <RefreshCwIcon className="size-3.5" />
            <T>Reload</T>
          </Button>
        </header>
        {status === null ? null : (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-muted-foreground text-sm">
            {status}
          </div>
        )}
        {visiblePool.map((entry) => {
          const visible = shown && poolKey(entry) === wantKey;
          return (
            <div
              key={frameKey(entry)}
              className={visible ? "flex min-h-0 flex-1 flex-col overflow-hidden" : "hidden"}
            >
              <PooledPage entry={entry} active={visible} state={state} hidden={hidden} />
            </div>
          );
        })}
      </div>
    </SidebarInset>
  );
}
