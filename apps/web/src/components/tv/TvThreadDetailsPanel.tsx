import { Popover } from "@base-ui/react/popover";
import { Tabs } from "@base-ui/react/tabs";
import { visibleThreadPullRequests } from "@t3tools/client-runtime/thread-pull-requests";
import { TvLinkedItemsPanel } from "./TvLinkedItemsPanel";
import { dismissTvOverlayOnClick, useTvBackHandler } from "./tvOverlayBack";
import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  AuthOrchestrationOperateScope,
  type OrchestrationV2Subagent,
  type ProjectScript,
  type ScopedThreadRef,
  type ServerProvider,
} from "@t3tools/contracts";
import { projectScriptTerminalInput } from "@t3tools/shared/projectScripts";
import * as Schema from "effect/Schema";
import { T, useGT, useMessages } from "gt-react";
import { FolderGit2Icon, GitBranchIcon, SlidersHorizontalIcon } from "lucide-react";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { useState } from "react";
import { useClientSettings } from "~/hooks/useSettings";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { newThreadId } from "~/lib/utils";
import { useEnvironment } from "~/state/environments";
import { useEnvironmentScope } from "~/state/session";
import { terminalEnvironment } from "~/state/terminal";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { useEnvironmentQuery } from "~/state/query";
import { vcsEnvironment } from "~/state/vcs";
import { GitActionsControl } from "../GitActionsControl";
import { ThreadAutomationsPanel } from "../chat/ThreadAutomationsPanel";
import { resolveThreadDetailsVisibility, THREAD_DETAILS_ITEMS } from "../chat/threadDetailsItems";
import { useDiscoveredLocalServers } from "../preview/useDiscoveredLocalServers";
import { usePreviewSession } from "../preview/usePreviewSession";
import { useThreadPreviewState } from "~/previewStateStore";
import { resolveExternalServerUrl } from "~/browser/browserTargetResolver";
import { useT3ProjectFileState } from "~/hooks/useT3ProjectFileScripts";
import { useThreadTerminalActions } from "../terminal/useThreadTerminalActions";
import { TV_ACTION, TV_GLASS, TV_MUTED, TvButton, TvDetail, TvModal } from "./TvControls";
import { TvTelemetry } from "./TvTelemetry";
import { TvSubagents } from "./TvSubagents";

const VisibilitySchema = Schema.Record(Schema.String, Schema.Boolean);
const NO_VISIBILITY_OVERRIDES: typeof VisibilitySchema.Type = {};

interface TvDetailsProps {
  thread: ScopedThreadRef;
  shell: EnvironmentThreadShell;
  project: EnvironmentProject;
  allThreads: readonly EnvironmentThreadShell[];
  provider: ServerProvider | undefined;
  subagentTasks: readonly OrchestrationV2Subagent[];
}

