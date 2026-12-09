import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, McpAppPagesState } from "@t3tools/contracts";
import { readMcpAppReference } from "@t3tools/shared/mcpApp";
import { useAtomValue } from "@effect/atom-react";
import { msg, T, useGT, Var } from "gt-react";
import { RefreshCwIcon } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { McpAppFrameView } from "../components/chat/McpAppFrame";
import { Button } from "../components/ui/button";
import { SidebarInset } from "../components/ui/sidebar";
import { Spinner } from "../components/ui/spinner";
import { WorkspacePageHeader } from "../components/WorkspacePageHeader";
import { isElectron } from "../env";
import { m } from "../i18n/messages";
import { useStableCallback } from "../hooks/useStableCallback";
import { workspaceAreaProps } from "../lib/workspaceFocus";
import { useEnvironmentQuery } from "../state/query";
import { serverEnvironment } from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";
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
import { mcpAppPages, mcpAppPagesConnectionKey } from "./state";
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
  const [pool, setPool] = useState<ReadonlyArray<PooledPageFrame>>([]);
  const [failure, setFailure] = useState<{ readonly key: string; readonly message: string } | null>(
    null,
  );
  const [reopenNonce, setReopenNonce] = useState(0);
  const targetKey = connection === null ? null : poolKey({ environmentId, connection, pageTool });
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
  const openArguments = row === null ? {} : row === undefined ? undefined : row.arguments;
  const openArgumentsJson = openArguments === undefined ? null : JSON.stringify(openArguments);
  // One open per page, row, arguments, and reload generation: a late answer never overwrites newer state.
  const openKey =
    want === undefined ? null : JSON.stringify([wantKey, rowId, openArgumentsJson, reopenNonce]);
  const active = want === undefined ? undefined : pooled;
  const nextPool = nextFramePool(
    pool,
    active,
    keepAliveKeys({ environmentId, connection, state, hidden, pool }),
  );
  if (nextPool !== pool) setPool(nextPool);
  // Leaving a page that failed lets a later visit try again.
  if (failure !== null && failure.key !== openKey) setFailure(null);

  const openPage = useAtomCommand(mcpAppPages.openPage, { reportFailure: false });
  const currentKey = useStableCallback(() => openKey);
  // Every open in flight: coming back to a page before its answer does not call its tool again.
  const opening = useRef(new Set<string>());
  const activeArgumentsJson =
    active === undefined ? null : JSON.stringify(active.toolCall.arguments ?? {});
  const activeMatches =
    active !== undefined &&
    active.rowId === rowId &&
    (openArgumentsJson === null || activeArgumentsJson === openArgumentsJson);
  const needsOpen =
    openKey !== null && openArguments !== undefined && !activeMatches && failure?.key !== openKey;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opening a page calls its tool on the environment; a pooled page shows without one
  useEffect(() => {
    if (
      !needsOpen ||
      openKey === null ||
      want === undefined ||
      openArguments === undefined ||
      opening.current.has(openKey)
    )
      return;
    const key = openKey;
    const target = want;
    opening.current.add(key);
    void openPage({ environmentId, input: { pageTool, arguments: openArguments } })
      .then((result) => {
        // An answer for a page, environment, arguments, or reload the user has since left never shows.
        if (currentKey() !== key) return;
        if (result._tag !== "Success") {
          const error = squashAtomCommandFailure(result);
          setFailure({ key, message: error instanceof Error ? error.message : String(error) });
          return;
        }
        const document = readMcpAppReference(result.value.document);
        if (document === undefined) {
          setFailure({ key, message: m(msg("The server answered without an app document.")) });
          return;
        }
        // Render prunes the pool against the current listing; here only the opened page joins it.
        setPool((current) =>
          nextFramePool(
            current,
            { ...target, document, toolCall: result.value.toolCall },
            new Set(current.map(poolKey)),
          ),
        );
      })
      .finally(() => {
        opening.current.delete(key);
      });
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- The key names everything an open reads.
  }, [needsOpen, openKey]);

  const reopen = () => {
    opening.current.clear();
    pagesQuery.refresh();
    setFailure(null);
    setPool((current) => current.filter((entry) => poolKey(entry) !== wantKey));
    setReopenNonce((count) => count + 1);
  };

  const heading = formatAppPageHeading({
    pageTitle: found?.page.title,
    pageTool,
    rowTitle: row?.title,
  });
  const failed = failure !== null && failure.key === openKey;
  // A row that failed to open hides the frame still showing the previous row.
  const shown = active !== undefined && !failed;
  const status = shown ? null : failed ? (
    <>
      <p>
        <T>
          Unable to open <Var>{heading}</Var>: <Var>{failure.message}</Var>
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
        {nextPool.map((entry) => {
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
