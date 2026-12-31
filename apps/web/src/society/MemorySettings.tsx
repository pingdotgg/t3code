/**
 * Settings > Memory: the UniiChat binary-tree memory every agent reads, with scope selection,
 * stats, direct notes, FTS5 search, a collapsible tree inspector and the rendered prompt view.
 */

import { useEffect, useRef, useState } from "react";
import { ChevronRightIcon, RefreshCwIcon } from "lucide-react";
import { useGT } from "gt-react";
import {
  formatModelSelection,
  isMemoryScope,
  pickFallbackModel,
  type MemoryLeaf,
  type MemoryNode,
  type MemoryScope,
  type MemorySearchHit,
  type MemoryTreeView,
  type MemoryZoomResult,
  type RoleModelSelection,
  type RoleModelsConfig,
  type SocietyProject,
} from "@t3tools/society/protocol";

import { SettingsSection } from "../components/settings/settingsLayout";
import { WorkspacePageContainer } from "../components/WorkspacePageContainer";
import { fetchMemoryTree, searchMemory, zoomMemoryNode } from "./api";
import { RoleModelControl, SOCIETY_SELECT_CLASS } from "./RoleModelsSettings";
import {
  societyActions,
  subscribeSocietyBusEvent,
  useSocietyRefreshOnMount,
  useSocietyStore,
} from "./store";
import {
  Badge,
  Button,
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Input,
  Spinner,
  Textarea,
  cn,
} from "./ui";

