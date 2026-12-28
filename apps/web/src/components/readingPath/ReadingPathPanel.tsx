import { getFiletypeFromFileName } from "@pierre/diffs";
import { AuthFilesystemReadScope, AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OutsideReason,
  ReadingPathSnapshot,
  ReadingRow,
  ReadingTarget,
  ReadingVersion,
  ReadMap,
  TreeSpec,
} from "@t3tools/contracts/pipelineReadingPath";
import {
  createPipelineReadingPathClient,
  parseReadingPullRequest,
} from "@t3tools/client-runtime/state/pipelineReadingPath";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  fileProgress,
  relations,
  statusOf,
  unreadFileQueue,
} from "@t3tools/shared/pipelineReadingPath";
import { formatReferenceToken, formatReferenceUri } from "@t3tools/shared/pipelineReferences";
import { ArrowDownRight, ArrowLeft, AtSign, Check, ChevronRight, Quote } from "lucide-react";
import { msg, T, useGT, useMessages } from "gt-react";
import { Suspense, useEffect, useId, useRef, useState } from "react";

import { connectionAtomRuntime } from "~/connection/runtime";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { useLiveRefresh } from "~/hooks/useLiveRefresh";
import { useRenderedAppearance } from "~/hooks/useTheme";
import { isElementOfAnyWindow } from "~/lib/ownerWindow";
import { cn } from "~/lib/utils";
import { useEnvironmentQuery } from "~/state/query";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { HighlightedTokens } from "../chat/HighlightedTokens";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { RenderErrorBoundary } from "../RenderErrorBoundary";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";

const client = createPipelineReadingPathClient(connectionAtomRuntime);

const statusLabels = {
  context: msg("Unchanged context"),
  unread: msg("Unread"),
  read: msg("Read"),
  updated: msg("Updated, read again"),
};
const relationLabels = {
  calls: msg("Calls"),
  "called-before": msg("Called before"),
  "same-symbol": msg("Same symbol"),
  "tested-by": msg("Tested by"),
};
const outsideLabels: Record<OutsideReason, string> = {
  standalone: msg("Standalone change"),
  "no-symbol": msg("Outside a callable symbol"),
  metadata: msg("File metadata changed"),
  binary: msg("Binary change"),
  large: msg("Change too large for a text preview"),
  restricted: msg("Restricted file"),
};

interface PanelProps {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly threadId: ThreadId | null;
  readonly initialTarget?: ReadingTarget | undefined;
  readonly workspaceRevision?: string | null | undefined;
  readonly visible: boolean;
  readonly onInsert?: ((text: string) => boolean) | undefined;
  readonly onBack?: () => void;
}

function targetKey(target: ReadingTarget) {
  return JSON.stringify(
    target.kind === "local"
      ? [target.kind, target.projectId, target.repoPath, target.baseRef, target.headRef]
      : [target.kind, target.repoSlug, target.pullNumber],
  );
}

function targetLabel(target: ReadingTarget) {
  if (target.kind === "pr") return target.repoSlug + "#" + target.pullNumber;
  return target.repoPath;
}