export function TvThreadDetailsPanel({
  thread,
  shell,
  project,
  allThreads,
  provider,
  subagentTasks,
}: TvDetailsProps) {
  const gt = useGT();
  const messages = useMessages();
  const environment = useEnvironment(thread.environmentId);
  const desktopVisibility = useClientSettings(resolveThreadDetailsVisibility);
  const [overrides, setOverrides] = useLocalStorage(
    "t3.tv.details.v1",
    NO_VISIBILITY_OVERRIDES,
    VisibilitySchema,
  );
  const [sideChats, setSideChats] = useState(false);
  const [tab, setTab] = useState<"details" | "linked">("details");
  const links = visibleThreadPullRequests(shell.pullRequests);
  const linkedCount = links.length + (shell.issues?.length ?? 0);
  const [displayItems, setDisplayItems] = useState(false);
  const dismissDisplayItems = () => setDisplayItems(false);
  useTvBackHandler(displayItems, dismissDisplayItems);
  const visible = { ...desktopVisibility, context: true, usage: true, ...overrides };
  const path = shell.worktreePath ?? project.workspaceRoot;
  const linkedPr = shell.linkedPullRequest ?? shell.branchPullRequest ?? shell.pullRequests[0];
  const children = allThreads.filter(
    (child) =>
      child.environmentId === thread.environmentId &&
      child.lineage.parentThreadId === thread.threadId &&
      !child.deletedAt,
  );
  const subagents = children.filter((child) => child.lineage.relationshipToParent === "subagent");

  return (
    <aside
      aria-label={gt("Thread details")}
      className={`${TV_GLASS} silk-hairline-top flex w-[clamp(14rem,22vw,36rem)] shrink-0 flex-col overflow-hidden`}
    >
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-(--silk-soft-edge) p-3">
        <h2 className="min-w-0 font-semibold text-tv-ink">
          <T>Thread details</T>
        </h2>
        {tab === "details" ? (
          <Popover.Root
            open={displayItems}
            onOpenChange={(next, details) => {
              if (details.reason === "outside-press") details.cancel();
              else setDisplayItems(next);
            }}
          >
            <Popover.Trigger render={<TvButton compact className="shrink-0" />}>
              <SlidersHorizontalIcon className="size-4" />
              <T>Display items</T>
            </Popover.Trigger>
            <Popover.Portal>
              <Popover.Backdrop
                className="fixed inset-0 z-50 [-webkit-app-region:no-drag]"
                onPointerDown={(event) => event.preventDefault()}
                onClick={(event) => dismissTvOverlayOnClick(event, dismissDisplayItems)}
              />
              <Popover.Positioner align="end" sideOffset={8} className="z-50">
                <Popover.Popup
                  aria-label={gt("Display items")}
                  data-slot="popover-popup"
                  className="max-h-[min(75dvh,var(--available-height))] min-w-60 overflow-auto rounded-2xl p-2 text-lg"
                >
                  {THREAD_DETAILS_ITEMS.filter((item) => item.id !== "openIn").map((item) => (
                    <label
                      key={item.id}
                      className="flex min-h-12 cursor-pointer items-center justify-between gap-3 rounded-lg px-2 hover:bg-(--silk-surface-hover) focus-within:bg-(--silk-surface-hover)"
                    >
                      {messages(item.label)}
                      <input
                        type="checkbox"
                        className="size-5 accent-(--silk-violet)"
                        checked={visible[item.id]}
                        onChange={(event) => {
                          const checked = event.currentTarget.checked;
                          setOverrides((previous) => ({ ...previous, [item.id]: checked }));
                        }}
                      />
                    </label>
                  ))}
                </Popover.Popup>
              </Popover.Positioner>
            </Popover.Portal>
          </Popover.Root>
        ) : null}
      </header>
      <Tabs.Root value={tab} onValueChange={setTab} className="flex min-h-0 flex-1 flex-col">
        <Tabs.List
          aria-label={gt("Thread details")}
          className="grid shrink-0 grid-cols-2 gap-1 border-b border-(--silk-soft-edge) p-2"
        >
          <Tabs.Tab value="details" render={<TvButton compact aria-pressed={tab === "details"} />}>
            <T>Details</T>
          </Tabs.Tab>
          <Tabs.Tab value="linked" render={<TvButton compact aria-pressed={tab === "linked"} />}>
            <T>Linked items</T>
            {linkedCount > 0 ? (
              <span className="rounded-full bg-(--silk-surface-selected) px-1.5 font-mono">
                {linkedCount}
              </span>
            ) : null}
          </Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="linked" className="flex min-h-0 flex-1 flex-col">
          <TvLinkedItemsPanel thread={thread} project={project} shell={shell} links={links} />
        </Tabs.Panel>
        <Tabs.Panel value="details" className="flex min-h-0 flex-1 flex-col">
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-3">
            {visible.environment ? (
              <TvDetail title={gt("Environment and worktree")}>
                <p className="font-semibold">{environment?.label ?? thread.environmentId}</p>
                <p className={`${TV_MUTED} font-mono text-tv-small break-all`}>{path}</p>
              </TvDetail>
            ) : null}
            {visible.scripts ? (
              <TvScripts thread={thread} scripts={project.scripts} path={path} />
            ) : null}
            {visible.branch ? (
              <TvDetail title={gt("Branch and pull request")}>
                <p className="flex items-center gap-2 font-mono text-tv-small break-all">
                  <GitBranchIcon className="size-4 shrink-0 text-(--silk-violet)" />
                  {shell.branch ?? <T>No branch</T>}
                </p>
                {linkedPr ? (
                  <Link
                    to="/tv/pull-requests"
                    search={{
                      selectedUrl: linkedPr.url,
                      environmentId: thread.environmentId,
                      projectId: project.id,
                    }}
                    className={TV_ACTION}
                  >
                    <PullRequestGlyph.pullRequest className="size-4" />
                    {gt("PR #{number}", { number: linkedPr.number })}
                  </Link>
                ) : null}
              </TvDetail>
            ) : null}
            {visible.gitActions || visible.changes ? (
              <TvGit
                thread={thread}
                path={path}
                project={project}
                showActions={visible.gitActions}
                showChanges={visible.changes}
              />
            ) : null}
            {visible.servers ? <TvRunningServers thread={thread} /> : null}
            {visible.automations ? (
              <TvDetail title={gt("Automations")}>
                <ThreadAutomationsPanel
                  environmentId={thread.environmentId}
                  threadId={thread.threadId}
                />
              </TvDetail>
            ) : null}
            {visible.lineage ? (
              <TvDetail title={gt("Thread lineage")}>
                <TvSubagents thread={thread} shells={subagents} tasks={subagentTasks} />
                {shell.lineage.parentThreadId ? (
                  <Link
                    className={TV_ACTION}
                    to="/tv/$environmentId/$threadId"
                    params={{
                      environmentId: thread.environmentId,
                      threadId: shell.lineage.parentThreadId,
                    }}
                  >
                    <T>Parent thread</T>
                  </Link>
                ) : null}
              </TvDetail>
            ) : null}
            {visible.sideChats ? (
              <TvButton
                className="mb-3 w-full justify-start"
                aria-expanded={sideChats}
                onClick={() => setSideChats(!sideChats)}
              >
                <T>Side chats</T>
              </TvButton>
            ) : null}
          </div>
          {visible.context || visible.usage ? (
            <footer className="max-h-[55%] shrink-0 overflow-y-auto overscroll-contain border-t border-(--silk-soft-edge) bg-(--silk-surface-glass) px-3 py-2 [&>section:last-child]:border-b-0 [&>section:last-child]:pb-0">
              <TvTelemetry
                thread={thread}
                shell={shell}
                provider={provider}
                showContext={visible.context}
                showUsage={visible.usage}
              />
            </footer>
          ) : null}
          {sideChats && visible.sideChats ? (
            <TvSideChats
              thread={thread}
              chats={children.filter((child) => child.lineage.sideChat)}
              onClose={() => setSideChats(false)}
            />
          ) : null}
        </Tabs.Panel>
      </Tabs.Root>
    </aside>
  );
}