interface TreeInspector {
  readonly expanded: ReadonlySet<number>;
  readonly zoomCache: Readonly<Record<number, MemoryZoomResult>>;
  readonly zoomPending: ReadonlySet<number>;
  readonly zoomErrors: Readonly<Record<number, string>>;
  readonly toggle: (nodeId: number, open: boolean) => void;
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function projectScope(projectId: string): MemoryScope {
  return `project:${projectId}`;
}

function projectScopeLabel(project: SocietyProject): string {
  return project.name.length > 0 ? project.name : project.slug;
}

function formatWhen(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatSpan(startIso: string, endIso: string): string {
  const start = formatWhen(startIso);
  const end = formatWhen(endIso);
  return start === end ? start : `${start} – ${end}`;
}

export function MemorySettings() {
  const gt = useGT();
  const store = useSocietyStore();
  useSocietyRefreshOnMount();
  const snapshot = store.snapshot;
  const projects = snapshot?.projects ?? [];
  const availableModels = snapshot?.availableModels ?? [];
  const roleModels = snapshot?.roleModels ?? {};
  const defaultModel = snapshot?.defaultModel ?? null;
  const compactorSelection = roleModels.compactor ?? null;
  const autoFallbackModel =
    compactorSelection === null && defaultModel === null
      ? pickFallbackModel(availableModels)
      : null;
  const effectiveCompactorLabel =
    compactorSelection !== null
      ? formatModelSelection(compactorSelection)
      : defaultModel !== null
        ? formatModelSelection(defaultModel)
        : autoFallbackModel !== null
          ? gt`auto: ${{ model: formatModelSelection(autoFallbackModel) }}`
          : formatModelSelection(null);

  const [scope, setScope] = useState<MemoryScope>("global");
  const [reloadKey, setReloadKey] = useState(0);
  const [treeResult, setTreeResult] = useState<{
    readonly scope: MemoryScope;
    readonly key: string;
    readonly tree: MemoryTreeView;
    readonly scopes: MemoryScope[];
  } | null>(null);
  const [treeError, setTreeError] = useState<{
    readonly key: string;
    readonly message: string;
  } | null>(null);
  const [savingCompactor, setSavingCompactor] = useState(false);
  const [compactorError, setCompactorError] = useState<string | null>(null);
  const [noteText, setNoteText] = useState("");
  const [addingNote, setAddingNote] = useState(false);
  const [noteError, setNoteError] = useState<string | null>(null);
  const [noteNotice, setNoteNotice] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [searchResult, setSearchResult] = useState<{
    readonly key: string;
    readonly hits: MemorySearchHit[];
  } | null>(null);
  const [searchError, setSearchError] = useState<{
    readonly key: string;
    readonly message: string;
  } | null>(null);
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(new Set());
  const expandedRef = useRef<ReadonlySet<number>>(expanded);
  const [zoomCache, setZoomCache] = useState<Readonly<Record<number, MemoryZoomResult>>>({});
  const [zoomPending, setZoomPending] = useState<ReadonlySet<number>>(new Set());
  const [zoomErrors, setZoomErrors] = useState<Readonly<Record<number, string>>>({});

  const requestKey = `${scope}:${reloadKey}`;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps a live snapshot of expanded node ids for background memory.updated refreshes
  useEffect(() => {
    expandedRef.current = expanded;
  }, [expanded]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reloads the selected scope tree when live memory.updated events arrive
  useEffect(() => {
    let cancelled = false;
    const unsubscribe = subscribeSocietyBusEvent((event) => {
      if (event.type !== "memory.updated") return;
      const payload = event.payload as { readonly scope?: unknown } | null | undefined;
      if (payload?.scope === undefined || payload.scope === scope) {
        const openIds = Array.from(expandedRef.current);
        setZoomCache((previous) => {
          const retained: Record<number, MemoryZoomResult> = {};
          for (const id of openIds) {
            const existing = previous[id];
            if (existing !== undefined) retained[id] = existing;
          }
          return retained;
        });
        setReloadKey((current) => current + 1);
        for (const id of openIds) {
          void zoomMemoryNode(id, 1)
            .then((result) => {
              if (cancelled) return;
              setZoomCache((previous) => ({ ...previous, [id]: result }));
              setZoomErrors((previous) => {
                if (!(id in previous)) return previous;
                const next = { ...previous };
                delete next[id];
                return next;
              });
            })
            .catch((cause: unknown) => {
              if (cancelled) return;
              setZoomErrors((previous) => ({ ...previous, [id]: errorMessage(cause) }));
            });
        }
      }
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [scope]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the memory tree for the selected scope from the society API
  useEffect(() => {
    let cancelled = false;
    fetchMemoryTree(scope)
      .then((response) => {
        if (cancelled) return;
        setTreeResult({ scope, key: requestKey, tree: response.tree, scopes: response.scopes });
        setTreeError(null);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        setTreeError({ key: requestKey, message: errorMessage(cause) });
      });
    return () => {
      cancelled = true;
    };
  }, [scope, requestKey]);

  const tree = treeResult?.scope === scope ? treeResult.tree : null;
  const knownScopes = treeResult?.scopes ?? [];
  const loadError = treeError?.key === requestKey ? treeError.message : null;

  const projectScopes = projects.map((project) => ({
    project,
    scope: projectScope(project.t3_project_id),
  }));
  const extraScopes = knownScopes.filter(
    (candidate) =>
      candidate !== "global" && !projectScopes.some((entry) => entry.scope === candidate),
  );
  const scopeListed =
    scope === "global" ||
    projectScopes.some((entry) => entry.scope === scope) ||
    extraScopes.includes(scope);

  const searchKey = `${scope}:${query.trim()}`;
  const hits = searchResult?.key === searchKey ? searchResult.hits : null;
  const activeSearchError = searchError?.key === searchKey ? searchError.message : null;

  const reloadTree = () => {
    setExpanded(new Set());
    setZoomCache({});
    setZoomErrors({});
    setReloadKey((key) => key + 1);
  };

  const loadZoom = (nodeId: number) => {
    setZoomPending((previous) => new Set(previous).add(nodeId));
    setZoomErrors((previous) => {
      if (!(nodeId in previous)) return previous;
      const next = { ...previous };
      delete next[nodeId];
      return next;
    });
    void zoomMemoryNode(nodeId, 1)
      .then((result) => setZoomCache((previous) => ({ ...previous, [nodeId]: result })))
      .catch((cause: unknown) =>
        setZoomErrors((previous) => ({ ...previous, [nodeId]: errorMessage(cause) })),
      )
      .finally(() =>
        setZoomPending((previous) => {
          const next = new Set(previous);
          next.delete(nodeId);
          return next;
        }),
      );
  };

  const toggleNode = (nodeId: number, open: boolean) => {
    setExpanded((previous) => {
      const next = new Set(previous);
      if (open) next.add(nodeId);
      else next.delete(nodeId);
      return next;
    });
    if (open && zoomCache[nodeId] === undefined && !zoomPending.has(nodeId)) loadZoom(nodeId);
  };

  const inspector: TreeInspector = {
    expanded,
    zoomCache,
    zoomPending,
    zoomErrors,
    toggle: toggleNode,
  };

  const updateCompactor = (selection: RoleModelSelection | null) => {
    if (savingCompactor) return;
    setSavingCompactor(true);
    setCompactorError(null);
    const patch: RoleModelsConfig = { compactor: selection };
    void societyActions
      .updateRoleModels(patch)
      .catch((cause: unknown) => setCompactorError(errorMessage(cause)))
      .finally(() => setSavingCompactor(false));
  };

  const submitNote = () => {
    const text = noteText.trim();
    if (text.length === 0 || addingNote) return;
    setAddingNote(true);
    setNoteError(null);
    setNoteNotice(null);
    void societyActions
      .addMemoryNote(text, scope)
      .then(() => {
        setNoteText("");
        setNoteNotice(gt`Note added.`);
        reloadTree();
      })
      .catch((cause: unknown) => setNoteError(errorMessage(cause)))
      .finally(() => setAddingNote(false));
  };

  const runSearch = () => {
    const trimmed = query.trim();
    if (trimmed.length === 0 || searching) return;
    setSearching(true);
    setSearchError(null);
    const key = `${scope}:${trimmed}`;
    void searchMemory(trimmed, scope)
      .then((response) => setSearchResult({ key, hits: response.hits }))
      .catch((cause: unknown) => setSearchError({ key, message: errorMessage(cause) }))
      .finally(() => setSearching(false));
  };

  return (
    <div
      className="topbar-scroll-fade scrollbar-gutter-both flex-1 overflow-y-auto"
      data-settings-page-scroll
    >
      <WorkspacePageContainer width="readable" className="gap-8">
        <SettingsSection
          title={gt`UniiChat Binary-Tree Memory`}
          description={gt`Shared memory every agent reads: verbatim notes at the leaves and compacted summaries above them, injected into the master and project agents.`}
          headerAction={
            <Badge variant={compactorSelection === null ? "outline" : "secondary"} size="sm">
              {effectiveCompactorLabel}
            </Badge>
          }
        >
          <div className="flex flex-col gap-3 px-3 py-3 sm:px-4">
            <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-start sm:justify-between">
              <div className="flex min-w-0 flex-col gap-1">
                <label
                  htmlFor="society-memory-scope"
                  className="text-xs font-medium text-muted-foreground"
                >
                  {gt`Scope`}
                </label>
                <select
                  id="society-memory-scope"
                  className={cn(SOCIETY_SELECT_CLASS, "sm:w-56")}
                  value={scope}
                  onChange={(event) => {
                    if (isMemoryScope(event.target.value)) {
                      setExpanded(new Set());
                      setZoomCache({});
                      setZoomErrors({});
                      setScope(event.target.value);
                    }
                  }}
                >
                  <option value="global">{gt`Global`}</option>
                  {projectScopes.map((entry) => (
                    <option key={entry.scope} value={entry.scope}>
                      {projectScopeLabel(entry.project)}
                    </option>
                  ))}
                  {extraScopes.map((extra) => (
                    <option key={extra} value={extra}>
                      {extra}
                    </option>
                  ))}
                  {scopeListed ? null : <option value={scope}>{scope}</option>}
                </select>
              </div>
              <div className="flex min-w-0 flex-col gap-1">
                <span className="text-xs font-medium text-muted-foreground">
                  {gt`Compactor model`}
                </span>
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <RoleModelControl
                    value={compactorSelection}
                    availableModels={availableModels}
                    onChange={updateCompactor}
                    ariaLabel={gt`Memory compactor model`}
                    disabled={savingCompactor}
                  />
                  {savingCompactor ? <Spinner size="sm" tone="muted" aria-hidden /> : null}
                </div>
              </div>
            </div>
            <p className="text-xs text-muted-foreground">
              {gt`Compaction runs on ${{ model: effectiveCompactorLabel }}.`}
            </p>
            {compactorError !== null ? (
              <p role="alert" className="text-xs text-destructive">
                {compactorError}
              </p>
            ) : null}
            <div className="grid grid-cols-3 gap-2">
              <StatCard label={gt`Leaves`} value={tree?.totalLeaves} />
              <StatCard label={gt`Tree nodes`} value={tree?.totalNodes} />
              <StatCard label={gt`Uncompacted`} value={tree?.uncompactedLeaves} />
            </div>
          </div>
        </SettingsSection>

        <SettingsSection
          title={gt`Add a note`}
          description={gt`Pin a preference, decision or fact straight into the tree as a verbatim leaf.`}
        >
          <div className="flex flex-col gap-2 px-3 py-3 sm:px-4">
            <form
              className="flex flex-col gap-2 sm:flex-row sm:items-start"
              onSubmit={(event) => {
                event.preventDefault();
                submitNote();
              }}
            >
              <div className="min-w-0 flex-1">
                <Textarea
                  aria-label={gt`Memory note`}
                  rows={2}
                  placeholder={gt`A preference, decision, or fact every agent should know`}
                  value={noteText}
                  onChange={(event) => setNoteText(event.target.value)}
                />
              </div>
              <Button type="submit" size="sm" disabled={addingNote || noteText.trim().length === 0}>
                {addingNote ? <Spinner size="sm" tone="muted" aria-hidden /> : null}
                {gt`Add note`}
              </Button>
            </form>
            {noteError !== null ? (
              <p role="alert" className="text-xs text-destructive">
                {noteError}
              </p>
            ) : null}
            {noteNotice !== null ? (
              <p role="status" className="text-xs text-muted-foreground">
                {noteNotice}
              </p>
            ) : null}
          </div>
        </SettingsSection>

        <SettingsSection
          title={gt`Search memory`}
          description={gt`Full-text search over the verbatim leaves in this scope.`}
        >
          <div className="flex flex-col gap-2 px-3 py-3 sm:px-4">
            <form
              className="flex flex-col gap-2 sm:flex-row sm:items-center"
              onSubmit={(event) => {
                event.preventDefault();
                runSearch();
              }}
            >
              <div className="min-w-0 flex-1">
                <Input
                  type="search"
                  aria-label={gt`Search memory`}
                  placeholder={gt`Search notes and summaries`}
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                />
              </div>
              <Button
                type="submit"
                size="sm"
                variant="outline"
                disabled={searching || query.trim().length === 0}
              >
                {searching ? <Spinner size="sm" tone="muted" aria-hidden /> : null}
                {gt`Search`}
              </Button>
            </form>
            {activeSearchError !== null ? (
              <p role="alert" className="text-xs text-destructive">
                {activeSearchError}
              </p>
            ) : null}
            {hits !== null ? (
              hits.length === 0 ? (
                <p className="text-xs text-muted-foreground">{gt`No leaves match that search.`}</p>
              ) : (
                <ul className="flex flex-col gap-2">
                  {hits.map((hit) => (
                    <SearchHitCard key={hit.leaf.id} hit={hit} />
                  ))}
                </ul>
              )
            ) : null}
          </div>
        </SettingsSection>

        <SettingsSection
          title={gt`Memory tree`}
          description={gt`Each node summarises the span beneath it. Open a node to zoom in to its two children and the verbatim leaves.`}
          headerAction={
            <Button size="sm" variant="outline" onClick={reloadTree}>
              <RefreshCwIcon aria-hidden className="size-3.5" />
              {gt`Reload`}
            </Button>
          }
        >
          <div className="flex flex-col gap-2 px-3 py-3 sm:px-4">
            {loadError !== null ? (
              <p role="alert" className="text-xs text-destructive">
                {gt`Could not load the memory tree: ${{ error: loadError }}`}
              </p>
            ) : tree === null ? (
              <p
                role="status"
                className="inline-flex items-center gap-2 text-sm text-muted-foreground"
              >
                <Spinner size="sm" tone="muted" aria-hidden />
                {gt`Loading memory…`}
              </p>
            ) : tree.roots.length === 0 ? (
              <Empty size="compact">
                <EmptyHeader>
                  <EmptyTitle>{gt`No memory yet`}</EmptyTitle>
                  <EmptyDescription>
                    {gt`Notes, messages and outcomes recorded in this scope will build the tree here.`}
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : (
              <ul className="flex flex-col gap-1">
                {tree.roots.map((root) => (
                  <MemoryBranch
                    key={root.id}
                    node={root}
                    fallbackLeaf={root.leaf ?? null}
                    inspector={inspector}
                  />
                ))}
              </ul>
            )}
          </div>
        </SettingsSection>

        <SettingsSection
          title={gt`Rendered prompt view preview`}
          description={gt`The exact cache-friendly view injected into the master and project agents.`}
        >
          <div className="px-3 py-3 sm:px-4">
            <Collapsible>
              <CollapsibleTrigger className="group flex min-h-7 items-center gap-2 rounded-md text-sm font-normal text-foreground/70 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
                <ChevronRightIcon
                  aria-hidden
                  className="size-3.5 shrink-0 transition-transform duration-200 group-data-panel-open:rotate-90"
                />
                {gt`Show the rendered view`}
              </CollapsibleTrigger>
              <CollapsiblePanel>
                <pre className="mt-2 max-h-96 overflow-auto rounded-lg border border-border/60 bg-muted/20 p-3 font-mono text-xs leading-5 whitespace-pre-wrap break-words text-foreground/80">
                  {tree !== null && tree.rendered.length > 0
                    ? tree.rendered
                    : gt`Nothing rendered yet for this scope.`}
                </pre>
              </CollapsiblePanel>
            </Collapsible>
          </div>
        </SettingsSection>
      </WorkspacePageContainer>
    </div>
  );
}

function StatCard({
  label,
  value,
}: {
  readonly label: string;
  readonly value: number | undefined;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5 rounded-lg border border-border/60 bg-muted/20 px-3 py-2">
      <span className="truncate text-xs text-muted-foreground">{label}</span>
      <span className="text-base font-semibold tabular-nums text-foreground">
        {value === undefined ? "–" : value}
      </span>
    </div>
  );
}

function HighlightedSnippet({ snippet }: { readonly snippet: string }) {
  const parts = snippet.split(/(\[[^\]]+\])/g);
  const lengths = parts.map((part) => part.length + 1);
  const segments = parts.map((part, index) => ({
    key: lengths.slice(0, index).reduce((total, length) => total + length, 0),
    part,
    highlight: part.length > 2 && part.startsWith("[") && part.endsWith("]"),
  }));
  return (
    <>
      {segments.map((segment) =>
        segment.highlight ? (
          <mark key={segment.key} className="rounded-sm bg-warning/24 px-0.5 text-foreground">
            {segment.part.slice(1, -1)}
          </mark>
        ) : (
          <span key={segment.key}>{segment.part}</span>
        ),
      )}
    </>
  );
}

function SearchHitCard({ hit }: { readonly hit: MemorySearchHit }) {
  const gt = useGT();
  return (
    <li className="flex min-w-0 flex-col gap-1.5 rounded-lg border border-border/60 bg-muted/20 p-2.5">
      <p className="font-mono text-xs leading-5 whitespace-pre-wrap break-words text-foreground">
        <HighlightedSnippet snippet={hit.snippet} />
      </p>
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
        <Badge variant="outline" size="sm">
          {hit.leaf.source_type}
        </Badge>
        <span className="font-mono text-foreground/80">{hit.leaf.author}</span>
        <span>{formatWhen(hit.leaf.created_at)}</span>
        {hit.node_id !== null ? (
          <code className="font-mono">{`[m:${hit.node_id}]`}</code>
        ) : (
          <span>{gt`uncompacted`}</span>
        )}
      </div>
    </li>
  );
}

function LeafCard({ leaf }: { readonly leaf: MemoryLeaf }) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5 rounded-lg border border-border/60 bg-muted/30 p-2.5">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
        <Badge variant="outline" size="sm">
          {leaf.source_type}
        </Badge>
        <span className="font-mono text-foreground/80">{leaf.author}</span>
        <span>{formatWhen(leaf.created_at)}</span>
        <code className="font-mono">{`leaf:${leaf.id}`}</code>
      </div>
      <p className="font-mono text-xs leading-5 whitespace-pre-wrap break-words text-foreground">
        {leaf.content}
      </p>
    </div>
  );
}

function MemoryBranch({
  node,
  fallbackLeaf,
  inspector,
}: {
  readonly node: MemoryNode;
  readonly fallbackLeaf: MemoryLeaf | null;
  readonly inspector: TreeInspector;
}) {
  const gt = useGT();
  const open = inspector.expanded.has(node.id);
  const zoom = inspector.zoomCache[node.id];
  const pending = inspector.zoomPending.has(node.id);
  const error = inspector.zoomErrors[node.id];
  const leaf = zoom !== undefined ? (zoom.leaf ?? fallbackLeaf) : fallbackLeaf;

  return (
    <li className="min-w-0">
      <Collapsible open={open} onOpenChange={(next) => inspector.toggle(node.id, next)}>
        <CollapsibleTrigger className="group flex w-full min-w-0 items-start gap-2 rounded-lg px-2 py-1.5 text-left outline-none hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
          <ChevronRightIcon
            aria-hidden
            className="mt-0.5 size-3.5 shrink-0 text-muted-foreground transition-transform duration-200 group-data-panel-open:rotate-90"
          />
          <span className="flex min-w-0 flex-1 flex-col gap-1">
            <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              <code className="font-mono text-xs text-muted-foreground">{`[m:${node.id}]`}</code>
              <Badge variant="outline" size="sm">{`L${node.level}`}</Badge>
              <span className="text-xs text-muted-foreground">
                {formatSpan(node.span_start, node.span_end)}
              </span>
            </span>
            <span className="min-w-0 text-xs leading-5 whitespace-pre-wrap break-words text-foreground">
              {node.summary}
            </span>
          </span>
        </CollapsibleTrigger>
        <CollapsiblePanel>
          <div className="ms-4 mb-2 flex min-w-0 flex-col gap-2 border-s border-border/60 ps-3">
            {pending && zoom === undefined ? (
              <p
                role="status"
                className="inline-flex items-center gap-2 text-xs text-muted-foreground"
              >
                <Spinner size="sm" tone="muted" aria-hidden />
                {gt`Loading node…`}
              </p>
            ) : null}
            {error !== undefined ? (
              <p role="alert" className="text-xs text-destructive">
                {error}
              </p>
            ) : null}
            {leaf !== null ? <LeafCard leaf={leaf} /> : null}
            {zoom !== undefined && zoom.children.length > 0 ? (
              <ul className="flex min-w-0 flex-col gap-1">
                {zoom.children.map((child) => (
                  <MemoryBranch
                    key={child.node.id}
                    node={child.node}
                    fallbackLeaf={child.leaf}
                    inspector={inspector}
                  />
                ))}
              </ul>
            ) : null}
            {zoom !== undefined && zoom.children.length === 0 && leaf === null ? (
              <p className="text-xs text-muted-foreground">{gt`This node has no children.`}</p>
            ) : null}
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </li>
  );
}
