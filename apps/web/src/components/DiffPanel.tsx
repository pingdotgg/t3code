import { isRichPreviewOnlyFilePath } from "@t3tools/client-runtime/file-preview";
import { projectPanelPath } from "@t3tools/client-runtime/project-entry-path";
import {
  resolveDiffDestination,
  type DiffDestination,
  type DiffMode,
  type WorkbenchTabState,
} from "@t3tools/client-runtime/state/pipelineReadingPath";
import { revisionedQuery } from "@t3tools/client-runtime/state/revisionedQuery";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { WorkbenchDocument, WorkspaceSnapshot } from "@t3tools/contracts/pipelineReadingPath";
import { isTestChangedFile } from "@t3tools/shared/changedFileKind";
import { filePreviewKind } from "@t3tools/shared/filePreview";
import { pullRequestDiffPathMatches } from "@t3tools/shared/pullRequestAnchor";
import { useGT } from "gt-react";
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Code2,
  Eye,
  FolderTree,
  Minimize2Icon,
  Palette,
} from "lucide-react";
import { type CSSProperties, Suspense, useEffect, useState } from "react";
import { selectThreadGitRepositoryPath, useDiffPanelStore } from "~/diffPanelStore";
import { RESIZABLE_WIDTH_PROPERTY, useResizableWidth } from "~/hooks/useResizableWidth";
import { useEnvironmentQuery } from "~/state/query";
import { useHideTestFiles } from "./diffs/useHideTestFiles";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "./ui/menu";
import { codeThemes, selectCodeTheme, useCodeTheme } from "./workbench/codeThemes";
import { client, iconClass, Tool, type WorkspaceProps } from "./workbench/common";
import { Editor } from "./workbench/Editor";
import { EditorTabs, type WorkbenchTab } from "./workbench/EditorTabs";
import { FileTree } from "./workbench/FileTree";
import { QuickSearch } from "./workbench/Lookup";
import { MarkdownPreview } from "./workbench/MarkdownPreview";
import { WorkbenchDivider } from "./workbench/WorkbenchDivider";

