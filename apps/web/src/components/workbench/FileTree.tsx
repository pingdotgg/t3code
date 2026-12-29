import { ancestors, fileTree } from "@t3tools/client-runtime/state/pipelineReadingPath";
import type { WorkspaceSnapshot } from "@t3tools/contracts/pipelineReadingPath";
import { serializeComposerFileLink } from "@t3tools/shared/composerTrigger";
import { isTestChangedFile } from "@t3tools/shared/changedFileKind";
import {
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Folder,
  FolderOpen,
  GitCompareArrows,
  FolderTree,
  FolderGit2,
  LocateFixed,
  Minus,
  MoreVertical,
  Plus,
} from "lucide-react";
import { useGT } from "gt-react";
import { useLayoutEffect, useRef, useState } from "react";
import { cn } from "~/lib/utils";
import { COMPOSER_MENTION_DRAG_TYPE } from "../chat/composerMentionDrag";
import { useHideTestFiles } from "../diffs/useHideTestFiles";
import {
  Menu,
  MenuTrigger,
  MenuPopup,
  MenuItem,
  MenuCheckboxItem,
  MenuShortcut,
  MenuGroup,
  MenuGroupLabel,
} from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { FileIcon, Tool, iconClass } from "./common";

function scrollToRow(el: HTMLDivElement | null, index: number) {
  if (!el || index < 0) return;
  const top = (el.querySelector("[data-service-root]") ? 34 : 0) + index * 28;
  if (top < el.scrollTop || top + 28 > el.scrollTop + el.clientHeight)
    el.scrollTop = Math.max(0, top - el.clientHeight / 2);
}

