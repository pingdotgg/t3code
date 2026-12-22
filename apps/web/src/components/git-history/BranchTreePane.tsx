import type {
  GitHistoryMutationAction,
  GitHistoryMutationResult,
  GitHistoryRef,
  GitHistoryRepository,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  FolderIcon,
  GitBranchIcon,
  MoreHorizontalIcon,
  PanelLeftCloseIcon,
  TagIcon,
} from "lucide-react";
import { useState, type MouseEvent as ReactMouseEvent } from "react";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import type { GitDialogRequest } from "./BranchActionDialogs";
import { BranchContextMenu, type BranchContextState } from "./BranchContextMenu";
import {
  buildHierarchicalRefTree,
  resolveHeadRef,
  stripRefPrefix,
  type RefTreeNode,
} from "./fileTreeModel";

interface BranchTreePaneProps {
  readonly repository: GitHistoryRepository;
  readonly selectedRef: string;
  readonly onSelectRef: (refName: string) => void;
  readonly onCollapsePane: () => void;
  readonly canMutate: boolean;
  readonly mutationPending: boolean;
  readonly runMutation: (
    action: GitHistoryMutationAction,
    options?: { readonly silentError?: boolean; readonly successMessage?: string },
  ) => Promise<GitHistoryMutationResult | null>;
  readonly onOpenDialog: (request: GitDialogRequest) => void;
}

export function BranchTreePane({
  repository,
  selectedRef,
  onSelectRef,
  onCollapsePane,
  canMutate,
  mutationPending,
  runMutation,
  onOpenDialog,
}: BranchTreePaneProps) {
  const gt = useGT();
  const [filterText, setFilterText] = useState("");
  const [collapsedIds, setCollapsedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [contextMenu, setContextMenu] = useState<BranchContextState | null>(null);

  const toggleCollapse = (id: string) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const headRef = resolveHeadRef(repository);
  const localNodes = buildHierarchicalRefTree(
    repository.refs,
    "local",
    repository.branch,
    filterText,
  );
  const remoteNodes = buildHierarchicalRefTree(
    repository.refs,
    "remote",
    repository.branch,
    filterText,
  );
  const tagNodes = buildHierarchicalRefTree(repository.refs, "tag", repository.branch, filterText);

  const openMenuAt = (ref: GitHistoryRef, x: number, y: number) => {
    const shortName = stripRefPrefix(ref.name);
    setContextMenu({
      ref,
      shortName,
      isCurrent: ref.kind === "local" && shortName === repository.branch,
      x,
      y,
    });
  };

  return (
    <nav
      aria-label={gt("Branches and tags")}
      className="flex h-full min-h-0 w-full flex-col border-e bg-background text-xs select-none"
    >
      <div className="flex shrink-0 items-center justify-between gap-1 border-b px-2.5 py-1.5">
        <span className="truncate font-semibold text-foreground">{gt("Branches")}</span>
        <SharedTooltipTrigger
          render={
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt("Hide Branches Pane")}
              onClick={onCollapsePane}
            />
          }
          label={gt("Hide Branches Pane")}
        >
          <PanelLeftCloseIcon aria-hidden />
        </SharedTooltipTrigger>
      </div>

      <div className="shrink-0 border-b px-2 py-1.5">
        <Input
          dir="ltr"
          size="sm"
          value={filterText}
          onChange={(event) => setFilterText(event.target.value)}
          aria-label={gt("Filter branches and tags")}
          placeholder={gt("Filter branches…")}
        />
      </div>

      <div className="min-h-0 flex-1 overflow-auto py-1">
        <button
          type="button"
          aria-pressed={selectedRef === ""}
          onClick={() => onSelectRef("")}
          className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring aria-pressed:bg-accent aria-pressed:font-medium"
        >
          <GitBranchIcon size={13} className="shrink-0 text-muted-foreground" aria-hidden />
          <span className="truncate">{gt("All branches and tags")}</span>
        </button>

        <HeadSection
          repository={repository}
          headRef={headRef}
          selectedRef={selectedRef}
          onSelectRef={onSelectRef}
          onOpenMenu={openMenuAt}
        />

        <RefTreeSection
          id="section:local"
          title={gt("Local")}
          nodes={localNodes}
          collapsedIds={collapsedIds}
          onToggleCollapse={toggleCollapse}
          selectedRef={selectedRef}
          onSelectRef={onSelectRef}
          onDoubleClickRef={(ref) => {
            if (!canMutate || mutationPending) return;
            const shortName = stripRefPrefix(ref.name);
            if (shortName !== repository.branch) {
              void runMutation({ kind: "checkout", ref: shortName });
            }
          }}
          onOpenMenu={openMenuAt}
        />

        <RefTreeSection
          id="section:remote"
          title={gt("Remote")}
          nodes={remoteNodes}
          collapsedIds={collapsedIds}
          onToggleCollapse={toggleCollapse}
          selectedRef={selectedRef}
          onSelectRef={onSelectRef}
          onDoubleClickRef={(ref) => {
            if (!canMutate) return;
            onOpenDialog({
              kind: "createBranch",
              startPoint: ref.name,
              startLabel: stripRefPrefix(ref.name),
            });
          }}
          onOpenMenu={openMenuAt}
        />

        <RefTreeSection
          id="section:tags"
          title={gt("Tags")}
          nodes={tagNodes}
          collapsedIds={collapsedIds}
          onToggleCollapse={toggleCollapse}
          selectedRef={selectedRef}
          onSelectRef={onSelectRef}
          onOpenMenu={openMenuAt}
        />
      </div>

      <BranchContextMenu
        state={contextMenu}
        repository={repository}
        canMutate={canMutate}
        pending={mutationPending}
        onClose={() => setContextMenu(null)}
        runMutation={runMutation}
        onOpenDialog={onOpenDialog}
      />
    </nav>
  );
}

