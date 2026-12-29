import {
  resolveDiffDestination,
  type DiffDestination,
  type DiffMode,
} from "@t3tools/client-runtime/state/pipelineReadingPath";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { pullRequestDiffPathMatches } from "@t3tools/shared/pullRequestAnchor";
import { isRichPreviewOnlyFilePath } from "@t3tools/client-runtime/file-preview";
import { projectPanelPath } from "@t3tools/client-runtime/project-entry-path";
import { isTestChangedFile } from "@t3tools/shared/changedFileKind";
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Ellipsis,
  FolderTree,
  Minimize2Icon,
  Palette,
  Check,
  Search,
  X,
} from "lucide-react";
import { useGT } from "gt-react";
import { type CSSProperties, Suspense, useEffect, useState } from "react";
import { useResizableWidth, RESIZABLE_WIDTH_PROPERTY } from "~/hooks/useResizableWidth";
import { useEnvironmentQuery } from "~/state/query";
import { selectThreadGitRepositoryPath, useDiffPanelStore } from "~/diffPanelStore";
import { cn } from "~/lib/utils";
import { Menu, MenuTrigger, MenuPopup, MenuItem } from "./ui/menu";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";
import { codeThemes, useCodeTheme, selectCodeTheme } from "./workbench/codeThemes";
import { Editor } from "./workbench/Editor";
import { FileTree } from "./workbench/FileTree";
import { QuickSearch } from "./workbench/Lookup";
import { WorkbenchDivider } from "./workbench/WorkbenchDivider";
import { client, FileIcon, Tool, iconClass, type WorkspaceProps } from "./workbench/common";

interface Props {
  threadRef: ScopedThreadRef | null;
  environmentId: EnvironmentId;
  projectId: ProjectId | null;
  visible: boolean;
  workspaceMutationId: string | null;
  maximized: boolean;
  onRestore: () => void;
  destination: DiffDestination | undefined;
  reveal: number | undefined;
  onInsert: ((text: string) => boolean) | undefined;
  onOpenFile?: ((path: string) => void) | undefined;
}
export default function DiffPanel(props: Props) {
  const { threadRef, environmentId, projectId, visible, destination, reveal } = props;
  const gt = useGT();
  const checkout =
    useDiffPanelStore((state) => selectThreadGitRepositoryPath(state, threadRef)) ?? undefined;
  if (!projectId) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {props.maximized && (
          <div className="flex h-[40px] shrink-0 items-center justify-end border-b border-border px-2">
            <Restore onClick={props.onRestore} />
          </div>
        )}
        <div className="m-auto p-4 text-center text-xs text-muted-foreground">
          {gt`Choose a project to inspect code.`}
        </div>
      </div>
    );
  }
  return (
    <Repository
      key={JSON.stringify([environmentId, projectId, destination, reveal, checkout])}
      {...props}
      projectId={projectId}
      environmentId={environmentId}
      visible={visible}
      checkout={checkout}
    />
  );
}
function ThemeMenu() {
  const gt = useGT();
  const { id } = useCodeTheme();
  return (
    <Menu>
      <MenuTrigger
        aria-label={gt`Code theme`}
        render={<button type="button" data-code-theme-trigger className={iconClass} />}
      >
        <Palette className="size-4" />
      </MenuTrigger>
      <MenuPopup align="end" width="content">
        {[{ id: "system", label: gt`Follow UI`, bg: "var(--background)" }, ...codeThemes].map(
          (choice) => (
            <MenuItem key={choice.id} onClick={() => selectCodeTheme(choice.id)}>
              <span
                className="size-3 rounded-full border border-foreground/25"
                style={{ backgroundColor: choice.bg }}
              />
              {choice.label}
              <span className="ml-auto size-4">
                {choice.id === id && <Check className="size-4" />}
              </span>
            </MenuItem>
          ),
        )}
      </MenuPopup>
    </Menu>
  );
}