function TvScripts({
  thread,
  scripts,
  path,
}: {
  thread: ScopedThreadRef;
  scripts: readonly ProjectScript[];
  path: string;
}) {
  const gt = useGT();
  const canOpen = useAtomValue(terminalEnvironment.open.permissionAtom(thread.environmentId));
  const canWrite = useAtomValue(terminalEnvironment.write.permissionAtom(thread.environmentId));
  const canRun = canOpen && canWrite;
  const terminals = useThreadTerminalActions(thread);
  const projectFile = useT3ProjectFileState(thread.environmentId, path);
  const scriptsToShow = [
    ...scripts,
    ...projectFile.scripts
      .filter((script) => !scripts.some((saved) => saved.name === script.name))
      .map((script) => ({ ...script, id: `file:${script.name}` })),
  ];
  const [running, setRunning] = useState<string | null>(null);
  const [started, setStarted] = useState<string | null>(null);
  async function run(script: (typeof scriptsToShow)[number]) {
    if (!canRun || running) return;
    const launched = terminals.launchTerminal({
      place: () => {},
      stopOnSettle: script.stopOnSettle ?? false,
    });
    if (!launched) return;
    setRunning(script.id);
    const opened = await launched.result;
    if (opened._tag === "Success") {
      const written = await terminals.writeToTerminal(
        launched.terminalId,
        projectScriptTerminalInput(script.command),
      );
      if (written?._tag === "Success") setStarted(script.name);
    }
    setRunning(null);
  }
  return (
    <TvDetail title={gt("Project scripts")}>
      {scriptsToShow.length ? (
        <div className="flex flex-wrap gap-2">
          {scriptsToShow.map((script) => (
            <TvButton
              key={script.id}
              disabled={!canRun || running !== null}
              onClick={() => void run(script)}
            >
              {script.name}
            </TvButton>
          ))}
        </div>
      ) : (
        <p className={TV_MUTED}>
          <T>No project scripts configured</T>
        </p>
      )}
      {started ? (
        <p className={TV_MUTED} role="status">
          {gt("Started {script}", { script: started })}
        </p>
      ) : null}
    </TvDetail>
  );
}