function HeadSection(props: {
  readonly repository: GitHistoryRepository;
  readonly headRef: GitHistoryRef | null;
  readonly selectedRef: string;
  readonly onSelectRef: (refName: string) => void;
  readonly onOpenMenu: (ref: GitHistoryRef, x: number, y: number) => void;
}) {
  const gt = useGT();
  const { repository, headRef } = props;
  if (!repository.head) return null;
  const targetName = headRef ? headRef.name : "HEAD";
  const label = repository.branch
    ? `${gt("HEAD")} (${repository.branch})`
    : `${gt("Detached HEAD")} · ${repository.head.slice(0, 8)}`;

  return (
    <div className="mt-1 border-t pt-1">
      <button
        type="button"
        aria-pressed={props.selectedRef === targetName}
        onClick={() => props.onSelectRef(targetName)}
        onContextMenu={(event) => {
          if (!headRef) return;
          event.preventDefault();
          props.onOpenMenu(headRef, event.clientX, event.clientY);
        }}
        className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring aria-pressed:bg-accent aria-pressed:font-medium"
      >
        <span className="size-2 shrink-0 rounded-full bg-warning" aria-hidden />
        <span className="min-w-0 flex-1 truncate">{label}</span>
      </button>
    </div>
  );
}

function RefTreeSection(props: {
  readonly id: string;
  readonly title: string;
  readonly nodes: readonly RefTreeNode[];
  readonly collapsedIds: ReadonlySet<string>;
  readonly onToggleCollapse: (id: string) => void;
  readonly selectedRef: string;
  readonly onSelectRef: (refName: string) => void;
  readonly onDoubleClickRef?: ((ref: GitHistoryRef) => void) | undefined;
  readonly onOpenMenu: (ref: GitHistoryRef, x: number, y: number) => void;
}) {
  const collapsed = props.collapsedIds.has(props.id);
  return (
    <section className="mt-1 border-t pt-1">
      <button
        type="button"
        aria-expanded={!collapsed}
        onClick={() => props.onToggleCollapse(props.id)}
        className="flex w-full items-center gap-1 px-2 py-1 text-left text-2xs font-semibold text-muted-foreground hover:text-foreground"
      >
        {collapsed ? (
          <ChevronRightIcon size={12} aria-hidden />
        ) : (
          <ChevronDownIcon size={12} aria-hidden />
        )}
        <span>{props.title}</span>
      </button>
      {!collapsed
        ? props.nodes.map((node) => (
            <RefTreeNodeRow
              key={node.id}
              node={node}
              depth={1}
              collapsedIds={props.collapsedIds}
              onToggleCollapse={props.onToggleCollapse}
              selectedRef={props.selectedRef}
              onSelectRef={props.onSelectRef}
              onDoubleClickRef={props.onDoubleClickRef}
              onOpenMenu={props.onOpenMenu}
            />
          ))
        : null}
    </section>
  );
}

