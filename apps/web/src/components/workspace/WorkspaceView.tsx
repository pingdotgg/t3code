import { dispatchCommandPalette } from "~/commandPaletteStore";
import { useEnvironments } from "~/state/environments";
import { scopeProjectRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ThreadId, EnvironmentId } from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react";
import {
  BookOpenIcon,
  ChevronDownIcon,
  Columns2Icon,
  FileTextIcon,
  FolderOpenIcon,
  GitBranchIcon,
  SearchIcon,
  MaximizeIcon,
  MessageSquareIcon,
  MinimizeIcon,
  PanelBottomIcon,
  FolderTreeIcon,
  PaperclipIcon,
  SquarePenIcon,
  XIcon,
} from "lucide-react";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useRightPanelStore } from "~/rightPanelStore";
import { useRef, useLayoutEffect, useState, type ComponentProps, type ReactNode } from "react";
import { useProjects, useVisibleThreadShells } from "~/state/entities";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { observeResize } from "~/lib/observeResize";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { FileExplorerPane } from "../files/FileExplorerPane";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Menu, MenuTrigger, MenuPopup, MenuItem } from "../ui/menu";
import { AttachmentFilePreview } from "../files/AttachmentFilePreview";
import FileBrowserPanel from "../files/FileBrowserPanel";
import FilePreviewPanel from "../files/FilePreviewPanel";
import { FileSurfaceAction } from "../files/fileSurfaceChrome";
import { WorkspaceSwitch } from "./WorkspaceSwitch";
import { openTab, closeTab, useWorkspaceMode, type useWorkspaceLayout } from "./workspace";

type PreviewProps = Pick<
  ComponentProps<typeof FilePreviewPanel>,
  | "environmentId"
  | "cwd"
  | "projectName"
  | "projectId"
  | "threadRef"
  | "composerDraftTarget"
  | "keybindings"
  | "availableEditors"
  | "workspaceMutationId"
  | "onAttachFile"
>;
type Props = ReturnType<typeof useWorkspaceLayout> & {
  storageKey: string;
  preview: PreviewProps;
  title: string;
  branch: string | null;
  worktree: string | null;
  focus: boolean;
  setFocus: (value: boolean) => void;
  terminal: ReactNode;
  terminalOpen: boolean;
  toggleTerminal: () => void;
  openThread: (thread: { environmentId: EnvironmentId; id: ThreadId }) => void;
  includeFile: boolean;
  toggleFile: () => void;
};