export function FileTree({
  data,
  path,
  filesTab,
  setFilesTab,
  onSwitch,
  onHide,
  onSearch,
  onFile,
  folder,
  onInsert,
  resizable,
  revealRequest,
}: {
  data: WorkspaceSnapshot;
  path: string;
  filesTab: boolean;
  setFilesTab: (enabled: boolean) => void;
  onSwitch: (name: string) => void;
  onHide: () => void;
  onSearch: () => void;
  onFile: (path: string) => void;
  folder?: string | undefined;
  onInsert?: ((text: string) => boolean) | undefined;
  resizable: boolean;
  revealRequest?: { readonly path: string; readonly seq: number } | undefined;
}) {
  const gt = useGT();
  const [hideTests, setHideTests] = useHideTestFiles();
  const selected = path || folder || "";
  const [expanded, setExpanded] = useState(
    () =>
      new Set([
        ...ancestors(path || (folder ? folder + "/" : "")),
        ...(revealRequest ? ancestors(revealRequest.path) : []),
      ]),
  );
  const [lastSelected, setLastSelected] = useState(selected);
  const [lastRevealRequestSeq, setLastRevealRequestSeq] = useState(revealRequest?.seq ?? 0);
  const [revealTarget, setRevealTarget] = useState(revealRequest?.path ?? selected);
  const [revealSeq, setRevealSeq] = useState(0);
  const [start, setStart] = useState(0);
  const scroll = useRef<HTMLDivElement>(null);
  const lastRevealedSeq = useRef(-1);
  if (lastSelected !== selected) {
    setLastSelected(selected);
    if (path) setExpanded(new Set([...expanded, ...ancestors(path)]));
    setRevealTarget(selected);
    setRevealSeq((n) => n + 1);
  }
  if (revealRequest && revealRequest.seq !== lastRevealRequestSeq) {
    setLastRevealRequestSeq(revealRequest.seq);
    setExpanded(new Set([...expanded, ...ancestors(revealRequest.path)]));
    setRevealTarget(revealRequest.path);
    setRevealSeq((n) => n + 1);
  }
  const changes = hideTests
    ? data.changes.filter((item) => !isTestChangedFile(item.path))
    : data.changes;
  const files = hideTests ? data.files.filter((file) => !isTestChangedFile(file)) : data.files;
  const tree = fileTree(files);
  const byPath = new Map(changes.map((item) => [item.path, item]));
  const rows: { path: string; name: string; depth: number; folder: boolean }[] = [];
  if (!filesTab) {
    for (const change of changes) {
      const slash = change.path.lastIndexOf("/");
      rows.push({
        path: change.path,
        name: slash < 0 ? change.path : change.path.slice(slash + 1),
        depth: 0,
        folder: false,
      });
    }
  } else {
    const flatten = (nodes: typeof tree.root, depth: number) => {
      for (const entry of [...nodes.values()].sort(
        (a, b) =>
          Number(b.children.size > 0) - Number(a.children.size > 0) || a.name.localeCompare(b.name),
      )) {
        const folder = entry.children.size > 0;
        rows.push({ path: entry.path, name: entry.name, folder, depth });
        if (folder && expanded.has(entry.path)) flatten(entry.children, depth + 1);
      }
    };
    flatten(tree.root, 0);
  }
  const revealIndex = rows.findIndex((item) => item.path === revealTarget);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Reveal only on selection change or explicit reveal, never on folder toggles.
  useLayoutEffect(() => {
    if (lastRevealedSeq.current === revealSeq) return;
    lastRevealedSeq.current = revealSeq;
    scrollToRow(scroll.current, revealIndex);
  }, [revealSeq, revealIndex]);
  function reveal() {
    if (!path) return;
    if (hideTests && isTestChangedFile(path)) setHideTests(false);
    if (!byPath.has(path)) setFilesTab(true);
    if (!data.files.includes(path)) setFilesTab(false);
    setExpanded((current) => new Set([...current, ...ancestors(path)]));
    setRevealTarget(path);
    setRevealSeq((n) => n + 1);
  }
  const tabs = [
    {
      label: gt({ context: "changed files in the Code workbench" })`Changes`,
      icon: GitCompareArrows,
      files: false,
    },
    { label: gt`Files`, icon: FolderTree, files: true },
  ];
  const offset = Math.min(start, Math.max(0, rows.length - 100));
  return (
    <aside
      data-workbench-tree
      className={cn(
        "@container flex h-full shrink-0 flex-col border-r border-border",
        resizable ? "w-(--resizable-width) [--resizable-width:inherit]" : "w-56",
      )}
    >
      <header
        data-tree-header
        className="flex h-[40px] shrink-0 items-center justify-between gap-1 border-b border-border bg-muted/20 px-2 @max-[212px]:gap-0 @max-[212px]:px-1"
      >
        <div className="flex h-full items-center gap-1 @max-[212px]:gap-0" role="tablist">
          {tabs.map(({ label, icon: Icon, files }) => (
            <SharedTooltipTrigger
              key={label}
              label={label}
              render={
                <button
                  type="button"
                  role="tab"
                  aria-label={label}
                  aria-selected={filesTab === files}
                  className="flex h-full w-7 items-center justify-center border-b-2 border-transparent text-muted-foreground hover:text-foreground aria-selected:border-primary aria-selected:text-foreground @max-[212px]:w-6"
                  onClick={() => setFilesTab(files)}
                >
                  <Icon className="size-4" />
                </button>
              }
            />
          ))}
        </div>
        <div className="flex items-center gap-0.5 @max-[212px]:gap-0 @max-[212px]:[&_button]:size-[22px]">
          <Tool
            icon={LocateFixed}
            label={gt`Select Opened File`}
            onClick={reveal}
            disabled={!path}
          />
          <Tool
            icon={ChevronsUpDown}
            label={gt`Expand All`}
            onClick={() => {
              setFilesTab(true);
              setExpanded(tree.folders);
            }}
          />
          <Tool
            icon={ChevronsDownUp}
            label={gt`Collapse All`}
            onClick={() => {
              setFilesTab(true);
              setExpanded(new Set());
            }}
          />
          <Menu>
            <MenuTrigger
              aria-label={gt`File tree options`}
              render={<button type="button" className={iconClass} />}
            >
              <MoreVertical className="size-4" />
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuItem onClick={onSearch}>
                {gt`Find file or symbol`}
                <MenuShortcut>⌘P</MenuShortcut>
              </MenuItem>
              <MenuCheckboxItem
                checked={hideTests}
                onCheckedChange={setHideTests}
              >{gt`Hide test files`}</MenuCheckboxItem>
            </MenuPopup>
          </Menu>
          <Tool icon={Minus} label={gt`Collapse file tree (⌘B)`} onClick={onHide} />
        </div>
      </header>
      <div
        className="min-h-0 flex-1 overflow-auto bg-muted/25 px-1"
        ref={scroll}
        onScroll={(event) =>
          setStart(Math.max(0, Math.floor(event.currentTarget.scrollTop / 28) - 12))
        }
      >
        {data.services.length > 1 && (
          <Menu>
            <SharedTooltipTrigger
              label={
                data.active +
                " · " +
                data.branch +
                (data.pull ? "  #" + data.pull.number + " " + data.pull.title : "")
              }
              render={
                <MenuTrigger
                  aria-label={gt`Switch repository`}
                  render={
                    <button
                      data-service-root
                      type="button"
                      className="flex h-[34px] w-full items-center gap-1 rounded px-1 text-2xs hover:bg-accent"
                    />
                  }
                />
              }
            >
              <FolderGit2 className="size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate text-left text-xs font-semibold" dir="ltr">
                {data.active}
              </span>
              <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
            </SharedTooltipTrigger>
            <MenuPopup align="start" width="content">
              <MenuGroup>
                <MenuGroupLabel>{gt`Switch mounted repository`}</MenuGroupLabel>
                {data.services.map((service) => {
                  const number =
                    service.pullNumber ??
                    (service.name === data.active ? data.pull?.number : undefined);
                  return (
                    <MenuItem key={service.name} onClick={() => onSwitch(service.name)}>
                      <span dir="ltr">{service.name}</span>
                      <span dir="ltr" className="ml-auto pl-4 text-xs text-muted-foreground">
                        {service.branch}
                        {number ? " · #" + number : ""}
                      </span>
                    </MenuItem>
                  );
                })}
              </MenuGroup>
            </MenuPopup>
          </Menu>
        )}
        {rows.length === 0 && (
          <div className="p-4 text-center text-xs text-muted-foreground">{gt`No matching files`}</div>
        )}
        <div
          style={{
            paddingTop: offset * 28,
            paddingBottom: Math.max(0, rows.length - offset - 120) * 28,
          }}
        >
          {rows.slice(offset, offset + 120).map((row) => {
            const change = byPath.get(row.path);
            const open = expanded.has(row.path);
            const Icon = open ? FolderOpen : Folder;
            const label = change ? row.path + "  +" + change.add + " / −" + change.del : row.path;
            return (
              <div key={row.path} className="group relative">
                <SharedTooltipTrigger
                  label={label}
                  render={
                    <button
                      type="button"
                      data-tree-path={row.path}
                      draggable={!row.folder}
                      onDragStart={(event) => {
                        if (row.folder) return;
                        const link = serializeComposerFileLink(row.path);
                        event.dataTransfer.effectAllowed = "copy";
                        event.dataTransfer.setData("text/plain", link);
                        event.dataTransfer.setData(COMPOSER_MENTION_DRAG_TYPE, link);
                      }}
                      aria-expanded={row.folder ? open : undefined}
                      aria-current={row.path === (path || folder)}
                      onClick={() => {
                        if (!row.folder) {
                          onFile(row.path);
                          return;
                        }
                        const next = new Set(expanded);
                        if (open) next.delete(row.path);
                        else next.add(row.path);
                        setExpanded(next);
                      }}
                      style={{ paddingLeft: "min(" + (row.depth * 12 + 6) + "px, 50%)" }}
                      className={cn(
                        "flex h-7 w-full items-center gap-1 rounded-md text-left font-mono text-2xs group-hover:bg-foreground/5 aria-current:bg-primary/10",
                        !row.folder && onInsert ? "pr-7" : "pr-1.5",
                      )}
                    >
                      {row.folder ? (
                        <>
                          <ChevronRight
                            className={cn(
                              "size-3 shrink-0 text-muted-foreground",
                              open && "rotate-90",
                            )}
                          />
                          <Icon className="size-4 shrink-0 fill-muted-foreground/15 text-muted-foreground" />
                        </>
                      ) : (
                        <FileIcon path={row.path} />
                      )}
                      <span dir="auto" className="min-w-6 truncate">
                        {row.name}
                      </span>
                      {!filesTab && (
                        <span
                          className="min-w-0 flex-1 truncate text-3xs text-muted-foreground/70"
                          dir="ltr"
                        >
                          {row.path.slice(0, -row.name.length - 1)}
                        </span>
                      )}
                      {change && (
                        <span
                          className={cn(
                            "ml-auto text-3xs font-semibold",
                            change.status === "D"
                              ? "text-error"
                              : change.status === "A"
                                ? "text-success"
                                : "text-info",
                          )}
                        >
                          {change.status}
                        </span>
                      )}
                    </button>
                  }
                />
                {!row.folder && onInsert && (
                  <SharedTooltipTrigger
                    label={gt`Reference file`}
                    render={
                      <button
                        type="button"
                        aria-label={gt`Reference file`}
                        className={cn(
                          iconClass,
                          "absolute right-0.5 top-0.5 opacity-0 group-hover:opacity-100 focus-visible:opacity-100",
                        )}
                        onClick={(event) => {
                          event.stopPropagation();
                          onInsert(serializeComposerFileLink(row.path));
                        }}
                      >
                        <Plus className="size-3.5" />
                      </button>
                    }
                  />
                )}
              </div>
            );
          })}
        </div>
      </div>
    </aside>
  );
}