export function ReadingPathPanel(props: PanelProps) {
  const gt = useGT();
  const canRead = useEnvironmentScope(props.environmentId, AuthFilesystemReadScope);
  const canWrite = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const [picked, setPicked] = useState<ReadingTarget>();
  const [pull, setPull] = useState("");
  const [invalidPull, setInvalidPull] = useState(false);
  const targets = useEnvironmentQuery(
    canRead && props.projectId
      ? client.targets({
          environmentId: props.environmentId,
          input: {
            projectId: props.projectId,
            ...(props.threadId ? { threadId: props.threadId } : {}),
          },
        })
      : null,
  );
  const options = [...(targets.data ?? [])];
  const target = picked ?? props.initialTarget ?? options[0]?.target;
  const selectedKey = target ? targetKey(target) : null;
  if (target && !options.some((item) => targetKey(item.target) === selectedKey)) {
    options.unshift({ target, title: targetLabel(target) });
  }
  const titles = new Map(
    options.map((item) => [
      targetKey(item.target),
      [item.title, item.branch].filter(Boolean).join(" · "),
    ]),
  );
  const inputId = useId();

  return (
    <section
      aria-label={gt`Reading Path`}
      className="@container/reading flex h-full min-h-0 min-w-0 flex-col bg-background"
    >
      {props.onBack ? (
        <div className="border-b border-border px-2 py-1">
          <Button variant="ghost" size="sm" onClick={props.onBack}>
            <ArrowLeft aria-hidden />
            <T>Back to pull request</T>
          </Button>
        </div>
      ) : null}
      {canRead ? (
        <>
          <div className="space-y-2 border-b border-border p-3">
            <div className="grid min-w-0 gap-2 @xl/reading:grid-cols-2">
              <div className="min-w-0">
                <Select
                  value={selectedKey}
                  onValueChange={(value) => {
                    const match = options.find((item) => targetKey(item.target) === value);
                    if (match) {
                      setPicked(match.target);
                      setInvalidPull(false);
                    }
                  }}
                >
                  <SelectTrigger
                    aria-label={gt`Reading target`}
                    size="sm"
                    disabled={!options.length}
                    dir="ltr"
                  >
                    <SelectValue placeholder={gt`Select a repository or worktree`}>
                      {selectedKey ? titles.get(selectedKey) : undefined}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {options.map((item) => {
                      const key = targetKey(item.target);
                      return (
                        <SelectItem key={key} value={key}>
                          {titles.get(key)}
                        </SelectItem>
                      );
                    })}
                  </SelectPopup>
                </Select>
              </div>
              <form
                className="flex min-w-0 gap-1.5"
                onSubmit={(event) => {
                  event.preventDefault();
                  const reference = parseReadingPullRequest(pull);
                  setInvalidPull(reference === null);
                  if (reference)
                    setPicked({
                      kind: "pr",
                      ...reference,
                      ...(props.projectId ? { projectId: props.projectId } : {}),
                    });
                }}
              >
                <label htmlFor={inputId} className="sr-only">
                  <T>GitHub pull request</T>
                </label>
                <div className="min-w-0 flex-1">
                  <Input
                    id={inputId}
                    size="sm"
                    dir="ltr"
                    placeholder={gt`owner/repo#123`}
                    value={pull}
                    aria-invalid={invalidPull || undefined}
                    onChange={(event) => {
                      setPull(event.target.value);
                      setInvalidPull(false);
                    }}
                  />
                </div>
                <Button size="sm" variant="outline" type="submit" disabled={!pull.trim()}>
                  <PullRequestGlyph.pullRequest aria-hidden />
                  <T>Open PR</T>
                </Button>
              </form>
            </div>
            {invalidPull ? (
              <p role="alert" className="text-destructive-foreground text-xs">
                <T>Enter a pull request as owner/repo#123.</T>
              </p>
            ) : null}
            {targets.error ? (
              <div
                className="flex items-center gap-2 text-xs text-destructive-foreground"
                role="alert"
              >
                <T>Could not list project repositories.</T>
                <Button size="xs" variant="ghost" onClick={targets.refresh}>
                  <T>Retry</T>
                </Button>
              </div>
            ) : null}
          </div>
          {target ? (
            <ReadingReview key={targetKey(target)} {...props} target={target} canWrite={canWrite} />
          ) : (
            <p role="status" className="p-4 text-sm text-secondary-label">
              {targets.isPending ? (
                <T>Finding review targets…</T>
              ) : (
                <T>Select a Git repository or enter a GitHub pull request.</T>
              )}
            </p>
          )}
        </>
      ) : (
        <p className="p-4 text-sm text-secondary-label">
          <T>Reading Path requires filesystem read access.</T>
        </p>
      )}
    </section>
  );
}