function revealTab(tab: HTMLDivElement | null) {
  tab?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

function filename(path: string) {
  return path.split("/").at(-1) ?? path;
}

export default function WorkspaceView({
  storageKey,
  preview,
  layout,
  update,
  title,
  branch,
  worktree,
  focus,
  setFocus,
  terminal,
  terminalOpen,
  toggleTerminal,
  openThread,
  includeFile,
  toggleFile,
}: Props) {
  const gt = useGT();
  const m = useMessages();
  const projects = useProjects();
  const { environments } = useEnvironments();
  const environmentNames = new Map(environments.map((env) => [env.environmentId, env.label]));
  const threads = useVisibleThreadShells();
  const start = useNewThreadHandler();
  const [reveal, setReveal] = useState({ path: "", line: null as number | null, id: 0 });
  const [pending, setPending] = useState<readonly string[]>([]);
  const input = useRef<HTMLInputElement>(null);
  const ref = useWorkspaceMode((state) =>
    state.reference?.key === storageKey ? state.reference.file : null,
  );
  const { active, secondary, agent, explorer } = layout;
  const [tight, setTight] = useState(false);
  const split = !focus && (ref !== null || secondary !== null);
  const showAgent = agent && !focus;
  const showExplorer = explorer && !focus && !(showAgent && tight);
  const project = projects.find(
    (p) => p.environmentId === preview.environmentId && p.id === preview.projectId,
  );

  const projectThreads = threads.filter(
    (t) =>
      t.environmentId === preview.environmentId &&
      t.projectId === preview.projectId &&
      !t.archivedAt &&
      !t.deletedAt,
  );
  const choices = projectThreads.filter((t) => t.worktreePath === worktree);
  const worktrees = new Map(
    projectThreads.flatMap((t) => (t.worktreePath ? [[t.worktreePath, t] as const] : [])),
  );
  const open = (path: string, line: number | null = null) => {
    setReveal((prev) => ({ path, line, id: prev.id + 1 }));
    update((prev) => openTab(prev, path));
  };
  const local = projectThreads.find((t) => !t.worktreePath);
  const exitFocus = useStableCallback(() => setFocus(false));
  const toggleExplorer = useStableCallback(() => {
    setFocus(false);
    update((prev) => ({
      ...prev,
      explorer: !showExplorer,
      agent: !showExplorer && tight ? false : prev.agent,
    }));
  });
  const toggleAgent = useStableCallback(() => {
    setFocus(false);
    update((prev) => ({ ...prev, agent: !showAgent }));
  });
  const openInWorkspace = useStableCallback((path: string, line: number | null) => {
    if (path !== ".") open(path, line);
    else if (!showExplorer) toggleExplorer();
  });
  const threadKey = scopedThreadKey(preview.threadRef);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- route panel commands only while this workspace is mounted
  useLayoutEffect(() => {
    useWorkspaceMode.setState({
      mounted: {
        threadKey,
        open: openInWorkspace,
        exitFocus: focus ? exitFocus : null,
        explorerVisible: showExplorer,
        toggleExplorer,
        toggleAgent,
      },
    });
    const unsubscribe = useRightPanelStore.subscribe((state, prev) => {
      if (
        state.userActionRevisionByThreadKey[threadKey] !==
          prev.userActionRevisionByThreadKey[threadKey] &&
        state.byThreadKey[threadKey] !== prev.byThreadKey[threadKey] &&
        state.byThreadKey[threadKey]?.isOpen
      )
        useWorkspaceMode.setState({ enabled: false });
    });
    return () => {
      unsubscribe();
      useWorkspaceMode.setState({ mounted: null });
    };
  }, [threadKey, openInWorkspace, focus, exitFocus, showExplorer, toggleExplorer, toggleAgent]);
  const close = (path: string) => update((prev) => closeTab(prev, path));
  const setReference = (file: File | null) =>
    useWorkspaceMode.setState({ reference: file ? { key: storageKey, file } : null });
  const showChat = () => {
    setFocus(false);
    update((prev) => ({ ...prev, agent: true }));
  };
  const attach = preview.onAttachFile;
  const chooseReference = () => input.current?.click();
  const onPendingChange = (path: string, dirty: boolean) =>
    setPending((paths) =>
      dirty ? [...paths.filter((p) => p !== path), path] : paths.filter((p) => p !== path),
    );
  const tabs = layout.tabs.filter((path) => !split || ref || path !== secondary);
  const other = tabs.findLast((path) => path !== active);
  const editor = (path: string, side: boolean) => (
    <FilePreviewPanel
      key={path}
      {...preview}
      workspaceMode
      openInShortcutEnabled={!side}
      relativePath={path}
      revealLine={reveal.path === path ? reveal.line : null}
      revealRequestId={reveal.path === path ? reveal.id : 0}
      onOpenFile={(path) => open(path)}
      onNavigateFolder={() => openInWorkspace(".", null)}
      folderTrail={undefined}
      onPendingChange={onPendingChange}
      selectedFilePending={pending.includes(path)}
    />
  );
  const closeSplit = () => {
    setReference(null);
    update((prev) => ({ ...prev, secondary: null }));
  };
  const attachReference = () => {
    if (ref && attach) {
      showChat();
      void attach(async () => new File([ref], ref.name, { type: ref.type }));
    }
  };
  return (
    <>
      <input
        type="file"
        hidden
        ref={input}
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file) setReference(file);
        }}
      />
      <WorkspacePageHeader
        reserveNativeControls
        className={cn(
          "drag-region col-span-full row-start-1 justify-between gap-1 border-b bg-sidebar",
          focus && "pl-(--workspace-controls-left)!",
        )}
      >
        <div className="flex min-w-0 items-center gap-1">
          <FileSurfaceAction
            label={gt`File explorer`}
            pressed={showExplorer}
            onPress={toggleExplorer}
          >
            <FolderTreeIcon />
          </FileSurfaceAction>
          <span className="max-w-40 truncate text-sm font-medium">{preview.projectName}</span>
          <Menu>
            <MenuTrigger className="min-w-0" render={<Button size="compact" variant="ghost" />}>
              <GitBranchIcon />
              <span className="max-w-48 truncate">
                {branch ?? (worktree ? filename(worktree) : m(msg("Local checkout")))}
              </span>
              <ChevronDownIcon />
            </MenuTrigger>
            <MenuPopup align="start">
              <MenuItem
                onClick={() => {
                  if (!worktree || !project) return;
                  if (local) openThread(local);
                  else
                    void start(scopeProjectRef(project.environmentId, project.id), {
                      envMode: "local",
                      worktreePath: null,
                      branch: null,
                      startFromOrigin: false,
                    });
                }}
              >
                <FolderOpenIcon />
                {m(msg("Local checkout"))}
                <span className="max-w-48 truncate text-xs text-muted-foreground">
                  {project?.workspaceRoot}
                </span>
              </MenuItem>
              {Array.from(worktrees, ([path, t]) => (
                <MenuItem
                  key={path}
                  onClick={() => {
                    if (path !== worktree) openThread(t);
                  }}
                >
                  <GitBranchIcon />
                  {t.branch ?? filename(path)}
                  <span className="max-w-48 truncate text-xs text-muted-foreground">{path}</span>
                </MenuItem>
              ))}
            </MenuPopup>
          </Menu>
        </div>
        <div className="flex items-center gap-1">
          <WorkspaceSwitch workspace />
          <FileSurfaceAction label={gt`Open reference`} onPress={chooseReference}>
            <BookOpenIcon />
          </FileSurfaceAction>
          <FileSurfaceAction
            label={gt`Toggle terminal`}
            pressed={terminalOpen && !focus}
            onPress={() => {
              setFocus(false);
              toggleTerminal();
            }}
          >
            <PanelBottomIcon />
          </FileSurfaceAction>
          <FileSurfaceAction
            label={gt`Focus mode`}
            pressed={focus}
            onPress={() => setFocus(!focus)}
          >
            {focus ? <MinimizeIcon /> : <MaximizeIcon />}
          </FileSurfaceAction>
          <Button
            variant={showAgent ? "secondary" : "outline"}
            size="compact"
            aria-pressed={showAgent}
            onClick={toggleAgent}
          >
            <MessageSquareIcon />
            {gt`Agent`}
          </Button>
        </div>
      </WorkspacePageHeader>
      <div
        className="col-start-1 row-span-2 row-start-2 flex min-h-0 min-w-0"
        ref={(row) => {
          const workspace = row?.parentElement;
          if (!workspace) return;
          const measure = () => setTight(workspace.clientWidth <= (split ? 1300 : 940));
          measure();
          return observeResize(workspace, measure);
        }}
      >
        {showExplorer ? (
          <FileExplorerPane
            resizable
            edge="right"
            storageKey="sanu.workspace.explorerWidth"
            defaultWidthFraction={0.25}
          >
            <div className="flex min-w-0 flex-1 flex-col bg-sidebar">
              <div className="flex h-9 items-center gap-2 border-b px-3 text-xs font-medium">
                {gt`Files`}
                <span className="truncate text-muted-foreground">
                  {environmentNames.get(preview.environmentId)}
                </span>
              </div>
              <FileBrowserPanel
                environmentId={preview.environmentId}
                cwd={preview.cwd}
                projectName={preview.projectName}
                selectedPath={active}
                selectedPathRevealId={reveal.id}
                onOpenFile={(path) => open(path)}
                workspaceMutationId={preview.workspaceMutationId}
              />
              <div className="border-t p-2">
                <Button size="compact" variant="ghost" onClick={chooseReference}>
                  <BookOpenIcon />
                  {gt`Open reference`}
                </Button>
              </div>
            </div>
          </FileExplorerPane>
        ) : null}
        <div className="@container/editor flex min-w-0 flex-1 flex-col">
          <div className="flex min-h-0 flex-1 @max-[640px]/editor:flex-col">
            <section className="flex min-h-0 min-w-0 flex-1 flex-col">
              {!focus ? (
                <div className="flex h-9 shrink-0 items-center border-b bg-sidebar">
                  <div className="flex h-full min-w-0 flex-1 overflow-x-auto">
                    {tabs.map((path) => (
                      <div
                        key={path}
                        ref={path === active ? revealTab : undefined}
                        className={cn(
                          "group flex shrink-0 items-center gap-1 border-r border-t-2 border-t-transparent px-2 text-xs text-muted-foreground",
                          path === active && "border-t-primary bg-background text-foreground",
                        )}
                      >
                        <button
                          type="button"
                          aria-pressed={path === active}
                          aria-label={path}
                          onClick={() => open(path)}
                          className="flex h-full cursor-pointer items-center gap-2"
                        >
                          <FileTextIcon className="size-3.5 text-primary" />
                          <span className="max-w-44 truncate">{filename(path)}</span>
                          {pending.includes(path) ? " •" : null}
                        </button>
                        <Button
                          size="icon-tiny"
                          variant="ghost"
                          aria-label={gt`Close ${{ name: filename(path) }}`}
                          disabled={pending.includes(path)}
                          onClick={() => close(path)}
                        >
                          <XIcon />
                        </Button>
                      </div>
                    ))}
                  </div>
                  <FileSurfaceAction
                    label={gt`Split editor`}
                    pressed={split}
                    disabled={!split && !other}
                    onPress={() => {
                      if (split) closeSplit();
                      else if (other) update((prev) => ({ ...prev, secondary: other }));
                    }}
                  >
                    <Columns2Icon />
                  </FileSurfaceAction>
                </div>
              ) : null}
              {active ? (
                editor(active, false)
              ) : (
                <div className="flex flex-1 flex-col items-center justify-center gap-3 text-sm text-muted-foreground">
                  <FolderOpenIcon className="size-7" />
                  <span className="text-base font-medium text-foreground">
                    {preview.projectName}
                  </span>
                  <Button
                    variant="outline"
                    size="compact"
                    onClick={() => dispatchCommandPalette({ _tag: "ToggleMode", mode: "files" })}
                  >
                    <SearchIcon />
                    {gt`Open a file`}
                  </Button>
                </div>
              )}
            </section>
            {split && ref ? (
              <section className="flex min-h-0 min-w-0 flex-1 flex-col border-l @max-[640px]/editor:border-l-0 @max-[640px]/editor:border-t">
                <div className="flex h-9 shrink-0 items-center gap-2 border-b bg-sidebar px-2 text-xs">
                  <BookOpenIcon className="size-4 shrink-0 text-warning" />
                  <span className="truncate">{gt`Reference`}</span>
                  <span className="flex-1" />
                  {attach ? (
                    <Button variant="ghost" size="compact" onClick={attachReference}>
                      <PaperclipIcon />
                      {gt`Attach to agent`}
                    </Button>
                  ) : null}
                  <FileSurfaceAction label={gt`Close reference`} onPress={() => setReference(null)}>
                    <XIcon />
                  </FileSurfaceAction>
                </div>
                <AttachmentFilePreview
                  file={ref}
                  name={ref.name}
                  mimeType={ref.type}
                  sizeBytes={ref.size}
                />
              </section>
            ) : split && secondary ? (
              <section className="flex min-h-0 min-w-0 flex-1 flex-col border-l @max-[640px]/editor:border-l-0 @max-[640px]/editor:border-t">
                <div className="flex h-9 shrink-0 items-center gap-2 border-b bg-sidebar px-2 text-xs">
                  <FileTextIcon className="size-4" />
                  <button
                    className="flex-1 cursor-pointer truncate text-left"
                    type="button"
                    onClick={() => open(secondary)}
                  >
                    {filename(secondary)}
                    {pending.includes(secondary) ? " •" : null}
                  </button>
                  <FileSurfaceAction label={gt`Close split`} onPress={closeSplit}>
                    <XIcon />
                  </FileSurfaceAction>
                </div>
                {editor(secondary, true)}
              </section>
            ) : null}
          </div>
          <div className={focus ? "hidden" : "contents"}>{terminal}</div>
        </div>
      </div>
      {showAgent ? (
        <aside className="col-start-2 row-start-2 flex min-w-0 flex-col border-l">
          <div className="flex h-9 shrink-0 items-center gap-1 border-b bg-sidebar px-2">
            <Menu>
              <MenuTrigger
                disabled={choices.length === 0}
                render={<Button variant="ghost" size="compact" />}
              >
                <span className="max-w-48 truncate">{title || gt`New thread`}</span>
                <ChevronDownIcon />
              </MenuTrigger>
              <MenuPopup align="start">
                {choices.map((t) => (
                  <MenuItem key={t.id} onClick={() => openThread(t)}>
                    <span className="max-w-72 truncate">{t.title}</span>
                  </MenuItem>
                ))}
              </MenuPopup>
            </Menu>
            <span className="flex-1" />
            {project ? (
              <FileSurfaceAction
                label={gt`New thread`}
                onPress={() => {
                  void start(scopeProjectRef(project.environmentId, project.id), {
                    worktreePath: worktree,
                    branch,
                    envMode: worktree ? "worktree" : "local",
                  });
                }}
              >
                <SquarePenIcon />
              </FileSurfaceAction>
            ) : null}
            <FileSurfaceAction
              label={gt`Close agent`}
              onPress={() => update((prev) => ({ ...prev, agent: false }))}
            >
              <XIcon />
            </FileSurfaceAction>
          </div>
          <div className="flex shrink-0 items-center gap-2 border-b px-3 py-1 text-xs text-muted-foreground">
            <span className="truncate">{preview.projectName}</span>
            {active ? (
              <Button
                size="micro"
                variant={includeFile ? "secondary" : "ghost"}
                aria-pressed={includeFile}
                aria-label={active}
                onClick={toggleFile}
              >
                <FileTextIcon />
                <span className="max-w-40 truncate">{filename(active)}</span>
                {includeFile ? <XIcon /> : null}
              </Button>
            ) : null}
          </div>
        </aside>
      ) : null}
    </>
  );
}