interface Props {
  threadRef: ScopedThreadRef | null;
  environmentId: EnvironmentId;
  projectId: ProjectId | null;
  visible: boolean;
  workspaceMutationId: string | null;
  workspaceRoot?: string | undefined;
  maximized: boolean;
  onRestore: () => void;
  destination: DiffDestination | undefined;
  reveal: number | undefined;
  onInsert: ((text: string) => boolean) | undefined;
  onOpenFile?: ((path: string) => void) | undefined;
}
export default function DiffPanel(props: Props) {
  const { threadRef, environmentId, projectId, visible } = props;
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
      key={JSON.stringify([environmentId, projectId, checkout])}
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
  const propNavKey = JSON.stringify([props.destination, props.reveal]);
  const [lastPropNavKey, setLastPropNavKey] = useState(propNavKey);
  const [destination, setDestination] = useState(props.destination);
  if (propNavKey !== lastPropNavKey) {
    setLastPropNavKey(propNavKey);
    setDestination(props.destination);
  }
  const service = destination ? destination.service : props.checkout;
  const workspaceAtom = client.workspace({
    environmentId,
    input: {
      projectId,
      ...(threadRef?.environmentId === environmentId ? { threadId: threadRef.threadId } : {}),
      ...(service ? { service } : {}),
      ...(destination?.pullNumber ? { pullNumber: destination.pullNumber } : {}),
    },
  });
  const query = useEnvironmentQuery(revisionedQuery(workspaceAtom, workspaceMutationId));
  const targetKey = JSON.stringify([service ?? "", destination?.pullNumber ?? null]);
  const [retained, setRetained] = useState<{
    readonly targetKey: string;
    readonly data: WorkspaceSnapshot;
  } | null>(null);
  if (query.data && (retained?.data !== query.data || retained.targetKey !== targetKey)) {
    setRetained({ targetKey, data: query.data });
  }
  const data =
    query.data ?? (retained?.targetKey === targetKey && !query.error ? retained.data : null);
  if (!data)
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
  const resolved = resolveDiffDestination(data, destination);
  if (resolved !== destination) {
    setDestination(resolved);
    return null;
  }
  return (
    <Workbench
      key={data.active}
      {...props}
      data={data}
      destination={destination}
      navKey={JSON.stringify([destination, props.reveal])}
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

function isMarkdownFile(path: string) {
  return filePreviewKind({ name: path }) === "markdown";
}

function makePosition(
  changed: ReadonlyMap<string, WorkspaceSnapshot["changes"][number]>,
  path: string,
  line?: number,
  column = 1,
  display?: DiffMode,
): WorkbenchTab {
  const item = changed.get(path);
  const defaultMode: DiffMode =
    item?.status === "D"
      ? "unified"
      : item
        ? "review"
        : isMarkdownFile(path) && (line === undefined || line <= 1)
          ? "preview"
          : "source";
  return {
    path,
    line,
    column,
    mode: display ?? defaultMode,
  };
}

function resolveDestinationPosition(
  data: WorkspaceSnapshot,
  changed: ReadonlyMap<string, WorkspaceSnapshot["changes"][number]>,
  destination: DiffDestination | undefined,
): WorkbenchTab {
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
  return makePosition(
    changed,
    folder !== undefined
      ? ""
      : (destination?.path ??
          (anchored ? anchored.path : undefined) ??
          first?.path ??
          data.files.find((file) => /^readme\.md$/i.test(file)) ??
          data.files.find((file) => /\.[jt]s$/.test(file)) ??
          data.files[0] ??
          ""),
    destination?.line,
    1,
    destination?.mode,
  );
}

function Workbench({
  data,
  projectId,
  environmentId,
  threadRef,
  workspaceMutationId,
  workspaceRoot,
  visible,
  maximized,
  onRestore,
  onInsert,
  onOpenFile,
  onSwitch,
  destination,
  navKey,
}: WorkspaceProps & Props & { navKey: string; onSwitch: (name: string) => void }) {
  const gt = useGT();
  const [, setHideTests] = useHideTestFiles();
  const workspace = { data, environmentId, projectId };
  const changed = new Map(data.changes.map((entry) => [entry.path, entry]));
  const changedPaths = new Set(changed.keys());
  function position(path: string, line?: number, column = 1, display?: DiffMode): WorkbenchTab {
    return makePosition(changed, path, line, column, display);
  }
  const folder = destination?.folder;
  const initial = resolveDestinationPosition(data, changed, destination);
  const [tabs, setTabs] = useState<WorkbenchTab[]>(initial.path ? [initial] : []);
  const [pinned, setPinned] = useState<ReadonlySet<string>>(() => new Set());
  const [selection, setActive] = useState<WorkbenchTab | null>(initial.path ? initial : null);
  const [jumpSeq, setJumpSeq] = useState(0);
  const [past, setPast] = useState<WorkbenchTab[]>([]);
  const [future, setFuture] = useState<WorkbenchTab[]>([]);
  const [filesTab, setFilesTab] = useState(
    folder !== undefined ||
      initial.mode === "source" ||
      initial.mode === "preview" ||
      !data.changes.length,
  );
  const treeSize = useResizableWidth(treeOptions);
  const [drawer, setDrawer] = useState(folder !== undefined && !maximized);
  const [folded, setFolded] = useState(false);
  const [search, setSearch] = useState<string | null>(null);
  const [treeReveal, setTreeReveal] = useState<
    { readonly path: string; readonly seq: number } | undefined
  >(undefined);
  const [lastNavKey, setLastNavKey] = useState(navKey);
  if (navKey !== lastNavKey) {
    setLastNavKey(navKey);
    const next = resolveDestinationPosition(data, changed, destination);
    if (next.path) {
      setActive(next);
      setJumpSeq((n) => n + 1);
      setTabs((current) =>
        current.some((tab) => tab.path === next.path)
          ? current.map((tab) => (tab.path === next.path ? next : tab))
          : [...current, next],
      );
      if (next.mode === "source" || next.mode === "preview" || !data.changes.length)
        setFilesTab(true);
    } else if (destination?.folder !== undefined) {
      setFilesTab(true);
      if (!maximized) setDrawer(true);
    }
  }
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
  const [retainedDoc, setRetainedDoc] = useState<{
    readonly path: string;
    readonly doc: WorkbenchDocument;
  } | null>(null);
  if (doc.data && (retainedDoc?.doc !== doc.data || retainedDoc.path !== path)) {
    setRetainedDoc({ path, doc: doc.data });
  }
  const activeDoc = doc.data ?? (retainedDoc?.path === path && !doc.error ? retainedDoc.doc : null);
  const hunks = activeDoc?.hunks ?? [];
  const active = selection && {
    ...selection,
    line: selection.line ?? (selection.mode === "review" ? hunks[0]?.first : undefined) ?? 1,
  };
  const repoRoot =
    workspaceRoot &&
    (data.services.length <= 1 ||
      workspaceRoot.endsWith("/" + data.active) ||
      workspaceRoot.endsWith("\\" + data.active))
      ? workspaceRoot
      : undefined;
  const activeIsMarkdown = active ? isMarkdownFile(active.path) : false;
  const labels: Record<DiffMode, string> = {
    preview: gt`Preview`,
    review: gt`In-Editor Review`,
    unified: gt`Unified Diff`,
    source: gt`Pure Source`,
  };
  const modes: readonly DiffMode[] = activeIsMarkdown
    ? ["preview", "review", "unified", "source"]
    : ["review", "unified", "source"];
  function select(next: WorkbenchTab, jump = false) {
    setActive(next);
    if (jump) setJumpSeq((n) => n + 1);
    setTabs((current) =>
      current.some((tab) => tab.path === next.path)
        ? current.map((tab) => (tab.path === next.path ? next : tab))
        : [...current, next],
    );
  }
  function navigate(next: WorkbenchTab, from = active) {
    if (onOpenFile && isRichPreviewOnlyFilePath(next.path)) {
      onOpenFile(projectPanelPath(next.path));
      return;
    }
    if (from) setPast([...past.slice(-99), from]);
    setFuture([]);
    select(next, true);
    if (!maximized) setDrawer(false);
  }
  function back(forward = false) {
    const list = forward ? future : past;
    const next = list.at(-1);
    if (!next) return;
    (forward ? setFuture : setPast)(list.slice(0, -1));
    if (active) (forward ? setPast : setFuture)((current) => [...current, active]);
    select(next, true);
    setFilesTab(!changed.has(next.path) || next.mode === "source" || next.mode === "preview");
  }
  function applyTabState(next: WorkbenchTabState<WorkbenchTab>) {
    setTabs([...next.tabs]);
    setPinned(next.pinned);
    setActive(next.active);
  }
  function selectInFileTree(file: string) {
    if (isTestChangedFile(file)) setHideTests(false);
    if (!changed.has(file)) setFilesTab(true);
    else if (!data.files.includes(file)) setFilesTab(false);
    if (maximized) setFolded(false);
    else setDrawer(true);
    setTreeReveal((current) => ({ path: file, seq: (current?.seq ?? 0) + 1 }));
  }
  function step(next: boolean) {
    if (!active || !hunks.length) return;
    const hit = next
      ? (hunks.find((item) => item.first > active.line) ?? hunks[0])
      : (hunks.findLast((item) => item.first < active.line) ?? hunks.at(-1));
    if (hit)
      select(
        {
          ...active,
          mode: active.mode === "preview" ? "review" : active.mode,
          line: hit.first,
          column: 1,
        },
        true,
      );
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
      revealRequest={treeReveal}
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
          <EditorTabs
            environmentId={environmentId}
            repoRoot={repoRoot}
            tabs={tabs}
            pinned={pinned}
            changedPaths={changedPaths}
            activePath={path}
            activeLine={active?.line ?? 1}
            onSelect={(tab) => navigate(tab)}
            onTabsChange={applyTabState}
            onTogglePin={(next) => {
              setTabs([...next.tabs]);
              setPinned(next.pinned);
            }}
            onRevealInTree={selectInFileTree}
            onSearch={() => setSearch("")}
            onInsert={onInsert}
          />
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
          {active && activeIsMarkdown && (
            <Tool
              icon={active.mode === "preview" ? Code2 : Eye}
              label={
                active.mode === "preview" ? gt`Show markdown source` : gt`Show rendered markdown`
              }
              onClick={() =>
                select({
                  ...active,
                  mode:
                    active.mode === "preview"
                      ? changed.has(active.path)
                        ? "review"
                        : "source"
                      : "preview",
                })
              }
            />
          )}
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
                {modes.map((mode) => (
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
        {active && activeDoc ? (
          active.mode === "preview" && activeIsMarkdown ? (
            <MarkdownPreview
              key={path}
              {...workspace}
              path={path}
              doc={activeDoc}
              threadRef={threadRef}
              repoRoot={repoRoot}
              workspaceMutationId={workspaceMutationId}
              onOpenWorkbenchFile={(targetPath, line) => navigate(position(targetPath, line))}
            />
          ) : (
            <Suspense fallback={null}>
              <Editor
                key={path}
                {...workspace}
                path={path}
                doc={activeDoc}
                mode={active.mode === "preview" ? "source" : active.mode}
                focus={{ line: active.line, column: active.column, jump: jumpSeq }}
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
          )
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