function Restore({ onClick }: { onClick: () => void }) {
  const gt = useGT();
  return <Tool icon={Minimize2Icon} label={gt`Restore panel`} onClick={onClick} />;
}
function Repository(props: Props & { projectId: ProjectId; checkout: string | undefined }) {
  const gt = useGT();
  const { projectId, environmentId, threadRef, workspaceMutationId } = props;
  const [destination, setDestination] = useState(props.destination);
  const service = destination ? destination.service : props.checkout;
  const query = useEnvironmentQuery(
    client.workspace({
      environmentId,
      input: {
        projectId,
        ...(threadRef?.environmentId === environmentId ? { threadId: threadRef.threadId } : {}),
        ...(service ? { service } : {}),
        ...(destination?.pullNumber ? { pullNumber: destination.pullNumber } : {}),
        ...(workspaceMutationId ? { revision: workspaceMutationId } : {}),
      },
    }),
  );
  if (!query.data)
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {props.maximized && (
          <div className="flex h-[40px] items-center justify-end border-b border-border px-2">
            <Restore onClick={props.onRestore} />
          </div>
        )}
        <div className="m-auto flex flex-col items-center gap-3 p-4 text-center text-xs text-muted-foreground">
          {query.error
            ? destination?.pullNumber
              ? gt`This pull request is not available on the checked-out branch.`
              : gt`Could not open this repository.`
            : gt`Loading repository…`}
          {query.error && (
            <button
              type="button"
              onClick={() => {
                if (service) setDestination({});
                else query.refresh();
              }}
            >{gt`Retry`}</button>
          )}
        </div>
      </div>
    );
  const resolved = resolveDiffDestination(query.data, destination);
  if (resolved !== destination) {
    setDestination(resolved);
    return null;
  }
  return (
    <Workbench
      key={query.data.active}
      {...props}
      data={query.data}
      destination={destination}
      onSwitch={(service) => setDestination({ service })}
    />
  );
}

const treeOptions = {
  storageKey: "pipeline:diff-tree-width",
  defaultWidth: 236,
  minWidth: 168,
  maxWidth: 520,
  edge: "right",
} as const;

