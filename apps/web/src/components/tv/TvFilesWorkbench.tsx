import { useAtom, useAtomSet, useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { scopeProjectRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  AuthFilesystemReadScope,
  type ProjectId,
  type ScopedThreadRef,
  type VcsStatusResult,
} from "@t3tools/contracts";
import { msg, T, useGT, useMessages } from "gt-react";
import { ArrowLeftIcon, GitBranchIcon, RefreshCwIcon } from "lucide-react";
import { startTransition, useState } from "react";
import { ProjectFavicon } from "../ProjectFavicon";
import { useOpenThreadFamily } from "../ThreadRouteView";
import { cn, randomUUID } from "~/lib/utils";
import { useProject, useQuietThreadShell, useThreadStatus } from "~/state/entities";
import { useEnvironmentQuery, type EnvironmentQueryView } from "~/state/query";
import { reviewEnvironment } from "~/state/review";
import { revisionedQuery } from "@t3tools/client-runtime/state/revisionedQuery";
import { useEnvironmentScope } from "~/state/session";
import { vcsEnvironment } from "~/state/vcs";
import { TV_ACTION, TV_GLASS, TV_MUTED, TvButton } from "./TvControls";
import { TvWorkbenchEditor, type TvEditorMode } from "./TvWorkbenchEditor";
import {
  TvWorkbenchExplorer,
  tvWorkbenchKey,
  tvWorkbenchRevision,
  tvWorkbenchTreeState,
} from "./TvWorkbenchExplorer";
import { TvWorkbenchGit, TvWorkbenchHistory } from "./TvWorkbenchGit";
import { useTvPreferences, type TvWorkbenchLayout } from "./tvPreferences";
import { tvWorkbenchDrafts } from "./tvWorkbenchDrafts";

const LAYOUTS = [
  { id: "ide", label: msg("Three-column studio") },
  { id: "wide-split", label: msg("Wide Split") },
  { id: "split-deck", label: msg("Split deck") },
] as const;

export function TvFilesWorkbench({
  thread,
  projectId,
}: {
  thread: ScopedThreadRef | null;
  projectId: ProjectId | null;
}) {
  const gt = useGT();
  const shell = useQuietThreadShell(thread);
  const threadStatus = useThreadStatus(thread);
  useOpenThreadFamily(thread, shell === null);
  const project = useProject(
    thread && shell ? scopeProjectRef(thread.environmentId, shell.projectId) : null,
  );
  const canRead = useEnvironmentScope(thread?.environmentId ?? null, AuthFilesystemReadScope);
  const [preferences, setPreferences] = useTvPreferences();
  const { workbenchLayout: layout } = preferences;
  const m = useMessages();
  const valid =
    thread && shell && project && !shell.deletedAt && (!projectId || projectId === project.id);

  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col gap-3" data-workbench-layout={layout}>
      <header className={`${TV_GLASS} flex flex-wrap items-center gap-x-4 gap-y-2 px-3 py-2`}>
        {thread ? (
          <Link
            to="/tv/$environmentId/$threadId"
            params={thread}
            className={`${TV_ACTION} min-h-10 text-tv-small`}
          >
            <ArrowLeftIcon className="size-4" aria-hidden="true" /> <T>Back to conversation</T>
          </Link>
        ) : (
          <Link to="/tv" className={`${TV_ACTION} min-h-10 text-tv-small`}>
            <ArrowLeftIcon className="size-4" aria-hidden="true" /> <T>Back to conversations</T>
          </Link>
        )}
        <div className="min-w-0 flex-1 basis-44">
          <h1 className="text-tv-base font-semibold">
            <T>Files and Git workbench</T>
          </h1>
          {valid ? (
            <p className={`${TV_MUTED} flex min-w-0 items-center gap-2 text-tv-small`}>
              <ProjectFavicon project={project} className="size-4 shrink-0" />
              <span className="truncate">{project.title}</span>
            </p>
          ) : null}
        </div>
        <div role="group" aria-label={gt`Workbench layout`} className="flex flex-wrap gap-1.5">
          {LAYOUTS.map(({ id, label }) => (
            <TvButton
              compact
              key={id}
              aria-pressed={id === layout}
              onClick={() => setPreferences({ ...preferences, workbenchLayout: id })}
            >
              {m(label)}
            </TvButton>
          ))}
        </div>
      </header>
      {valid && canRead ? (
        <TvWorkbenchCheckout
          key={scopedThreadKey(thread)}
          thread={thread}
          shell={shell}
          project={project}
          layout={layout}
        />
      ) : (
        <p
          role="status"
          className={`${TV_GLASS} grid flex-1 place-items-center p-5 text-center ${TV_MUTED}`}
        >
          {!thread ||
          threadStatus === "deleted" ||
          (shell && projectId && shell.projectId !== projectId)
            ? gt`Open the workbench from a conversation with a project.`
            : !shell || !project
              ? gt`Waiting for the thread from its host…`
              : gt`This connection cannot browse workspace files.`}
        </p>
      )}
    </section>
  );
}

function TvWorkbenchCheckout({
  thread,
  shell,
  project,
  layout,
}: {
  thread: ScopedThreadRef;
  shell: EnvironmentThreadShell;
  project: EnvironmentProject;
  layout: TvWorkbenchLayout;
}) {
  const cwd = shell.worktreePath ?? project.workspaceRoot;
  const status = useEnvironmentQuery(
    vcsEnvironment.status({ environmentId: thread.environmentId, input: { cwd } }),
  );
  const root = status.data?.workingTree.rootPath ?? cwd;
  if (status.isPending && !status.data) {
    return (
      <p role="status" className={`${TV_GLASS} p-3 text-tv-small ${TV_MUTED}`}>
        <T>Loading Git status…</T>
      </p>
    );
  }
  return (
    <TvWorkbenchPanes
      key={root}
      cwd={root}
      thread={thread}
      project={project}
      layout={layout}
      status={status}
    />
  );
}

