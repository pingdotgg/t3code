import { useAtomSet, useAtomValue } from "@effect/atom-react";
import type { GitHistoryRepository, GitHistoryWorkingTree } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { GitBranchIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { resolveShortcutCommand } from "~/keybindings";
import { cn } from "~/lib/utils";
import { focusMainWindowWorkspace } from "~/popout/popoutWindows";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { useEnvironment } from "~/state/environments";
import { gitHistory } from "~/state/gitHistory";
import { useEnvironmentQuery } from "~/state/query";
import { vcsEnvironment } from "~/state/vcs";
import { useAtomCommand } from "~/state/use-atom-command";
import { PortalContainerProvider } from "../ui/portal-container";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { ConflictBanner } from "./ConflictBanner";
import { ConsoleTab } from "./ConsoleTab";
import { useGitMutation } from "./gitConsoleStore";
import { HistoryNotice } from "./HistoryControls";
import { LocalChangesTab } from "./LocalChangesTab";
import { LogTab } from "./LogTab";
import {
  getRememberedGitTab,
  setRememberedGitTab,
  type GitToolTab,
  type HistoryTarget,
} from "./windows";

export function HistoryWorkspace({
  target,
  container,
}: {
  readonly target: HistoryTarget;
  readonly container: HTMLElement;
}) {
  const gt = useGT();
  const environment = useEnvironment(target.environmentId);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const setRevision = useAtomSet(gitHistory.revision(target));
  const refreshVcs = useAtomCommand(vcsEnvironment.refreshStatus, {
    reportFailure: false,
    reportDefect: false,
  });
  const [activeTab, setActiveTab] = useState<GitToolTab>(() => getRememberedGitTab(target));
  const [inspectConflictPath, setInspectConflictPath] = useState<string | null>(null);
  const rootRef = useRef<HTMLElement>(null);

  const selectTab = (tab: GitToolTab) => {
    setActiveTab(tab);
    setRememberedGitTab(target, tab);
  };

  const refreshAll = () => {
    setRevision((rev) => rev + 1);
    if (vcsEnvironment.refreshStatus) {
      void refreshVcs({
        environmentId: target.environmentId,
        input: { cwd: target.cwd, omitResult: true },
      });
    }
  };

  const mutation = useGitMutation(target, refreshAll);

  const repoQuery = useEnvironmentQuery(
    gitHistory.repository({
      environmentId: target.environmentId,
      input: { cwd: target.cwd },
    }),
  );

  const hasWorkingTreeAtom = typeof gitHistory.workingTree === "function";
  const workingTreeQuery = useEnvironmentQuery(
    hasWorkingTreeAtom
      ? gitHistory.workingTree({
          environmentId: target.environmentId,
          input: { cwd: target.cwd },
        })
      : null,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- handles git.toggleWindow inside the child window so Alt+9 returns focus to the main workspace
  useEffect(() => {
    const win = rootRef.current?.ownerDocument.defaultView;
    if (!win || win === window) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const cmd = resolveShortcutCommand(event, keybindings, {
        context: {
          terminalFocus: false,
          terminalOpen: false,
          previewFocus: false,
          previewOpen: false,
          editableFocus: false,
          modelPickerOpen: false,
        },
      });
      if (cmd === "git.toggleWindow") {
        event.preventDefault();
        if (!event.repeat) focusMainWindowWorkspace();
      }
    };
    win.addEventListener("keydown", onKeyDown);
    return () => win.removeEventListener("keydown", onKeyDown);
  }, [keybindings]);

  const localChangeCount =
    (workingTreeQuery.data?.changes.length ?? 0) + (workingTreeQuery.data?.unversioned.length ?? 0);

  return (
    <PortalContainerProvider value={container}>
      <SharedTooltipProvider>
        <main
          ref={rootRef}
          className="flex h-screen min-h-0 flex-col overflow-hidden bg-background text-foreground"
        >
          {environment?.connection.phase !== "connected" ? (
            <HistoryNotice
              message={gt("Environment disconnected. Reconnect it to refresh Git state.")}
            />
          ) : null}
          {repoQuery.error ? (
            <HistoryNotice message={repoQuery.error} retry={repoQuery.refresh} />
          ) : null}

          {repoQuery.data ? (
            <>
              <GitWindowHeader
                target={target}
                repository={repoQuery.data}
                environmentLabel={environment?.label ?? target.environmentId}
                activeTab={activeTab}
                localChangeCount={localChangeCount}
                onSelectTab={selectTab}
              />

              {activeTab !== "console" ? (
                <ConflictBanner
                  target={target}
                  conflict={workingTreeQuery.data?.conflict ?? null}
                  canMutate={mutation.canMutate}
                  pending={mutation.pending}
                  runMutation={mutation.runMutation}
                  onInspectFile={(filePath) => {
                    setInspectConflictPath(filePath);
                    selectTab("local-changes");
                  }}
                />
              ) : null}

              <GitWindowBody
                activeTab={activeTab}
                target={target}
                repository={repoQuery.data}
                container={container}
                workingTree={workingTreeQuery.data}
                workingTreePending={workingTreeQuery.isPending}
                workingTreeError={workingTreeQuery.error}
                canMutate={mutation.canMutate}
                mutationPending={mutation.pending}
                runMutation={mutation.runMutation}
                onRefresh={refreshAll}
                inspectConflictPath={inspectConflictPath}
                onClearInspectPath={() => setInspectConflictPath(null)}
              />
            </>
          ) : (
            <HistoryNotice message={gt("Loading repository…")} />
          )}
        </main>
      </SharedTooltipProvider>
    </PortalContainerProvider>
  );
}

function GitWindowHeader(props: {
  readonly target: HistoryTarget;
  readonly repository: GitHistoryRepository;
  readonly environmentLabel: string;
  readonly activeTab: GitToolTab;
  readonly localChangeCount: number;
  readonly onSelectTab: (tab: GitToolTab) => void;
}) {
  const gt = useGT();
  const branchBadge = props.repository.branch
    ? props.repository.branch
    : props.repository.head
      ? `${gt("Detached")} @ ${props.repository.head.slice(0, 8)}`
      : gt("No commits");

  const tabs: readonly { id: GitToolTab; label: string; badge?: number }[] = [
    {
      id: "local-changes",
      label: gt("Local Changes"),
      ...(props.localChangeCount > 0 ? { badge: props.localChangeCount } : {}),
    },
    { id: "log", label: gt("Log") },
    { id: "console", label: gt("Console") },
  ];

  return (
    <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b bg-background px-3 py-1.5">
      <div className="flex min-w-0 items-center gap-2">
        <GitBranchIcon size={16} className="shrink-0 text-primary" aria-hidden />
        <h1 className="truncate text-xs font-semibold">{props.target.name}</h1>
        <span className="rounded bg-primary/15 px-1.5 py-0.5 font-mono text-2xs font-medium text-primary">
          {branchBadge}
        </span>
        <span className="hidden truncate text-2xs text-muted-foreground sm:inline">
          {`${props.environmentLabel} · `}
          <bdi dir="ltr">{props.repository.root}</bdi>
        </span>
      </div>

      <div role="tablist" aria-label={gt("Git tool tabs")} className="flex items-center gap-1">
        {tabs.map((tab) => {
          const selected = props.activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={selected}
              onClick={() => props.onSelectTab(tab.id)}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
                selected
                  ? "bg-accent text-foreground shadow-xs"
                  : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
              )}
            >
              <span>{tab.label}</span>
              {tab.badge !== undefined ? (
                <span className="rounded-full bg-primary/20 px-1.5 py-px font-mono text-3xs font-semibold text-primary tabular-nums">
                  {tab.badge}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>
    </header>
  );
}

function GitWindowBody(props: {
  readonly activeTab: GitToolTab;
  readonly target: HistoryTarget;
  readonly repository: GitHistoryRepository;
  readonly container: HTMLElement;
  readonly workingTree: GitHistoryWorkingTree | null;
  readonly workingTreePending: boolean;
  readonly workingTreeError: string | null;
  readonly canMutate: boolean;
  readonly mutationPending: boolean;
  readonly runMutation: ReturnType<typeof useGitMutation>["runMutation"];
  readonly onRefresh: () => void;
  readonly inspectConflictPath: string | null;
  readonly onClearInspectPath: () => void;
}) {
  if (props.activeTab === "local-changes") {
    return (
      <LocalChangesTab
        target={props.target}
        workingTree={props.workingTree}
        workingTreePending={props.workingTreePending}
        workingTreeError={props.workingTreeError}
        canMutate={props.canMutate}
        mutationPending={props.mutationPending}
        runMutation={props.runMutation}
        onRefresh={props.onRefresh}
        requestedInspectPath={props.inspectConflictPath}
        onClearInspectPath={props.onClearInspectPath}
      />
    );
  }
  if (props.activeTab === "console") {
    return <ConsoleTab target={props.target} />;
  }
  return (
    <LogTab
      target={props.target}
      repository={props.repository}
      container={props.container}
      canMutate={props.canMutate}
      mutationPending={props.mutationPending}
      runMutation={props.runMutation}
      onRefresh={props.onRefresh}
    />
  );
}