type Position = { path: string; line: number | undefined; column: number; mode: DiffMode };
function Workbench({
  data,
  projectId,
  environmentId,
  visible,
  maximized,
  onRestore,
  onInsert,
  onOpenFile,
  onSwitch,
  destination,
}: WorkspaceProps & Props & { onSwitch: (name: string) => void }) {
  const gt = useGT();
  const workspace = { data, environmentId, projectId };
  const changed = new Map(data.changes.map((entry) => [entry.path, entry]));
  function position(path: string, line?: number, column = 1, display?: DiffMode): Position {
    const item = changed.get(path);
    return {
      path,
      line,
      column,
      mode: display ?? (item?.status === "D" ? "unified" : item ? "review" : "source"),
    };
  }
  const first =
    data.changes.find((item) => item.status !== "D" && !isTestChangedFile(item.path)) ??
    data.changes.find((item) => item.status !== "D") ??
    data.changes[0];
  const digest = destination?.digest;
  const anchored =
    digest &&
    data.changes.find(
      (item) =>
        pullRequestDiffPathMatches(digest, item.path) ||
        (item.oldPath && pullRequestDiffPathMatches(digest, item.oldPath)),
    );
  const folder = destination?.folder;
  const initial = position(
    folder !== undefined
      ? ""
      : (destination?.path ??
          (anchored ? anchored.path : undefined) ??
          first?.path ??
          data.files.find((path) => /^readme\.md$/i.test(path)) ??
          data.files.find((path) => /\.[jt]s$/.test(path)) ??
          data.files[0] ??
          ""),
    destination?.line,
    1,
    destination?.mode,
  );
  const [tabs, setTabs] = useState<Position[]>(initial.path ? [initial] : []);
  const [selection, setActive] = useState<Position | null>(initial.path ? initial : null);
  const [past, setPast] = useState<Position[]>([]);
  const [future, setFuture] = useState<Position[]>([]);
  const [filesTab, setFilesTab] = useState(
    folder !== undefined || initial.mode === "source" || !data.changes.length,
  );
  const treeSize = useResizableWidth(treeOptions);
  const [drawer, setDrawer] = useState(folder !== undefined && !maximized);
  const [folded, setFolded] = useState(false);
  const [search, setSearch] = useState<string | null>(null);
  const path = selection?.path ?? "";
  const tree = maximized ? !folded : drawer;
  const toggle = () => {
    if (maximized) setFolded(!folded);
    else setDrawer(!drawer);
  };
  const doc = useEnvironmentQuery(
    path
      ? client.document({ environmentId, input: { projectId, snapshot: data.snapshot, path } })
      : null,
  );
  const hunks = doc.data?.hunks ?? [];
  const active = selection && {
    ...selection,
    line: selection.line ?? (selection.mode === "review" ? hunks[0]?.first : undefined) ?? 1,
  };
  const labels: Record<DiffMode, string> = {
    review: gt`In-Editor Review`,
    unified: gt`Unified Diff`,
    source: gt`Pure Source`,
  };
  function select(next: Position) {
    setActive(next);
    setTabs((current) =>
      current.some((tab) => tab.path === next.path)
        ? current.map((tab) => (tab.path === next.path ? next : tab))
        : [...current, next],
    );
  }
  function navigate(next: Position, from = active) {
    if (onOpenFile && isRichPreviewOnlyFilePath(next.path)) {
      onOpenFile(projectPanelPath(next.path));
      return;
    }
    if (from) setPast([...past.slice(-99), from]);
    setFuture([]);
    select(next);
    if (!maximized) setDrawer(false);
  }
  function back(forward = false) {
    const list = forward ? future : past;
    const next = list.at(-1);
    if (!next) return;
    (forward ? setFuture : setPast)(list.slice(0, -1));
    if (active) (forward ? setPast : setFuture)((current) => [...current, active]);
    select(next);
    setFilesTab(!changed.has(next.path) || next.mode === "source");
  }
  function close(file: string) {
    const remaining = tabs.filter((tab) => tab.path !== file);
    setTabs(remaining);
    if (file === path) setActive(remaining.at(-1) ?? null);
  }
  function step(next: boolean) {
    if (!active || !hunks.length) return;
    const hit = next
      ? (hunks.find((item) => item.first > active.line) ?? hunks[0])
      : (hunks.findLast((item) => item.first < active.line) ?? hunks.at(-1));
    if (hit) select({ ...active, line: hit.first, column: 1 });
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Intercept workspace shortcuts before the host shell.
  useEffect(() => {
    if (!visible) return;
    function key(event: KeyboardEvent) {
      if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey || event.repeat)
        return;
      const letter = event.key.toLowerCase();
      if (letter !== "b" && letter !== "p") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (letter === "b") toggle();
      else setSearch("");
    }
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [visible, toggle]);
  const sidebar = tree ? (
    <FileTree
      data={data}
      resizable={maximized}
      filesTab={filesTab}
      setFilesTab={setFilesTab}
      path={path}
      folder={folder}
      onInsert={onInsert}
      onFile={(file) => navigate(position(file))}
      onHide={toggle}
      onSearch={() => setSearch("")}
      onSwitch={(name) => {
        if (name !== data.active) onSwitch(name);
      }}
    />
  ) : null;
  return (
    <div
      data-diff-workbench
      style={{ [RESIZABLE_WIDTH_PROPERTY]: treeSize.width + "px" } as CSSProperties}
      data-service={data.active}
      data-pr={data.pull?.number}
      className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden"
    >
      {maximized && tree && (
        <>
          {sidebar}
          <WorkbenchDivider {...treeOptions} {...treeSize} />
        </>
      )}
      <section className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header
          data-editor-header
          className="@container flex h-[40px] shrink-0 items-center gap-0.5 border-b border-border bg-muted/20 px-1"
        >
          {(!maximized || !tree) && (
            <Tool icon={FolderTree} label={gt`File tree (⌘B)`} onClick={toggle} />
          )}
          <Tool
            icon={ChevronLeft}
            label={gt`Back`}
            disabled={!past.length}
            onClick={() => back()}
          />
          <Tool
            icon={ChevronRight}
            label={gt`Forward`}
            disabled={!future.length}
            onClick={() => back(true)}
          />
          <div role="tablist" className="flex h-full min-w-0 flex-1 overflow-x-auto">
            {tabs.map((tab) => (
              <div
                key={tab.path}
                className={cn(
                  "flex h-full max-w-48 shrink-0 items-center gap-1 border-b-2 border-transparent px-1.5 text-xs text-muted-foreground",
                  path === tab.path && "border-primary bg-background text-foreground",
                  tabs.length === 1 && "min-w-0 shrink",
                )}
              >
                <SharedTooltipTrigger
                  label={tab.path}
                  render={
                    <button
                      type="button"
                      role="tab"
                      aria-selected={path === tab.path}
                      ref={(el) => {
                        if (el && tab.path === path)
                          el.scrollIntoView({ block: "nearest", inline: "nearest" });
                      }}
                      onClick={() => navigate(tab)}
                      className="flex h-full min-w-0 items-center gap-1.5"
                    >
                      <FileIcon path={tab.path} />
                      <span className="truncate" dir="auto">
                        {tab.path.split("/").at(-1)}
                      </span>
                    </button>
                  }
                />
                <button
                  type="button"
                  className="rounded p-0.5 hover:bg-muted"
                  aria-label={gt`Close file`}
                  onClick={() => close(tab.path)}
                >
                  <X className="size-3" />
                </button>
              </div>
            ))}
          </div>
          <Menu>
            <MenuTrigger
              aria-label={gt`Open files`}
              render={<button type="button" className={iconClass} />}
            >
              <Ellipsis className="size-4" />
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuItem onClick={() => setSearch("")}>
                <Search />
                {gt`Find file or symbol`} ⌘P
              </MenuItem>
              {tabs.map((tab) => (
                <MenuItem key={tab.path} onClick={() => navigate(tab)}>
                  <FileIcon path={tab.path} />
                  {tab.path}
                </MenuItem>
              ))}
            </MenuPopup>
          </Menu>
          <Tool
            icon={ArrowUp}
            label={gt`Previous change`}
            disabled={!hunks.length}
            onClick={() => step(false)}
          />
          <Tool
            icon={ArrowDown}
            label={gt`Next change`}
            disabled={!hunks.length}
            onClick={() => step(true)}
          />
          {active && (
            <Menu>
              <MenuTrigger
                aria-label={labels[active.mode]}
                render={
                  <button
                    type="button"
                    className="flex h-6 max-w-[36%] shrink-0 items-center gap-1 rounded px-1 text-2xs hover:bg-accent"
                  />
                }
              >
                <span className="truncate">{labels[active.mode]}</span>
                <ChevronDown className="size-3 shrink-0" />
              </MenuTrigger>
              <MenuPopup align="end">
                {(["review", "unified", "source"] as const).map((mode) => (
                  <MenuItem key={mode} onClick={() => select({ ...active, mode })}>
                    {labels[mode]}
                  </MenuItem>
                ))}
              </MenuPopup>
            </Menu>
          )}
          <ThemeMenu />
          {maximized && <Restore onClick={onRestore} />}
        </header>
        {!maximized && drawer && (
          <div className="absolute inset-x-0 top-[40px] bottom-0 z-30 flex">
            <div className="bg-background shadow-lg">{sidebar}</div>
            <button
              type="button"
              className="flex-1"
              aria-label={gt`Dismiss file tree`}
              onClick={toggle}
            />
          </div>
        )}
        {active && doc.data ? (
          <Suspense fallback={null}>
            <Editor
              key={path}
              {...workspace}
              path={path}
              doc={doc.data}
              mode={active.mode}
              focus={active}
              onInsert={onInsert}
              onFind={setSearch}
              onPick={(hit, from) => {
                setFilesTab(true);
                navigate(position(hit.path, hit.line, hit.column), {
                  ...active,
                  line: from.line,
                  column: from.column,
                });
              }}
            />
          </Suspense>
        ) : (
          <div className="m-auto p-4 text-center text-xs text-muted-foreground">
            {doc.error
              ? gt`File unavailable or too large to preview.`
              : active
                ? gt`Loading…`
                : gt`Choose a file to read`}
          </div>
        )}
      </section>
      {search !== null && (
        <QuickSearch
          initialQuery={search}
          {...workspace}
          onClose={() => setSearch(null)}
          onPick={(hit) => {
            setSearch(null);
            setFilesTab(true);
            navigate(position(hit.path, hit.line, hit.column));
          }}
        />
      )}
    </div>
  );
}