function TvWorkbenchPanes({
  cwd,
  thread,
  project,
  layout,
  status,
}: {
  cwd: string;
  thread: ScopedThreadRef;
  project: EnvironmentProject;
  layout: TvWorkbenchLayout;
  status: EnvironmentQueryView<VcsStatusResult | null>;
}) {
  const gt = useGT();
  const { environmentId } = thread;
  const target = { environmentId, cwd };
  const checkoutKey = tvWorkbenchKey(target);
  const [revision, setRevision] = useAtom(tvWorkbenchRevision(checkoutKey));
  const setTree = useAtomSet(tvWorkbenchTreeState(checkoutKey));
  const draftPaths = Object.keys(useAtomValue(tvWorkbenchDrafts(checkoutKey)));
  const [tabs, setTabs] = useState(() => draftPaths);
  const [active, setActive] = useState<string | null>(() => draftPaths[0] ?? null);
  const [modeChoice, setModeChoice] = useState<TvEditorMode | "diff">(() =>
    draftPaths.length > 0 ? "edit" : "code",
  );
  const mode = modeChoice === "diff" ? (layout === "wide-split" ? "split" : "unified") : modeChoice;
  const repo = status.data?.isRepo === true;
  const previewInput = { cwd, sourceKind: "working-tree", metadataOnly: true } as const;
  const changes = status.data?.workingTree.files ?? [];
  const commits = useEnvironmentQuery(
    repo
      ? revisionedQuery(
          reviewEnvironment.branchCommits({ environmentId, input: { cwd } }),
          revision,
        )
      : null,
  );
  const preview = useEnvironmentQuery(
    repo && changes.length > 0
      ? revisionedQuery(
          reviewEnvironment.diffPreview({ environmentId, input: previewInput }),
          revision,
        )
      : null,
  );
  const stats = preview.data?.sources.find((source) => source.kind === "working-tree")?.files ?? [];
  const changeByPath = new Map(stats.map((file) => [file.path, file]));
  const activeChange = active ? changeByPath.get(active) : undefined;
  const changed =
    active !== null && (activeChange !== undefined || changes.some((file) => file.path === active));

  function open(path: string, nextMode: "code" | "diff") {
    startTransition(() => {
      setTabs((current) => (current.includes(path) ? current : [...current, path]));
      setActive(path);
      setModeChoice(nextMode);
    });
  }
  function close(path: string) {
    const index = tabs.indexOf(path);
    const remaining = tabs.filter((tab) => tab !== path);
    setTabs(remaining);
    if (path === active) {
      setActive(remaining[index] ?? remaining[index - 1] ?? null);
      setModeChoice("code");
    }
  }
  function refresh() {
    setTree((tree) => ({ ...tree, offset: 0 }));
    setRevision(randomUUID());
    status.refresh();
  }

  return (
    <div
      className={cn(
        "grid min-h-0 min-w-0 flex-1 grid-cols-[minmax(10rem,0.7fr)_minmax(0,2fr)] gap-3",
        layout === "ide" &&
          "grid-cols-[minmax(11rem,0.85fr)_minmax(0,1.9fr)_minmax(16rem,1.05fr)] grid-rows-[minmax(0,1fr)]",
        layout === "wide-split" && "grid-rows-[minmax(0,1fr)_minmax(9.5rem,0.39fr)]",
        layout === "split-deck" && "grid-rows-[minmax(0,1.65fr)_minmax(10rem,1fr)]",
      )}
    >
      <div
        data-workbench-explorer
        className={cn(
          "flex min-h-0 min-w-0 flex-col gap-2",
          layout === "split-deck" && "row-span-2",
        )}
      >
        <div className={`${TV_GLASS} flex min-w-0 items-center gap-2 px-2 py-1`}>
          <GitBranchIcon className="size-4 shrink-0 text-(--silk-violet)" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate font-mono text-tv-small">
            {status.data?.refName ?? gt`No branch`}
          </span>
          <TvButton compact aria-label={gt`Refresh workbench`} onClick={refresh}>
            <RefreshCwIcon className="size-4" aria-hidden="true" />
          </TvButton>
        </div>
        <TvWorkbenchExplorer
          target={target}
          revision={revision}
          changes={changes}
          changeByPath={changeByPath}
          active={active}
          onOpen={open}
        />
        {layout === "split-deck" && repo ? (
          <div className={`${TV_GLASS} shrink-0 p-2`}>
            <TvWorkbenchHistory commits={commits} />
          </div>
        ) : null}
      </div>
      <TvWorkbenchEditor
        target={target}
        thread={thread}
        revision={revision}
        tabs={tabs}
        active={active}
        mode={mode}
        changed={changed}
        change={activeChange}
        onActivate={(path) => startTransition(() => setActive(path))}
        onClose={close}
        onMode={(nextMode) => startTransition(() => setModeChoice(nextMode))}
        onSaved={refresh}
      />
      <TvWorkbenchGit
        layout={layout}
        target={target}
        thread={thread}
        projectId={project.id}
        status={status}
        commits={commits}
        revision={revision}
        onChanged={refresh}
        onOpenChange={(path) => open(path, "diff")}
      />
    </div>
  );
}