function RefTreeNodeRow(props: {
  readonly node: RefTreeNode;
  readonly depth: number;
  readonly collapsedIds: ReadonlySet<string>;
  readonly onToggleCollapse: (id: string) => void;
  readonly selectedRef: string;
  readonly onSelectRef: (refName: string) => void;
  readonly onDoubleClickRef?: ((ref: GitHistoryRef) => void) | undefined;
  readonly onOpenMenu: (ref: GitHistoryRef, x: number, y: number) => void;
}) {
  const gt = useGT();
  const { node, depth } = props;
  const paddingStart = `${depth * 12 + 8}px`;

  if (node.kind === "folder") {
    const collapsed = props.collapsedIds.has(node.id);
    return (
      <div>
        <button
          type="button"
          style={{ paddingInlineStart: paddingStart }}
          aria-expanded={!collapsed}
          onClick={() => props.onToggleCollapse(node.id)}
          className="flex w-full items-center gap-1.5 pe-2 py-1 text-left text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          {collapsed ? (
            <ChevronRightIcon size={12} aria-hidden />
          ) : (
            <ChevronDownIcon size={12} aria-hidden />
          )}
          <FolderIcon size={12} className="shrink-0" aria-hidden />
          <span dir="ltr" className="truncate">
            {node.label}
          </span>
        </button>
        {!collapsed
          ? node.children.map((child) => (
              <RefTreeNodeRow key={child.id} {...props} node={child} depth={depth + 1} />
            ))
          : null}
      </div>
    );
  }

  const handleOpenActions = (event: ReactMouseEvent<HTMLElement>) => {
    event.preventDefault();
    event.stopPropagation();
    const rect = event.currentTarget.getBoundingClientRect();
    props.onOpenMenu(node.ref, event.clientX || rect.right, event.clientY || rect.bottom);
  };

  return (
    <div
      onContextMenu={handleOpenActions}
      className="group flex items-center hover:bg-accent has-[button[aria-pressed=true]]:bg-accent"
    >
      <button
        type="button"
        style={{ paddingInlineStart: paddingStart }}
        aria-pressed={props.selectedRef === node.ref.name}
        onClick={() => props.onSelectRef(node.ref.name)}
        onDoubleClick={() => props.onDoubleClickRef?.(node.ref)}
        className="flex min-w-0 flex-1 items-center gap-1.5 py-1 pe-1 text-left focus-visible:outline-2 focus-visible:outline-ring aria-pressed:font-medium"
      >
        {node.ref.kind === "tag" ? (
          <TagIcon size={12} className="shrink-0 text-muted-foreground" aria-hidden />
        ) : (
          <GitBranchIcon
            size={12}
            className={node.isCurrent ? "shrink-0 text-primary" : "shrink-0 text-muted-foreground"}
            aria-hidden
          />
        )}
        <span dir="ltr" className="truncate">
          {node.isCurrent ? "● " : ""}
          {node.label}
        </span>
      </button>
      <button
        type="button"
        aria-label={gt("Actions for {name}", { name: node.shortName })}
        onClick={handleOpenActions}
        className="me-1 rounded p-0.5 text-muted-foreground opacity-0 hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100"
      >
        <MoreHorizontalIcon size={13} aria-hidden />
      </button>
    </div>
  );
}
