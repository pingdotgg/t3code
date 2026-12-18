import { useEffect, useEffectEvent, useId, useMemo, useRef, useState } from "react";
import type {
  PullRequestCodeViewProps,
  PullRequestRevisionFile,
} from "@t3tools/pr-review-plugin-api";

import {
  codeNeighborhood,
  codeRevision,
  codeSourcePosition,
  findCodeProvider,
  readSelectedCode,
  type CodeClient,
  type CodeNode,
  type CodeProvider,
  type CodeQuery,
  type CodeReadResult,
  type CodeResult,
} from "./code.ts";
import styles from "./explore.module.css";

type Props = PullRequestCodeViewProps & { readonly onNarrative: () => void };
type Target = { readonly path: string; readonly node?: CodeNode };
type Relation = "symbols" | "incoming" | "outgoing" | "impact" | "tests";
type ResultState = CodeReadResult | { readonly status: "idle" | "loading" };

const notices = {
  idle: "Choose a changed file to explore its symbols and dependencies.",
  loading: "Reading the selected workspace index…",
  stale:
    "The workspace index changed or is stale. Refresh to read one consistent index generation.",
  unindexed: "The workspace index is not ready. Refresh after indexing completes.",
  denied: "Code exploration is not permitted in this review context.",
  unavailable:
    "Code exploration is unavailable here. Changed files, source previews, and Narrative remain available.",
  incompatible: "This index does not support the requested query.",
  invalid:
    "The code provider returned an unsupported result. Refresh or check the selected index provider.",
  cancelled: "The previous code query was cancelled.",
} as const;

function targetKey(target: Target | undefined): string {
  return JSON.stringify([target?.path, target?.node?.id]);
}

function targetForNode(node: CodeNode): Target {
  return node.kind === "file" || node.kind === "import"
    ? { path: node.path }
    : { path: node.path, node };
}

function fileName(path: string): string {
  return path.split("/").at(-1) ?? path;
}

function changedRanges(props: Props, path: string) {
  return props.files
    .find((file) => file.path === path)
    ?.changedRanges?.filter((range) => range.side === "right")
    .map((range) => ({ start: range.startLine, end: range.endLine }));
}

function queryFor(
  target: Target | undefined,
  relation: Relation,
  depth: 1 | 2,
): CodeQuery | undefined {
  if (!target) return undefined;
  if (target.node) {
    const symbol = {
      name: target.node.qualifiedName.length <= 512 ? target.node.qualifiedName : target.node.name,
      filePath: target.path,
      line: target.node.startLine,
    };
    return {
      operation:
        relation === "incoming"
          ? "callers"
          : relation === "impact"
            ? "impact"
            : relation === "tests"
              ? "tests"
              : "callees",
      symbol,
      depth,
      limit: 100,
    };
  }
  if (relation === "incoming" || relation === "outgoing") {
    return {
      operation: "dependencies",
      filePath: target.path,
      direction: relation === "incoming" ? "imported-by" : "imports",
      limit: 100,
    };
  }
  return { operation: "symbols", filePath: target.path, limit: 100 };
}

export function ExplorePanel(props: Props) {
  const provider = findCodeProvider(props.featureContext, props.queryProjectCode);
  return provider.status === "available" ? (
    <Explorer key={provider.provider.key} {...props} reader={provider.provider} />
  ) : (
    <Explorer {...props} unavailable={provider.status} />
  );
}