function TvGit({
  thread,
  path,
  project,
  showActions,
  showChanges,
}: {
  thread: ScopedThreadRef;
  path: string;
  project: EnvironmentProject;
  showActions: boolean;
  showChanges: boolean;
}) {
  const gt = useGT();
  const [changes, setChanges] = useState(false);
  const { data: status } = useEnvironmentQuery(
    vcsEnvironment.status({ environmentId: thread.environmentId, input: { cwd: path } }),
  );
  return (
    <TvDetail title={gt("Git actions")}>
      <Link
        to="/tv/files"
        search={{
          tvEnvironmentId: thread.environmentId,
          tvThreadId: thread.threadId,
          tvProjectId: project.id,
        }}
        className={`${TV_ACTION} w-full text-tv-small`}
      >
        <FolderGit2Icon className="size-4 shrink-0" aria-hidden="true" />
        <T>Files and Git workbench</T>
      </Link>
      {status?.isRepo ? (
        <div className="[&_a]:min-h-10 [&_a]:text-tv-ink [&_button]:min-h-10 [&_button]:text-tv-small [&_button]:text-tv-ink">
          <GitActionsControl
            target={{ key: path, cwd: path, name: project.title }}
            threadRef={thread}
            owner={{ projectId: project.id, threadId: thread.threadId }}
            showActions={showActions}
            showChanges={showChanges}
            onOpenChanges={() => setChanges(true)}
          />
        </div>
      ) : null}
      {changes && status?.isRepo ? (
        <TvModal title={gt("Workspace changes")} open onOpenChange={setChanges}>
          <ul className="min-h-0 space-y-1 overflow-auto p-4 font-mono">
            {status.workingTree.files.map((file) => (
              <li key={file.path} className="flex justify-between gap-3 break-all">
                <span>{file.path}</span>
                <span className="shrink-0 text-(--silk-violet)">
                  +{file.insertions} −{file.deletions}
                </span>
              </li>
            ))}
          </ul>
        </TvModal>
      ) : null}
    </TvDetail>
  );
}

function TvRunningServers({ thread }: { thread: ScopedThreadRef }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  return (
    <TvDetail title={gt("Running servers and previews")}>
      <TvButton aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? <T>Hide servers</T> : <T>Show servers</T>}
      </TvButton>
      {open ? <TvServerList thread={thread} /> : null}
    </TvDetail>
  );
}

function TvServerList({ thread }: { thread: ScopedThreadRef }) {
  const servers = useDiscoveredLocalServers({ environmentId: thread.environmentId });
  usePreviewSession(thread);
  const previews = useThreadPreviewState(thread);
  const links = new Map(servers.map((server) => [server.requestedUrl, server.requestedUrl]));
  for (const { navStatus } of Object.values(previews.sessions)) {
    if (navStatus._tag !== "Idle" && /^https?:\/\//i.test(navStatus.url)) {
      links.set(navStatus.url, navStatus.title || navStatus.url);
    }
  }
  return links.size ? (
    <ul className="grid gap-2">
      {[...links].map(([url, label]) => (
        <li key={url}>
          <a
            className={`${TV_ACTION} max-w-full break-all`}
            href={resolveExternalServerUrl(thread.environmentId, url)}
            target="_blank"
            rel="noreferrer"
          >
            {label}
          </a>
        </li>
      ))}
    </ul>
  ) : (
    <p className={TV_MUTED}>
      <T>No running servers detected</T>
    </p>
  );
}

function TvChildLink({ child, onClick }: { child: EnvironmentThreadShell; onClick?: () => void }) {
  return (
    <Link
      to="/tv/$environmentId/$threadId"
      params={{ environmentId: child.environmentId, threadId: child.id }}
      onClick={onClick}
      className={`${TV_ACTION} w-full justify-start text-start break-all`}
    >
      {child.title}
    </Link>
  );
}

function TvSideChats({
  thread,
  chats,
  onClose,
}: {
  thread: ScopedThreadRef;
  chats: readonly EnvironmentThreadShell[];
  onClose: () => void;
}) {
  const gt = useGT();
  const fork = useAtomCommand(threadEnvironment.forkSideChat);
  const allowed = useEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope);
  const [creating, setCreating] = useState(false);
  return (
    <TvModal
      title={gt("Side chats")}
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <div className="grid min-h-0 gap-2 overflow-auto p-4">
        {chats.map((child) => (
          <TvChildLink
            key={scopedThreadKey(scopeThreadRef(child.environmentId, child.id))}
            child={child}
            onClick={onClose}
          />
        ))}
        {chats.length === 0 ? (
          <p className={TV_MUTED}>
            <T>No side chats yet</T>
          </p>
        ) : null}
        <TvButton
          disabled={!allowed || creating}
          onClick={async () => {
            setCreating(true);
            await fork({
              environmentId: thread.environmentId,
              input: {
                sourceThreadId: thread.threadId,
                targetThreadId: newThreadId(),
                title: gt("Side chat"),
              },
            });
            setCreating(false);
          }}
        >
          <T>New side chat</T>
        </TvButton>
      </div>
    </TvModal>
  );
}