function initialNodeId(snapshot: ReadingPathSnapshot | null, firstUnreadFileNode?: string) {
  if (!snapshot) return null;
  const { version, read } = snapshot;

  function visit(nodes: readonly TreeSpec[]): string | undefined {
    for (const { n, c } of nodes) {
      if (statusOf(version, read, n) !== "read") return n;
      const child = visit(c);
      if (child !== undefined) return child;
    }
  }

  for (const slice of version.slices) {
    const id = visit(slice.roots);
    if (id !== undefined) return id;
  }
  return (
    firstUnreadFileNode ?? version.slices[0]?.roots[0]?.n ?? version.files[0]?.nodeIds[0] ?? null
  );
}

function ReadingReview(
  props: PanelProps & { readonly target: ReadingTarget; readonly canWrite: boolean },
) {
  const { environmentId, target, visible, workspaceRevision, canWrite } = props;
  const gt = useGT();
  const m = useMessages();
  const [selected, setSelected] = useState<string | null>(null);
  const [full, setFull] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [override, setOverride] = useState<{
    previous: ReadingPathSnapshot;
    next: ReadingPathSnapshot;
  }>();
  const load = useEnvironmentQuery(client.load({ environmentId, input: target }));
  const refresh = useAtomCommand(client.refresh);
  const mark = useAtomCommand(client.markRead);
  const snapshot = override && load.data === override.previous ? override.next : load.data;
  const version = snapshot?.version;
  const read = snapshot?.read;
  const queue = version && read ? unreadFileQueue(version, read) : [];
  const nodeId =
    selected && version?.nodes[selected] ? selected : initialNodeId(snapshot, queue[0]?.nodeId);
  const node = nodeId ? version?.nodes[nodeId] : undefined;
  const file = node ? version?.files.find(({ path }) => path === node.path) : undefined;
  const progress = version && read ? fileProgress(version, read) : null;
  const canExpand = Boolean(
    (file && file.nodeIds.some((id) => version?.nodes[id]?.rows.length)) ||
    (file && version?.outside.some((item) => item.path === file.path && item.why === "metadata")),
  );
  const fullFile = useEnvironmentQuery(
    full && canExpand && snapshot && file
      ? client.file({
          environmentId,
          input: { targetKey: snapshot.targetKey, sha: snapshot.version.sha, path: file.path },
        })
      : null,
  );
  const revision = useRef(workspaceRevision);
  const refreshLoad = load.refresh;

  useLiveRefresh(
    () => {
      if (busy || load.isPending) return false;
      load.refresh();
    },
    {
      enabled: visible,
      key: "reading-path:" + environmentId + ":" + targetKey(target),
      intervalMs: 60_000,
    },
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- recheck a visible local snapshot when the workspace sync reports a Git change
  useEffect(() => {
    if (revision.current === workspaceRevision || target.kind !== "local" || !visible || busy)
      return;
    revision.current = workspaceRevision;
    refreshLoad();
  }, [workspaceRevision, target.kind, visible, busy, refreshLoad]);

  function selectNode(id: string) {
    setSelected(id);
    setFull(false);
  }
  function nextUnread() {
    if (!queue.length) return;
    const index = queue.findIndex((item) => item.path === node?.path);
    const next = queue[(index + 1) % queue.length];
    if (next) selectNode(next.nodeId);
  }

  async function mutate(input: { nodeIds: readonly string[]; read: boolean } | null) {
    if (!snapshot || busy || !canWrite) return;
    setBusy(true);
    setFailure(null);
    try {
      if (input) {
        const result = await mark({
          environmentId,
          input: { targetKey: snapshot.targetKey, sha: snapshot.version.sha, ...input },
        }).finally(() => setBusy(false));
        if (result._tag === "Success" && load.data) {
          setOverride({ previous: load.data, next: { ...snapshot, read: result.value } });
          load.refresh();
          return;
        }
        if (isAtomCommandInterrupted(result)) return;
        const error = result._tag === "Failure" ? squashAtomCommandFailure(result) : null;
        if (
          typeof error === "object" &&
          error !== null &&
          "_tag" in error &&
          error._tag === "ReadingPathConflict"
        ) {
          setFailure(gt`The snapshot changed. Try again after it reloads.`);
          load.refresh();
          return;
        }
        setFailure(gt`Could not update read status.`);
      } else {
        const result = await refresh({ environmentId, input: target }).finally(() =>
          setBusy(false),
        );
        if (result._tag === "Success" && load.data) {
          setOverride({ previous: load.data, next: result.value });
          setFull(false);
          load.refresh();
        } else if (!isAtomCommandInterrupted(result)) {
          setFailure(gt`Could not refresh the reading path.`);
          load.refresh();
        }
      }
    } catch {
      setFailure(
        input ? gt`Could not update read status.` : gt`Could not refresh the reading path.`,
      );
    }
  }

  async function reference(quote: boolean) {
    if (!snapshot) return;
    const uri = formatReferenceUri("review", snapshot.targetKey);
    const token = formatReferenceToken(snapshot.title, uri);
    if (quote && node) {
      const path = node.side === "base" ? (file?.oldPath ?? node.path) : node.path;
      const location = path + ":" + node.line + (node.line === node.end ? "" : "-" + node.end);
      const repo = snapshot.title.split(" · ")[0];
      if (props.onInsert?.(formatReferenceToken(`${repo} · ${location}`, uri))) return;
      toastManager.add({
        type: "warning",
        title: gt`Open an editable composer to insert a reference.`,
      });
      return;
    }
    if (props.onInsert?.(token)) return;
    try {
      await writeTextToClipboard(token);
      toastManager.add({ type: "success", title: gt`Review reference copied` });
    } catch {
      toastManager.add({ type: "error", title: gt`Could not copy the review reference.` });
    }
  }

  if (!snapshot || !version || !read || !progress)
    return (
      <div
        className="flex flex-wrap items-center gap-2 p-4 text-sm text-secondary-label"
        role={load.error ? "alert" : "status"}
      >
        {load.error ? (
          <>
            <T>Could not open this review. Check the Git reference or GitHub access.</T>
            <Button size="xs" variant="outline" onClick={load.refresh}>
              <T>Retry</T>
            </Button>
          </>
        ) : (
          <T>Building reading path…</T>
        )}
      </div>
    );

  const status = nodeId ? statusOf(version, read, nodeId) : "context";
  const fileRead = file?.nodeIds.every((id) => statusOf(version, read, id) === "read") ?? false;
  const reason = nodeId ? version.outside.find(({ id }) => id === nodeId)?.why : undefined;
  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      onKeyDown={(event) => {
        const element = isElementOfAnyWindow(event.target) ? event.target : null;
        if (
          event.key.toLowerCase() !== "r" ||
          event.repeat ||
          event.altKey ||
          event.ctrlKey ||
          event.metaKey ||
          event.defaultPrevented ||
          element?.closest("input,textarea,[contenteditable=true],[role=combobox]") ||
          !nodeId ||
          status === "context" ||
          busy ||
          !canWrite
        )
          return;
        event.preventDefault();
        void mutate({ nodeIds: [nodeId], read: status !== "read" });
      }}
    >
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2">
        <div className="mr-auto min-w-0">
          <p className="truncate text-sm font-medium" dir="auto">
            {snapshot.title}
          </p>
          <p className="text-xs leading-5 text-secondary-label tabular-nums" role="status">
            {gt`Read ${{ done: progress.done }} / ${{ total: progress.total }} files`}
          </p>
        </div>
        <Button size="xs" variant="outline" onClick={nextUnread} disabled={!queue.length}>
          <ArrowDownRight aria-hidden />
          <T>Next unread</T>
        </Button>
        <Button
          size="xs"
          variant="ghost"
          onClick={() => void reference(false)}
          aria-label={gt`Reference review`}
        >
          <AtSign aria-hidden />
          <T>Reference</T>
        </Button>
        {snapshot.diffBehind ? (
          <Button
            size="xs"
            variant="outline"
            disabled={busy || !canWrite}
            onClick={() => void mutate(null)}
          >
            {snapshot.headSha !== snapshot.observedSha ? (
              <T>New commits · Refresh reading path</T>
            ) : (
              <T>Changes detected · Refresh reading path</T>
            )}
          </Button>
        ) : (
          <Button
            size="xs"
            variant="ghost"
            disabled={load.isPending || busy}
            onClick={load.refresh}
          >
            <T>Check for changes</T>
          </Button>
        )}
      </div>
      {failure || load.error ? (
        <p
          role="alert"
          className="border-b border-border px-3 py-2 text-xs text-destructive-foreground"
        >
          {failure ?? gt`Could not check for new commits.`}
        </p>
      ) : null}
      {version.files.length ? (
        <div className="grid min-h-0 flex-1 grid-rows-[minmax(0,0.85fr)_minmax(0,1fr)] @xl/reading:grid-cols-[minmax(11rem,0.8fr)_minmax(0,1.55fr)] @xl/reading:grid-rows-1">
          <ReadingNavigation
            version={version}
            read={read}
            selected={nodeId}
            onSelect={selectNode}
          />
          {node && nodeId ? (
            <div className="flex min-h-0 min-w-0 flex-col">
              <header className="shrink-0 space-y-2 border-b border-border p-3">
                <div className="font-mono text-xs break-all" dir="ltr">
                  {node.path}:{node.line}
                  {node.line !== node.end ? "-" + node.end : ""}
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {canWrite && status !== "context" ? (
                    <Button
                      size="xs"
                      variant="outline"
                      aria-pressed={status === "read"}
                      aria-keyshortcuts="R"
                      disabled={busy}
                      onClick={() => void mutate({ nodeIds: [nodeId], read: status !== "read" })}
                    >
                      <Check aria-hidden />
                      {status === "read" ? <T>Hunk read</T> : <T>Mark hunk read</T>}
                    </Button>
                  ) : null}
                  {canWrite && file ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      aria-pressed={fileRead}
                      disabled={busy}
                      onClick={() => void mutate({ nodeIds: file.nodeIds, read: !fileRead })}
                    >
                      {fileRead ? <T>File read</T> : <T>Mark file read</T>}
                    </Button>
                  ) : null}
                  {canExpand ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      aria-pressed={full}
                      onClick={() => setFull(!full)}
                    >
                      {full ? <T>Focused hunk</T> : <T>Full file</T>}
                    </Button>
                  ) : null}
                  {props.onInsert ? (
                    <Button size="xs" variant="ghost" onClick={() => void reference(true)}>
                      <Quote aria-hidden />
                      <T>Quote to composer</T>
                    </Button>
                  ) : null}
                </div>
              </header>
              {full && fullFile.error ? (
                <p role="alert" className="p-3 text-xs text-destructive-foreground">
                  <T>Could not load the full file.</T>
                </p>
              ) : full && fullFile.isPending ? (
                <p role="status" className="p-3 text-xs text-secondary-label">
                  <T>Loading full file…</T>
                </p>
              ) : (full ? (fullFile.data ?? []) : node.rows).length > 0 ? (
                <DiffLines
                  key={nodeId + ":" + full}
                  rows={full ? (fullFile.data ?? []) : node.rows}
                  syntaxPath={full ? undefined : node.path}
                  highlight={full ? { line: node.line, side: node.side } : undefined}
                />
              ) : (
                <p className="p-3 text-sm text-secondary-label">
                  {reason ? m(outsideLabels[reason]) : <T>No text changes.</T>}
                </p>
              )}
            </div>
          ) : null}
        </div>
      ) : (
        <p className="p-4 text-sm text-secondary-label">
          <T>No changes between these revisions.</T>
        </p>
      )}
    </div>
  );
}