function Explorer(
  props: Props & {
    readonly reader?: CodeProvider;
    readonly unavailable?: "unavailable" | "incompatible";
  },
) {
  const [history, setHistory] = useState<readonly Target[]>(() =>
    props.files[0] ? [{ path: props.files[0].path }] : [],
  );
  const [historyIndex, setHistoryIndex] = useState(0);
  const target = history[historyIndex];
  const [relation, setRelation] = useState<Relation>("symbols");
  const [depth, setDepth] = useState<1 | 2>(1);
  const [search, setSearch] = useState("");
  const [submittedSearch, setSubmittedSearch] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [response, setResponse] = useState<{
    readonly client: CodeClient | undefined;
    readonly key: string | undefined;
    readonly state: ResultState;
  }>({ client: undefined, key: undefined, state: { status: "idle" } });
  const request = useRef<AbortController | null>(null);
  const query = submittedSearch
    ? { operation: "search" as const, text: submittedSearch, limit: 100 }
    : queryFor(target, relation, depth);
  const ranges =
    query?.operation === "symbols" && query.filePath
      ? changedRanges(props, query.filePath)
      : undefined;
  const reviewRevision = props.commitOid ?? props.headOid;
  const queryKey = JSON.stringify([query, refresh, ranges, reviewRevision]);
  const currentClient = props.reader?.client;

  const loadQuery = useEffectEvent((selectedQueryKey: string, client: CodeClient | undefined) => {
    if (!props.reader || !query || props.reader.client !== client) return;
    const controller = new AbortController();
    request.current = controller;
    void readSelectedCode(props.reader, query, {
      signal: controller.signal,
      ...(ranges && typeof props.readRevisionFile === "function"
        ? {
            review: {
              revision: reviewRevision,
              lineRanges: ranges,
              readFile: props.readRevisionFile,
            },
          }
        : {}),
    }).then((state) => {
      if (!controller.signal.aborted) setResponse({ client, key: selectedQueryKey, state });
    });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Synchronizes the selected graph query with the scoped external index and cancels obsolete results.
  useEffect(() => {
    loadQuery(queryKey, currentClient);
    return () => request.current?.abort();
  }, [queryKey, currentClient]);

  function select(next: Target) {
    if (targetKey(next) !== targetKey(target)) {
      const entries = [...history.slice(0, historyIndex + 1), next].slice(-40);
      setHistory(entries);
      setHistoryIndex(entries.length - 1);
    }
    setSubmittedSearch("");
    setSearch("");
    setRelation(next.node ? "incoming" : "symbols");
  }

  function travel(index: number) {
    setHistoryIndex(index);
    setSubmittedSearch("");
    setSearch("");
    setRelation(history[index]?.node ? "incoming" : "symbols");
  }

  const isCurrent = response.key === queryKey && response.client === currentClient;
  const result = response.state.status === "ready" && isCurrent ? response.state.result : undefined;
  const displayedState =
    props.unavailable ?? (props.reader && query && !isCurrent ? "loading" : response.state.status);
  const revision = result ? codeRevision(result, props.commitOid ?? props.headOid) : undefined;
  const needle = search.trim().toLowerCase();
  const files = needle
    ? props.files.filter((file) => file.path.toLowerCase().includes(needle))
    : props.files;
  const labels = target?.node
    ? { incoming: "Callers", outgoing: "Callees", impact: "Impact", tests: "Candidate tests" }
    : {
        symbols: result?.operation === "affected" ? "Changed symbols" : "File symbols",
        incoming: "Dependents",
        outgoing: "Dependencies",
      };

  return (
    <section
      className={styles.explorer}
      aria-label="Code explorer"
      aria-busy={displayedState === "loading"}
    >
      <header className={styles.header}>
        <div className={styles.heading}>
          <span className={styles.eyebrow}>PR Lens · Explore</span>
          <h2>{target?.node?.name ?? (target ? fileName(target.path) : "Explore this change")}</h2>
        </div>
        <div className={styles.actions}>
          <button
            className={styles.button}
            type="button"
            aria-label="Previous selection"
            disabled={historyIndex === 0}
            onClick={() => travel(historyIndex - 1)}
          >
            ←
          </button>
          <button
            className={styles.button}
            type="button"
            aria-label="Next selection"
            disabled={historyIndex >= history.length - 1}
            onClick={() => travel(historyIndex + 1)}
          >
            →
          </button>
          <button
            className={styles.button}
            type="button"
            disabled={!props.reader || displayedState === "loading"}
            onClick={() => {
              setRefresh((value) => value + 1);
            }}
          >
            Refresh index
          </button>
        </div>
      </header>
      <form
        className={styles.toolbar}
        onSubmit={(event) => {
          event.preventDefault();
          if (props.reader && search.trim()) setSubmittedSearch(search.trim());
        }}
      >
        <input
          className={styles.search}
          aria-label="Search files and symbols"
          placeholder="Find a file or symbol…"
          value={search}
          onChange={(event) => setSearch(event.currentTarget.value)}
          maxLength={2048}
        />
        <button className={styles.button} type="submit" disabled={!props.reader || !search.trim()}>
          Search index
        </button>
        {submittedSearch && (
          <button
            className={styles.button}
            type="button"
            onClick={() => {
              setSearch("");
              setSubmittedSearch("");
            }}
          >
            Clear search
          </button>
        )}
        <div className={styles.segmented} role="group" aria-label="Relationship direction">
          {Object.entries(labels).map(([key, label]) => (
            <button
              key={key}
              type="button"
              aria-pressed={!submittedSearch && relation === key}
              onClick={() => {
                setRelation(key as Relation);
                setSubmittedSearch("");
              }}
            >
              {label}
            </button>
          ))}
        </div>
        {target?.node && !submittedSearch && (
          <div className={styles.segmented} role="group" aria-label="Graph depth">
            {([1, 2] as const).map((hops) => (
              <button
                key={hops}
                type="button"
                aria-pressed={depth === hops}
                onClick={() => setDepth(hops)}
              >
                {hops} {hops === 1 ? "hop" : "hops"}
              </button>
            ))}
          </div>
        )}
      </form>
      {displayedState !== "ready" ? (
        <p
          className={styles.status}
          data-tone={
            displayedState === "loading" || displayedState === "idle" ? undefined : "attention"
          }
          role="status"
        >
          {notices[displayedState]}
          {props.unavailable && (
            <button className={styles.button} type="button" onClick={props.onNarrative}>
              Open Narrative
            </button>
          )}
        </p>
      ) : (
        result && (
          <p
            className={styles.status}
            data-tone={revision === "different-commit" ? "attention" : undefined}
            role="status"
          >
            <span className={styles.badge}>
              {result.coverage.state === "complete" ? "Static index" : "Partial static index"}
            </span>
            <span>
              {result.coverage.filesIndexed} indexed ·{" "}
              {result.coverage.filesSkipped +
                result.coverage.filesUnsupported +
                result.coverage.filesFailed}{" "}
              skipped, unsupported, or failed · {result.coverage.pendingReferences} unresolved
            </span>
            {revision === "different-commit" && (
              <span>
                The index describes another commit. Review source is verified before any line jump.
              </span>
            )}
            {revision === "unknown" && (
              <span>The indexed revision is unknown. Line jumps require matching source.</span>
            )}
            {result.coverage.resultLimitReached && (
              <span>Result limit reached; some relationships are omitted.</span>
            )}
          </p>
        )
      )}
      <div className={styles.body}>
        <aside className={styles.files} aria-label="Changed files">
          <div className={styles.sectionHeading}>
            <h3>Changed files</h3>
            <span>
              {props.files.length}
              {props.hasMoreFiles ? "+" : ""}
            </span>
          </div>
          <ul className={styles.list}>
            {files.slice(0, 100).map((file) => (
              <li key={file.path}>
                <button
                  className={styles.file}
                  type="button"
                  aria-current={target?.path === file.path && !target.node ? "true" : undefined}
                  onClick={() => select({ path: file.path })}
                >
                  <strong>{fileName(file.path)}</strong>
                  <small>{file.path}</small>
                  <span className={styles.counts}>
                    <ins>+{file.additions}</ins>
                    <del>−{file.deletions}</del>
                    {file.unresolvedThreads > 0 && (
                      <span>{file.unresolvedThreads} open threads</span>
                    )}
                  </span>
                </button>
              </li>
            ))}
          </ul>
          {files.length === 0 && (
            <p className={styles.note}>
              {needle
                ? "No loaded changed files match."
                : "No changed files are loaded. Search the linked index or open Narrative."}
            </p>
          )}
          {(props.hasMoreFiles || props.files.length > 100) && (
            <p className={styles.note}>
              Showing the loaded review files, up to 100. The host diff may contain more.
            </p>
          )}
          {props.reviewThreadsTruncated && (
            <p className={styles.note}>Some review threads are outside the loaded page.</p>
          )}
        </aside>
        <main className={styles.map} aria-label="Code relationships">
          {result ? (
            <ResultMap
              result={result}
              target={target}
              relation={relation}
              depth={depth}
              select={select}
            />
          ) : (
            <div className={styles.empty}>
              <span className={styles.eyebrow}>Start with the change</span>
              <strong>
                {displayedState === "loading"
                  ? "Reading code relationships"
                  : target
                    ? fileName(target.path)
                    : "Choose a file or find a symbol"}
              </strong>
              <p>
                {displayedState === "loading"
                  ? "Checking the index generation before displaying source relationships."
                  : "Changed files are available now. A workspace index adds symbols, dependencies, callers, impact, and candidate tests."}
              </p>
              {displayedState !== "loading" && (
                <button className={styles.button} type="button" onClick={props.onNarrative}>
                  Read the review narrative
                </button>
              )}
            </div>
          )}
        </main>
        <Inspector
          key={`${targetKey(target)}:${result?.index.generation ?? "none"}`}
          {...props}
          target={target}
          result={result}
          select={select}
          onRelation={setRelation}
        />
      </div>
    </section>
  );
}

function ResultMap({
  result,
  target,
  relation,
  depth,
  select,
}: {
  readonly result: CodeResult;
  readonly target: Target | undefined;
  readonly relation: Relation;
  readonly depth: 1 | 2;
  readonly select: (target: Target) => void;
}) {
  if (result.selection.state === "ambiguous") {
    return (
      <div className={styles.empty}>
        <strong>Choose the intended symbol</strong>
        <p>Several definitions match this query. No call target has been guessed.</p>
        <NodeList nodes={result.selection.candidates} select={select} />
      </div>
    );
  }
  if (result.selection.state === "not-found") {
    return (
      <div className={styles.empty}>
        <strong>This symbol is not in the current result</strong>
        <p>A missing match does not prove the symbol is unused or absent from the source.</p>
      </div>
    );
  }
  if (
    result.operation === "search" ||
    result.operation === "symbols" ||
    result.edges.length === 0
  ) {
    const nodes = result.matches.length
      ? result.matches.map((match) => match.symbol)
      : result.nodes.filter((node) => node.kind !== "file");
    const relatedFiles = result.files.filter((file) => file.path !== target?.path);
    return (
      <>
        <div className={styles.mapSummary}>
          <span>
            {result.operation === "search"
              ? "Search results"
              : result.operation === "dependencies"
                ? relation === "incoming"
                  ? "Files depending on this file"
                  : "Files this file depends on"
                : result.operation === "tests"
                  ? "Candidate tests"
                  : result.operation === "impact"
                    ? "Potential impact"
                    : "Indexed symbols"}
          </span>
          <span>
            {nodes.length} symbols · {relatedFiles.length} related files
          </span>
        </div>
        <div className={styles.files}>
          {result.operation === "dependencies" && (
            <p className={styles.note}>
              The provider returns related files without connecting edges. These dependencies can
              include imports and cross-file references.
            </p>
          )}
          <NodeList nodes={nodes} select={select} />
          {relatedFiles.length > 0 && (
            <section className={styles.section}>
              <div className={styles.sectionHeading}>
                <h3>Related files</h3>
              </div>
              <ul className={styles.list}>
                {relatedFiles.map((file) => (
                  <li key={file.path}>
                    <button
                      className={styles.entity}
                      type="button"
                      onClick={() => select({ path: file.path })}
                    >
                      <strong>{fileName(file.path)}</strong>
                      <small>{file.path}</small>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {nodes.length === 0 && relatedFiles.length === 0 && (
            <p className={styles.note}>
              No indexed matches were returned. The index cannot establish that this code has no
              dependencies, callers, or tests.
            </p>
          )}
        </div>
      </>
    );
  }
  return <NeighborhoodMap result={result} target={target} depth={depth} select={select} />;
}

function NodeList({
  nodes,
  select,
  selectedId,
}: {
  readonly nodes: readonly CodeNode[];
  readonly select: (target: Target) => void;
  readonly selectedId?: string;
}) {
  return (
    <ul className={styles.list}>
      {nodes.slice(0, 100).map((node) => (
        <li key={node.id}>
          <button
            className={styles.entity}
            type="button"
            aria-current={node.id === selectedId ? "true" : undefined}
            onClick={() => select(targetForNode(node))}
          >
            <strong>{node.name}</strong>
            <small>
              {node.kind} · {node.path}:{node.startLine}
            </small>
          </button>
        </li>
      ))}
    </ul>
  );
}

function NeighborhoodMap({
  result,
  target,
  depth,
  select,
}: {
  readonly result: CodeResult;
  readonly target: Target | undefined;
  readonly depth: 1 | 2;
  readonly select: (target: Target) => void;
}) {
  const markerId = useId().replace(/:/g, "");
  const layout = useMemo(() => {
    const focus = target?.node
      ? [target.node.id]
      : result.nodes.filter((node) => node.path === target?.path).map((node) => node.id);
    const roots = focus.length ? focus : result.nodes.slice(0, 1).map((node) => node.id);
    const neighborhood = codeNeighborhood(result, roots, { direction: "both", depth });
    const incoming = codeNeighborhood(result, roots, { direction: "incoming", depth });
    const outgoing = codeNeighborhood(result, roots, { direction: "outgoing", depth });
    const visible = neighborhood.nodes
      .toSorted(
        (left, right) =>
          neighborhood.depthById.get(left.id)! - neighborhood.depthById.get(right.id)!,
      )
      .slice(0, 60);
    const groups = new Map<number, CodeNode[]>();
    for (const node of visible) {
      const before = incoming.depthById.get(node.id);
      const after = outgoing.depthById.get(node.id);
      const column = roots.includes(node.id)
        ? 0
        : before !== undefined && (after === undefined || before < after)
          ? -before
          : (after ?? neighborhood.depthById.get(node.id) ?? 1);
      const group = groups.get(column) ?? [];
      group.push(node);
      groups.set(column, group);
    }
    const columns = [...groups.keys()].sort((a, b) => a - b);
    const height = Math.max(
      310,
      Math.max(...[...groups.values()].map((group) => group.length), 1) * 80 + 70,
    );
    const positions = new Map<string, { node: CodeNode; x: number; y: number }>();
    for (const [index, column] of columns.entries()) {
      const group = groups.get(column)!;
      group.forEach((node, row) =>
        positions.set(node.id, {
          node,
          x: index * 235 + 24,
          y: (height - group.length * 80) / 2 + row * 80 + 12,
        }),
      );
    }
    return {
      roots,
      positions,
      columns,
      height,
      width: Math.max(400, columns.length * 235 + 18),
      edges: [
        ...new Map(
          neighborhood.edges
            .filter((edge) => positions.has(edge.source) && positions.has(edge.target))
            .map((edge) => [JSON.stringify(edge), edge]),
        ).values(),
      ],
      limited: neighborhood.truncated || visible.length < neighborhood.nodes.length,
      total: neighborhood.nodes.length,
    };
  }, [result, target, depth]);

  return (
    <>
      <div className={styles.mapSummary}>
        <span>
          {layout.positions.size} symbols · {layout.edges.length} supporting relationships
        </span>
        <span>
          {layout.limited
            ? "Bounded neighborhood · more may exist"
            : "Static candidates · select a symbol to continue"}
        </span>
      </div>
      <div
        className={styles.canvas}
        role="region"
        aria-label="Symbol relationship graph"
        tabIndex={0}
      >
        <svg
          width={layout.width}
          height={layout.height}
          viewBox={`0 0 ${layout.width} ${layout.height}`}
          role="group"
          aria-label="Indexed symbol relationships"
        >
          <defs>
            <marker
              id={markerId}
              viewBox="0 0 10 10"
              refX="9"
              refY="5"
              markerWidth="6"
              markerHeight="6"
              orient="auto-start-reverse"
            >
              <path d="M 0 0 L 10 5 L 0 10 z" fill="currentColor" />
            </marker>
          </defs>
          {layout.columns.map((column, index) => (
            <text className={styles.columnLabel} key={column} x={index * 235 + 24} y={25}>
              {column === 0
                ? "Selected source"
                : column < 0
                  ? `${Math.abs(column)} hop upstream`
                  : `${column} hop downstream`}
            </text>
          ))}
          {layout.edges.map((edge) => {
            const from = layout.positions.get(edge.source)!;
            const to = layout.positions.get(edge.target)!;
            const forward = from.x <= to.x;
            const x1 = from.x + (forward ? 190 : 0);
            const x2 = to.x + (forward ? 0 : 190);
            const y1 = from.y + 29;
            const y2 = to.y + 29;
            const curve =
              edge.source === edge.target
                ? `M ${x1} ${y1} C ${x1 + 50} ${y1 - 65}, ${x1 - 60} ${y1 - 65}, ${x1 - 35} ${from.y}`
                : from.x === to.x
                  ? `M ${from.x + 190} ${y1} C ${from.x + 225} ${y1}, ${to.x + 225} ${y2}, ${to.x + 190} ${y2}`
                  : `M ${x1} ${y1} C ${(x1 + x2) / 2} ${y1}, ${(x1 + x2) / 2} ${y2}, ${x2} ${y2}`;
            return (
              <path
                key={JSON.stringify(edge)}
                className={styles.edge}
                data-focused={
                  layout.roots.includes(edge.source) || layout.roots.includes(edge.target)
                }
                d={curve}
                markerEnd={`url(#${markerId})`}
                strokeDasharray={edge.evidenceGrade === "heuristic-candidate" ? "4 3" : undefined}
              >
                <title>
                  {from.node.name} → {to.node.name} · {edge.kind} · {edge.evidenceGrade}
                  {edge.provenance ? ` · ${edge.provenance}` : ""}
                </title>
              </path>
            );
          })}
          {[...layout.positions.values()].map(({ node, x, y }) => (
            <g
              className={styles.node}
              key={node.id}
              transform={`translate(${x} ${y})`}
              data-selected={layout.roots.includes(node.id)}
              role="button"
              tabIndex={0}
              aria-label={`Explore ${node.name} in ${node.path}`}
              onClick={() => select(targetForNode(node))}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  select(targetForNode(node));
                }
              }}
            >
              <title>
                {node.qualifiedName} · {node.path}:{node.startLine}
              </title>
              <rect width={190} height={58} rx={7} />
              <text x={12} y={22}>
                {node.name.length > 25 ? `${node.name.slice(0, 24)}…` : node.name}
              </text>
              <text className={styles.nodeMeta} x={12} y={41}>
                {`${fileName(node.path)} · ${node.kind}`.slice(0, 32)}
              </text>
            </g>
          ))}
        </svg>
      </div>
      <p className={styles.status}>
        Arrows are provider-supplied edges. Dashed edges are heuristic candidates; missing edges do
        not establish safety.
      </p>
    </>
  );
}

function Inspector(
  props: Props & {
    readonly target: Target | undefined;
    readonly result: CodeResult | undefined;
    readonly select: (target: Target) => void;
    readonly onRelation: (relation: Relation) => void;
  },
) {
  const { target, result } = props;
  const [tab, setTab] = useState<"details" | "source">("details");
  const [source, setSource] = useState<PullRequestRevisionFile | undefined>(undefined);
  const [sourceBusy, setSourceBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [verified, setVerified] = useState(false);
  const request = useRef<AbortController | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Cancels source reads and reveal responses when the selected source changes or unmounts.
  useEffect(() => () => request.current?.abort(), []);

  async function loadSource(openDiff = false) {
    if (!target) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setSourceBusy(true);
    setNotice("");
    try {
      const pathSide = target.node
        ? "right"
        : (props.files.find((file) => file.path === target.path)?.pathSide ?? "right");
      if (openDiff && !target.node) {
        const revealed = await props.revealLocation(target.path, undefined, { pathSide });
        if (!controller.signal.aborted) {
          if (revealed.status !== "accepted")
            setNotice("This file is unavailable in the review diff.");
          setSourceBusy(false);
        }
        return;
      }
      const file =
        source ??
        (pathSide === "right" && typeof props.readRevisionFile === "function"
          ? await props.readRevisionFile(target.path)
          : { status: "unavailable" as const });
      if (controller.signal.aborted) return;
      if (
        file.status === "ok" &&
        file.revision !== null &&
        (props.commitOid ?? props.headOid)?.toLowerCase() !== file.revision.toLowerCase()
      ) {
        setSource({ status: "inactive" });
        setNotice("The review revision changed before this source could be read.");
        setSourceBusy(false);
        return;
      }
      setSource(file);
      const position =
        result && target.node ? await codeSourcePosition(result, target.node, file) : undefined;
      if (controller.signal.aborted) return;
      setVerified(position !== undefined);
      if (openDiff && typeof props.revealLocation === "function") {
        let revealed = await props.revealLocation(target.path, position, { pathSide });
        if (position && revealed.status === "invalid-line" && !controller.signal.aborted) {
          revealed = await props.revealLocation(target.path, undefined, { pathSide });
        }
        if (controller.signal.aborted) return;
        if (revealed.status === "accepted") {
          setNotice(
            target.node && !position
              ? "Opened the file. Its indexed lines could not be verified against this review."
              : "Opened in the review diff.",
          );
        } else {
          setNotice(
            revealed.status === "stale"
              ? "The review changed before this location could open."
              : "This location is unavailable in the loaded review diff.",
          );
        }
      }
    } catch {
      if (!controller.signal.aborted) setNotice("The review source could not be read.");
    }
    if (!controller.signal.aborted) setSourceBusy(false);
  }

  const incoming =
    result && target?.node ? result.edges.filter((edge) => edge.target === target.node?.id) : [];
  const outgoing =
    result && target?.node ? result.edges.filter((edge) => edge.source === target.node?.id) : [];
  const related = (ids: readonly string[]) =>
    result?.nodes.filter((node) => ids.includes(node.id)) ?? [];
  const unresolved =
    result?.unresolvedReferences.filter((reference) =>
      target?.node ? reference.from === target.node.id : reference.filePath === target?.path,
    ) ?? [];
  const lines = source?.status === "ok" ? source.text.split(/\r\n|\r|\n/) : [];
  const start = verified && target?.node ? Math.max(0, target.node.startLine - 6) : 0;
  const end = Math.min(
    lines.length,
    verified && target?.node ? target.node.endLine + 5 : 160,
    start + 200,
  );
  const previewLines = lines
    .slice(start, end)
    .map((text, offset) => ({ text, number: start + offset + 1 }));

  return (
    <aside className={styles.inspector} aria-label="Source inspector">
      {target ? (
        <>
          <span className={styles.eyebrow}>
            {target.node?.kind ??
              (props.files.some((file) => file.path === target.path)
                ? "Changed file"
                : "Indexed file")}
          </span>
          <h3>{target.node?.name ?? fileName(target.path)}</h3>
          <div className={styles.path}>
            {target.path}
            {target.node && `:${target.node.startLine}–${target.node.endLine} (index)`}
          </div>
          {target.node?.signature && <pre className={styles.code}>{target.node.signature}</pre>}
          <div className={styles.actions}>
            <button
              className={styles.button}
              type="button"
              disabled={sourceBusy || typeof props.revealLocation !== "function"}
              onClick={() => void loadSource(true)}
            >
              Open diff
            </button>
            {target.node && (
              <button
                className={styles.button}
                type="button"
                onClick={() => props.select({ path: target.path })}
              >
                File overview
              </button>
            )}
          </div>
          <div className={styles.tabs} role="tablist" aria-label="Inspector content">
            <button
              type="button"
              role="tab"
              aria-selected={tab === "details"}
              onClick={() => setTab("details")}
            >
              Details
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "source"}
              onClick={() => {
                setTab("source");
                void loadSource();
              }}
            >
              Source
            </button>
          </div>
          {tab === "source" ? (
            <>
              {sourceBusy && (
                <p className={styles.note} role="status">
                  Reading review source…
                </p>
              )}
              {source?.status === "ok" ? (
                <>
                  <p className={styles.note}>
                    {verified
                      ? "Indexed source matches this review. Highlighted lines can be opened precisely."
                      : "Source from the forge. Indexed line positions are unverified."}
                  </p>
                  <pre className={styles.code} aria-label="Review source preview">
                    {previewLines.map((line) => (
                      <span
                        key={line.number}
                        data-selected={
                          verified &&
                          target.node &&
                          line.number >= target.node.startLine &&
                          line.number <= target.node.endLine
                            ? "true"
                            : undefined
                        }
                      >
                        {String(line.number).padStart(4)} {line.text}
                      </span>
                    ))}
                  </pre>
                  {(start > 0 || end < lines.length) && (
                    <p className={styles.note}>
                      Showing lines {start + 1}–{end} of {lines.length}. Open the diff for review
                      context.
                    </p>
                  )}
                </>
              ) : (
                source && (
                  <p className={styles.note}>
                    Source is{" "}
                    {source.status === "too-large"
                      ? "too large for an inline preview"
                      : source.status === "inactive"
                        ? "from an inactive review"
                        : "unavailable at this review revision"}
                    . The indexed file may be unchanged or outside the diff.
                  </p>
                )
              )}
            </>
          ) : (
            <>
              {target.node && (
                <div className={styles.actions}>
                  <button
                    className={styles.button}
                    type="button"
                    onClick={() => props.onRelation("impact")}
                  >
                    Explore impact
                  </button>
                  <button
                    className={styles.button}
                    type="button"
                    onClick={() => props.onRelation("tests")}
                  >
                    Find candidate tests
                  </button>
                </div>
              )}
              {result?.operation === "tests" && (
                <p className={styles.note}>
                  Candidate tests come from static relationships. This view does not indicate that
                  tests ran or passed.
                </p>
              )}
              {result?.operation === "impact" && (
                <p className={styles.note}>
                  Potential impact follows indexed relationships. It is not a prediction that these
                  callers will break.
                </p>
              )}
              {target.node && result && (
                <>
                  <section className={styles.section}>
                    <div className={styles.sectionHeading}>
                      <h3>Incoming in result</h3>
                      <span>{incoming.length}</span>
                    </div>
                    <NodeList
                      nodes={related(incoming.map((edge) => edge.source))}
                      select={props.select}
                    />
                    {incoming.length === 0 && (
                      <p className={styles.note}>
                        No incoming relationship in this partial result.
                      </p>
                    )}
                  </section>
                  <section className={styles.section}>
                    <div className={styles.sectionHeading}>
                      <h3>Outgoing in result</h3>
                      <span>{outgoing.length}</span>
                    </div>
                    <NodeList
                      nodes={related(outgoing.map((edge) => edge.target))}
                      select={props.select}
                    />
                    {outgoing.length === 0 && (
                      <p className={styles.note}>
                        No outgoing relationship in this partial result.
                      </p>
                    )}
                  </section>
                </>
              )}
              {unresolved.length > 0 && (
                <section className={styles.section}>
                  <div className={styles.sectionHeading}>
                    <h3>Unresolved references</h3>
                    <span>{unresolved.length}</span>
                  </div>
                  <ul className={styles.list}>
                    {unresolved.slice(0, 20).map((reference) => (
                      <li
                        className={styles.note}
                        key={JSON.stringify([
                          reference.from,
                          reference.line,
                          reference.column,
                          reference.name,
                          reference.kind,
                        ])}
                      >
                        {reference.name} · line {reference.line}
                        {reference.candidates.length > 0
                          ? ` · ${reference.candidates.length} possible targets`
                          : ""}
                      </li>
                    ))}
                  </ul>
                </section>
              )}
              {result && (
                <section className={styles.section}>
                  <div className={styles.sectionHeading}>
                    <h3>Analysis coverage</h3>
                  </div>
                  <p className={styles.note}>
                    Generation {result.index.generation} · {result.coverage.filesIndexed} /{" "}
                    {result.coverage.filesListed} files indexed. Empty results are not proof of
                    unused code.
                  </p>
                  {result.coverage.limitations.map((limitation) => (
                    <p className={styles.note} key={limitation}>
                      {limitation}
                    </p>
                  ))}
                </section>
              )}
            </>
          )}
          {notice && (
            <p className={styles.note} role="status">
              {notice}
            </p>
          )}
        </>
      ) : (
        <p className={styles.note}>
          Select a file or symbol to inspect its source and relationships.
        </p>
      )}
    </aside>
  );
}
