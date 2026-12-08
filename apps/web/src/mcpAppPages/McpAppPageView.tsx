import type { McpAppCallToolResult } from "@t3tools/client-runtime/mcp-apps";
import { mcpAppPagesConnectionKey } from "@t3tools/client-runtime/state/mcp-apps";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, McpAppPagesState } from "@t3tools/contracts";
import { readMcpAppReference, type McpAppReference } from "@t3tools/shared/mcpApp";
import { useAtomValue } from "@effect/atom-react";
import { msg, T, useGT, Var } from "gt-react";
import { RefreshCwIcon } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { McpAppFrameView, type McpAppToolCall } from "../components/chat/McpAppFrame";
import { Button } from "../components/ui/button";
import { SidebarInset } from "../components/ui/sidebar";
import { Spinner } from "../components/ui/spinner";
import { WorkspacePageHeader } from "../components/WorkspacePageHeader";
import { isElectron } from "../env";
import { m } from "../i18n/messages";
import { useStableCallback } from "../hooks/useStableCallback";
import { workspaceAreaProps } from "../lib/workspaceFocus";
import { mcpAppEnvironment } from "../state/mcpApps";
import { useEnvironmentQuery } from "../state/query";
import { serverEnvironment } from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";
import { frameKey, keepAliveKeys, nextFramePool, poolKey, type PooledPageFrame } from "./framePool";
import { formatAppPageHeading, formatAppPageTitle } from "./pageLabels";
import { PageMessageDialog } from "./PageMessageDialog";
import { usePageHandlers } from "./usePageHandlers";

const NO_HIDDEN_APPS: ReadonlyArray<string> = [];

interface OpenedPage {
  readonly key: string;
  readonly document: McpAppReference;
  readonly toolCall: McpAppToolCall;
}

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
  const appId = found?.app.id ?? entry.pageTool.split(".")[0] ?? entry.pageTool;
  const { handlers, messageRequest } = usePageHandlers({
    environmentId: entry.environmentId,
    pageTool: entry.pageTool,
    appId,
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
      />
      <PageMessageDialog
        environmentId={entry.environmentId}
        appTitle={formatAppPageTitle(found?.page.title, appId)}
        request={messageRequest}
      />
    </>
  );
}

/**
 * An app page outside threads. Opening one calls its tool once; pages the user has visited stay
 * mounted in the background, so returning to one shows it as it was.
 */
export function McpAppPageView(props: {
  readonly environmentId: EnvironmentId;
  readonly pageTool: string;
  /** A sidebar row of this page: the page opens with the row's arguments. */
  readonly rowId: string | null;
}): ReactNode {
  const { environmentId, pageTool, rowId } = props;
  const gt = useGT();
  const pagesQuery = useEnvironmentQuery(mcpAppEnvironment.pages({ environmentId, input: {} }));
  const state = pagesQuery.data;
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const connection = settings === null ? null : mcpAppPagesConnectionKey(settings);
  const hidden = settings?.mcpAppPages.hidden ?? NO_HIDDEN_APPS;
  const found = findPage(state, pageTool);
  const appHidden = found !== undefined && (found.app.hidden || hidden.includes(found.app.id));
  const row =
    rowId === null
      ? null
      : found?.app.rows.find(
          (candidate) => candidate.id === rowId && candidate.pageTool === pageTool,
        );
  const want =
    found === undefined || appHidden || connection === null || row === undefined
      ? undefined
      : { environmentId, connection, pageTool, rowId };
  const wantKey = want === undefined ? null : poolKey(want);
  // One open per page and row: a late answer for another one never shows.
  const openKey = want === undefined ? null : JSON.stringify([wantKey, rowId]);

  const [pool, setPool] = useState<ReadonlyArray<PooledPageFrame>>([]);
  const [opened, setOpened] = useState<OpenedPage | null>(null);
  const [failure, setFailure] = useState<{ readonly key: string; readonly message: string } | null>(
    null,
  );
  const pooled = pool.find((entry) => poolKey(entry) === wantKey);
  const fresh = opened !== null && opened.key === openKey ? opened : null;
  const active =
    want === undefined
      ? undefined
      : fresh === null
        ? pooled
        : { ...want, document: fresh.document, toolCall: fresh.toolCall };
  const nextPool = nextFramePool(
    pool,
    active,
    keepAliveKeys({ environmentId, connection, state, hidden }),
  );
  if (nextPool !== pool) setPool(nextPool);

  const openPage = useAtomCommand(mcpAppEnvironment.openPage, { reportFailure: false });
  const currentKey = useStableCallback(() => openKey);
  const opening = useRef<string | null>(null);
  const needsOpen =
    openKey !== null &&
    (pooled === undefined || pooled.rowId !== rowId) &&
    fresh === null &&
    failure?.key !== openKey;
  const openArguments = row?.arguments ?? {};
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opening a page calls its tool on the environment; a pooled page shows without one
  useEffect(() => {
    if (!needsOpen || openKey === null || opening.current === openKey) return;
    const key = openKey;
    opening.current = key;
    void openPage({ environmentId, input: { pageTool, arguments: openArguments } }).then(
      (result) => {
        if (opening.current === key) opening.current = null;
        // An answer for a page, environment or pages server the user has since left never shows.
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
        setOpened({
          key,
          document,
          toolCall: {
            arguments: result.value.toolCall.arguments,
            result: result.value.toolCall.result as McpAppCallToolResult,
          },
        });
      },
    );
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- The key names everything an open reads.
  }, [needsOpen, openKey]);

  const reopen = () => {
    pagesQuery.refresh();
    opening.current = null;
    setOpened(null);
    setFailure(null);
    setPool((current) => current.filter((entry) => poolKey(entry) !== wantKey));
  };

  const heading = formatAppPageHeading({
    pageTitle: found?.page.title,
    pageTool,
    rowTitle: row?.title,
  });
  const shown = active !== undefined;
  const status = shown ? null : failure !== null && failure.key === openKey ? (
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
            <T>Sync</T>
          </Button>
        </header>
        {status === null ? null : (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-muted-foreground text-sm">
            {status}
          </div>
        )}
        {nextPool.map((entry) => {
          const visible = poolKey(entry) === wantKey;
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