function ReadingNavigation(props: {
  readonly version: ReadingVersion;
  readonly read: ReadMap;
  readonly selected: string | null;
  readonly onSelect: (id: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const nav = useRef<HTMLElement>(null);
  const { version, read, selected, onSelect } = props;
  const membership = relations(version).slicesOf;
  const files = new Map(version.files.map((file) => [file.path, file.nodeIds]));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- jump to the selected navigation row even inside a collapsed slice
  useEffect(() => {
    if (selected === null) return;
    const container = nav.current;
    if (!container) return;
    const button = container.querySelector("[data-reading-selected]");
    if (!button) return;
    for (
      let parent = button.closest("details");
      parent;
      parent = parent.parentElement?.closest("details") ?? null
    )
      parent.open = true;
    const bounds = container.getBoundingClientRect();
    const buttonBounds = button.getBoundingClientRect();
    if (buttonBounds.top < bounds.top || buttonBounds.bottom > bounds.bottom) {
      button.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, [selected]);

  function row(id: string, relation?: TreeSpec["relation"], reason?: OutsideReason) {
    const node = version.nodes[id];
    if (!node) return null;
    const status = statusOf(version, read, id);
    return (
      <button
        type="button"
        className={cn(
          "flex w-full min-w-0 items-start gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-accent focus-visible:outline-ring",
          id === selected && "bg-accent",
        )}
        aria-current={id === selected ? "true" : undefined}
        data-reading-selected={id === selected ? "" : undefined}
        onClick={() => onSelect(id)}
      >
        <span
          className={cn(
            "mt-1 size-2 shrink-0 rounded-full border",
            status === "read" && "border-transparent bg-success",
            status === "updated" && "border-transparent bg-warning",
            status === "unread" && "border-foreground/45",
            status === "context" && "border-transparent bg-muted-foreground/35",
          )}
          aria-hidden
        />
        <span className="min-w-0">
          <span className="block break-all font-medium" dir="ltr">
            {node.label}
          </span>
          {relation || reason ? (
            <span className="block text-2xs text-secondary-label">
              {relation ? m(relationLabels[relation]) : reason ? m(outsideLabels[reason]) : null}
            </span>
          ) : null}
        </span>
        <span className="sr-only">{m(statusLabels[status])}</span>
      </button>
    );
  }

  function tree(spec: TreeSpec) {
    return (
      <li key={spec.n + ":" + spec.relation}>
        {row(spec.n, spec.relation)}
        {spec.c.length ? (
          <ul className="ms-3 border-s border-border ps-1">{spec.c.map(tree)}</ul>
        ) : null}
      </li>
    );
  }

  return (
    <nav
      ref={nav}
      aria-label={gt`Reading slices and outside changes`}
      className="min-h-0 min-w-0 overflow-auto overscroll-contain border-b border-border bg-muted/20 p-2 @xl/reading:border-e @xl/reading:border-b-0"
    >
      {version.slices.length ? (
        <section className="mb-3">
          <h2 className="px-2 py-1 text-xs font-semibold text-secondary-label">
            <T>Reading slices</T>
          </h2>
          {version.slices.map((slice) => (
            <details
              key={slice.id}
              open
              className="group/slice border-b border-border/70 last:border-none"
            >
              <summary
                className={cn(
                  "flex cursor-pointer list-none items-center gap-1.5 rounded-md px-2 py-2 text-xs font-semibold hover:bg-accent [&::-webkit-details-marker]:hidden",
                  selected && membership.get(selected)?.has(slice.id) && "text-primary",
                )}
              >
                <ChevronRight aria-hidden className="size-3 shrink-0 group-open/slice:rotate-90" />
                <span className="min-w-0 break-all" dir="ltr">
                  {slice.name}
                </span>
              </summary>
              <ul className="pb-1">{slice.roots.map(tree)}</ul>
              {slice.tests.length ? (
                <div className="space-y-0.5 px-2 pb-2 text-2xs text-secondary-label">
                  <p className="font-semibold">
                    <T>Linked tests</T>
                  </p>
                  {slice.tests.map((path) => {
                    const id = files.get(path)?.[0];
                    return id ? (
                      <button
                        key={path}
                        type="button"
                        dir="ltr"
                        className="block break-all text-start underline underline-offset-2"
                        onClick={() => onSelect(id)}
                      >
                        {path}
                      </button>
                    ) : (
                      <p key={path} dir="ltr" className="break-all">
                        {path}
                      </p>
                    );
                  })}
                </div>
              ) : null}
            </details>
          ))}
        </section>
      ) : null}
      {version.outside.length ? (
        <section>
          <h2 className="px-2 py-1 text-xs font-semibold text-secondary-label">
            <T>Outside changes</T>
          </h2>
          <ul>
            {version.outside.map(({ id, why }) => (
              <li key={id}>{row(id, undefined, why)}</li>
            ))}
          </ul>
        </section>
      ) : null}
    </nav>
  );
}

function DiffLines({
  rows,
  syntaxPath,
  highlight,
}: {
  readonly rows: readonly ReadingRow[];
  readonly syntaxPath?: string | undefined;
  readonly highlight?: { readonly line: number; readonly side: "base" | "head" } | undefined;
}) {
  const gt = useGT();
  const theme = useRenderedAppearance();
  const viewer = useRef<HTMLDivElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reveal the chosen hunk in the full-file scroller after its rows mount
  useEffect(() => {
    if (!rows.length || !highlight) return;
    viewer.current
      ?.querySelector("[data-focused-line]")
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [rows, highlight]);
  const blockSize = 128;
  const language =
    syntaxPath && rows.length <= blockSize ? getFiletypeFromFileName(syntaxPath) : "text";
  return (
    <div
      ref={viewer}
      role="region"
      aria-label={gt`Unified diff`}
      className="min-h-0 flex-1 overflow-auto overscroll-contain font-mono text-xs leading-5"
      dir="ltr"
    >
      <div className="min-w-max">
        {Array.from({ length: Math.ceil(rows.length / blockSize) }, (_, block) => (
          <div
            key={block}
            className="[content-visibility:auto]"
            style={{
              containIntrinsicBlockSize:
                Math.min(blockSize, rows.length - block * blockSize) * 20 + "px",
            }}
          >
            {rows.slice(block * blockSize, (block + 1) * blockSize).map((row) => (
              <div
                key={row.t + ":" + row.n + ":" + row.old}
                data-focused-line={
                  highlight && (highlight.side === "head" ? row.n : row.old) === highlight.line
                    ? ""
                    : undefined
                }
                className={cn(
                  "grid grid-cols-[3rem_3rem_1.25rem_minmax(0,1fr)] whitespace-pre data-[focused-line]:outline data-[focused-line]:-outline-offset-1 data-[focused-line]:outline-primary/50",
                  row.t === "add" && "bg-diff-addition/15",
                  row.t === "del" && "bg-diff-deletion/15",
                )}
              >
                <span className="select-none px-1.5 text-end text-secondary-label">{row.old}</span>
                <span className="select-none px-1.5 text-end text-secondary-label">{row.n}</span>
                <span
                  className={cn(
                    "select-none text-center",
                    row.t === "add"
                      ? "text-diff-addition-foreground"
                      : "text-diff-deletion-foreground",
                  )}
                  aria-hidden
                >
                  {row.t === "add" ? "+" : row.t === "del" ? "-" : ""}
                </span>
                <code className="pe-4">
                  {language !== "text" && row.code.length > 0 && row.code.length <= 1000 ? (
                    <RenderErrorBoundary fallback={row.code}>
                      <Suspense fallback={row.code}>
                        <HighlightedTokens code={row.code} language={language} theme={theme} />
                      </Suspense>
                    </RenderErrorBoundary>
                  ) : (
                    row.code || " "
                  )}
                </code>
              </div>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}
