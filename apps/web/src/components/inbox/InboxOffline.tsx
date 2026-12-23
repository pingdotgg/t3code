import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { EnvironmentSupervisor } from "@t3tools/client-runtime/connection";
import {
  PullRequestDiffLoader,
  PullRequestDiffCredentialRejectedError,
} from "@t3tools/client-runtime/state/pull-requests";
import {
  createEnvironmentQueryAtomFamily,
  createEnvironmentRpcQueryAtomFamily,
  executeAtomQuery,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { EnvironmentScopeRequiredError } from "@t3tools/contracts/environmentConnectHttp";
import {
  EnvironmentAuthInvalidError,
  EnvironmentOperationForbiddenError,
} from "@t3tools/contracts/environmentHttp";
import { InboxError } from "@t3tools/contracts/inbox";
import {
  IssueOperationError,
  IssueUnavailableError,
  IssueTrackerKind,
} from "@t3tools/contracts/issue";
import {
  PullRequestOperationError,
  PullRequestUnavailableError,
  pullRequestConversationThreads,
  type PullRequestDiffInput,
  type PullRequestThreadComment,
} from "@t3tools/contracts/pullRequest";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { T, useMessages } from "gt-react";
import { useContext, useEffect, useEffectEvent, useRef } from "react";

import { connectionAtomRuntime } from "~/connection/runtime";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { PREVIEW_BYTES, type Preview } from "./inboxPreviewStorage";
import type { InboxItem } from "./inbox";
import {
  previewKeyOf,
  pages,
  previewVersion,
  savedPreview,
  savePreview,
  snapshots,
} from "./inboxCache";
export { useSavedInboxPages } from "./inboxCache";

// The normal PR queries persist to disk. Release full answers as soon as we take an excerpt.
const issue = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:inbox:issue",
  tag: WS_METHODS.issuesDetail,
  idleTtlMs: 0,
});
const activity = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:inbox:activity",
  tag: WS_METHODS.pullRequestsActivity,
  idleTtlMs: 0,
});
const inboxDiff = createEnvironmentQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:inbox:diff",
  idleTtlMs: 0,
  execute: Effect.fnUntraced(function* (input: PullRequestDiffInput) {
    const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
    const prepared = yield* SubscriptionRef.get(supervisor.prepared);
    if (Option.isNone(prepared)) return null;
    const loader = yield* PullRequestDiffLoader.PullRequestDiffLoader;
    return yield* loader.load(prepared.value, input);
  }),
});

// One preview RPC can fan out to several GitHub reads.
const PREVIEW_INTERVAL_MS = 20_000;
const MAX_ATTEMPTS = 3;
const MAX_COMMENTS = 10;
const MAX_PATCH = 32_768;
const MAX_LINES = 400;

function pauseKeyOf(item: InboxItem) {
  return JSON.stringify([item.environmentId, item.host, item.accountId]);
}

function keyOf(item: InboxItem) {
  return JSON.stringify([
    item.environmentId,
    item.projectId,
    item.host,
    item.accountId,
    item.viewer,
    item.type,
    item.id,
    item.updatedAt,
    item.lastCommentAt,
    item.lastCommitAt,
    item.baseOid,
    item.headOid,
  ]);
}

// A sliced string can retain the entire source patch in memory.
function excerpt(text: string, limit: number) {
  return text.length <= limit
    ? text
    : new TextDecoder().decode(new TextEncoder().encode(text.slice(0, limit))) + "…";
}

type Comment = Pick<PullRequestThreadComment, "id" | "author" | "body" | "createdAt"> & {
  readonly path?: string | null;
};

function discussion(comments: readonly Comment[]) {
  return comments.slice(-MAX_COMMENTS).map(({ id, author, body, createdAt, path }) => ({
    id: excerpt(id, 128),
    author: excerpt(author?.login ?? "", 80),
    body: excerpt(body, 2048),
    createdAt,
    path: path ? excerpt(path, 256) : null,
  }));
}

const priority = Atom.make<string | undefined>(undefined).pipe(Atom.setIdleTTL(0));

export function useInboxPriority(id: string | undefined) {
  const registry = useContext(RegistryContext);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Feed visible selection to the app-wide background queue.
  useEffect(() => {
    registry.set(priority, id);
    return () => registry.set(priority, undefined);
  }, [id, registry]);
}

const permanent = Schema.is(
  Schema.Union([
    IssueUnavailableError,
    PullRequestUnavailableError,
    PullRequestDiffCredentialRejectedError,
    EnvironmentAuthInvalidError,
    EnvironmentScopeRequiredError,
    EnvironmentOperationForbiddenError,
  ]),
);

const isInboxError = Schema.is(InboxError);
const isIssueError = Schema.is(IssueOperationError);
const isPullRequestError = Schema.is(PullRequestOperationError);

function retryable(failure: Parameters<typeof squashAtomCommandFailure>[0]) {
  const error = squashAtomCommandFailure(failure);
  if (permanent(error)) return false;
  if (
    ((isInboxError(error) || isIssueError(error)) && error.reason === "rate-limited") ||
    (isPullRequestError(error) && error.retryAt !== undefined)
  ) {
    return Math.max(error.retryAt ?? 0, Date.now() + 60_000);
  }
  if (isInboxError(error)) return error.reason === "failed";
  if (isIssueError(error)) return !error.reason;
  if (isPullRequestError(error)) return !error.reason && error.operation !== "routeIdentity";
  return true;
}

async function readPreview(
  registry: AtomRegistry.AtomRegistry,
  item: InboxItem,
  signal: AbortSignal,
  protectedEntries: ReadonlySet<string>,
) {
  const { environmentId, projectId, repository, number, host } = item;
  const cached = savedPreview(registry.get(snapshots).get(environmentId), item);
  const current = cached?.version === previewVersion(item) ? cached.preview : null;
  if (!projectId || item.type === "notification") return false;
  const options = {
    refresh: true,
    reportFailure: false,
    signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
  };
  if (item.type === "issue") {
    const input = {
      projectId,
      host,
      tracker: IssueTrackerKind.make("github"),
      expectedAccountId: item.accountId,
      scope: repository,
      key: String(number),
      refresh: true,
    };
    const result = await executeAtomQuery(registry, issue({ environmentId, input }), options);
    if (result._tag === "Failure") return retryable(result);
    if (signal.aborted || result.value.viewer?.toLowerCase() !== item.viewer.toLowerCase())
      return false;
    const detail = result.value;
    if (detail.commentsUnavailable) return true;
    savePreview(
      registry,
      item,
      {
        body: excerpt(detail.body, 4096),
        comments: discussion(detail.comments),
        partial:
          detail.body.length > 4096 ||
          !!detail.commentsCursor ||
          detail.comments.length > MAX_COMMENTS,
      },
      protectedEntries,
    );
    return false;
  }

  const input = {
    projectId,
    host,
    repository,
    number,
    expectedAccountId: item.accountId,
    allowStale: false,
  };
  if (!current) {
    const result = await executeAtomQuery(
      registry,
      activity({ environmentId, input: { ...input, background: true } }),
      options,
    );
    if (result._tag === "Failure") return retryable(result);
    if (signal.aborted) return false;
    const threads = pullRequestConversationThreads(result.value);
    const byId = new Map<string, Comment>(
      result.value.comments.map((comment) => [comment.id, comment]),
    );
    for (const thread of threads) {
      for (const comment of thread.comments) {
        byId.set(comment.id, { ...comment, path: thread.path });
      }
    }
    const discussionPreview: Preview = {
      comments: discussion(
        [...byId.values()].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)),
      ),
      partial:
        byId.size > MAX_COMMENTS ||
        result.value.commentsTruncated ||
        !!result.value.reviewThreadsTruncated ||
        threads.some((thread) => !!thread.nextCommentsCursor),
    };
    savePreview(registry, item, discussionPreview, protectedEntries);
    return "patch" as const;
  }
  const { baseOid, headOid } = item;
  const changes =
    baseOid && headOid
      ? await executeAtomQuery(
          registry,
          pullRequestEnvironment.inboxPatch({
            environmentId,
            input: { expectedAccountId: item.accountId, baseOid, headOid, repository },
          }),
          options,
        )
      : await executeAtomQuery(registry, inboxDiff({ environmentId, input }), options);
  if (signal.aborted) return false;
  if (changes._tag === "Failure" || !changes.value) {
    return changes._tag === "Failure" ? retryable(changes) : true;
  }
  const { patch, truncated } = changes.value;
  const savedPatch = excerpt(patch, MAX_PATCH).split("\n", MAX_LINES).join("\n");
  savePreview(
    registry,
    item,
    {
      comments: current.comments,
      patch: savedPatch,
      partial:
        current.partial ||
        truncated ||
        ("nextCursor" in changes.value && !!changes.value.nextCursor) ||
        ("omittedFileStats" in changes.value && !!changes.value.omittedFileStats?.length) ||
        savedPatch !== patch,
    },
    protectedEntries,
  );
  return false;
}

interface PreviewBudget {
  nextReadAt: number;
  attempts: Map<string, number>;
  pausedUntil: Map<string, number>;
}

function schedule(
  registry: AtomRegistry.AtomRegistry,
  items: readonly InboxItem[],
  budget: PreviewBudget,
) {
  const { attempts, pausedUntil } = budget;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const remaining = new Map<string, number>();
  const protectedEntries = new Set<string>();
  const active = new Set(items.map(keyOf));
  for (const key of attempts.keys()) if (!active.has(key)) attempts.delete(key);
  const queue = [...items].reverse();
  const deferred: InboxItem[] = [];
  const advance = async () => {
    while (deferred.length) queue.push(deferred.pop()!);
    while (queue.length && !controller.signal.aborted) {
      const item = queue.pop()!;
      const key = keyOf(item);
      const id = item.environmentId;
      const available = remaining.get(id) ?? PREVIEW_BYTES;
      const cached = savedPreview(registry.get(snapshots).get(id), item);
      const ready =
        cached?.version === previewVersion(item) &&
        (item.type === "issue" || cached.preview.patch !== undefined);
      if (cached) protectedEntries.add(previewKeyOf(item));
      const count = attempts.get(key) ?? 0;
      if (ready || count >= MAX_ATTEMPTS || available < 128_000) {
        remaining.set(id, available - (cached?.bytes ?? 0));
        continue;
      }
      const pauseKey = pauseKeyOf(item);
      if ((pausedUntil.get(pauseKey) ?? 0) > Date.now()) {
        deferred.push(item);
        continue;
      }
      // Reserve before dispatch so selection or page changes cannot restart the clock.
      const wait = budget.nextReadAt - Date.now();
      if (wait > 0) {
        queue.push(item);
        timer = setTimeout(advance, wait);
        return;
      }
      budget.nextReadAt = Date.now() + PREVIEW_INTERVAL_MS;
      const retry = await readPreview(registry, item, controller.signal, protectedEntries);
      if (controller.signal.aborted) return;
      if (typeof retry === "number") {
        pausedUntil.set(pauseKey, retry);
        deferred.push(item);
        continue;
      }
      const entry = savedPreview(registry.get(snapshots).get(id), item);
      if (retry === "patch" && entry?.version === previewVersion(item)) {
        attempts.delete(key);
        queue.push(item);
        continue;
      }
      if (retry === true && count + 1 < MAX_ATTEMPTS) {
        attempts.set(key, count + 1);
        queue.push(item);
        continue;
      }
      remaining.set(id, available - (entry?.bytes ?? 0));
      if (entry) protectedEntries.add(previewKeyOf(item));
      if (
        entry?.version !== previewVersion(item) ||
        retry ||
        (item.type === "pullRequest" && entry.preview.patch === undefined)
      )
        attempts.set(key, MAX_ATTEMPTS);
      else attempts.delete(key);
    }
    if (deferred.length && !controller.signal.aborted) {
      let next = Infinity;
      for (const item of deferred) next = Math.min(next, pausedUntil.get(pauseKeyOf(item)) ?? 0);
      timer = setTimeout(advance, Math.max(3000, Math.min(86_400_000, next - Date.now())));
    }
  };
  timer = setTimeout(advance, 150);
  return () => {
    controller.abort();
    clearTimeout(timer);
  };
}

export function useInboxPrefetch(items: readonly InboxItem[], enabled: boolean, offline: boolean) {
  const registry = useContext(RegistryContext);
  const selected = useAtomValue(priority);
  const budget = useRef<PreviewBudget>({
    nextReadAt: 0,
    attempts: new Map(),
    pausedUntil: new Map(),
  });
  const saved = useAtomValue(pages);
  const targets =
    enabled && !offline
      ? items
          .filter((item) => {
            const snapshot = saved.get(item.environmentId);
            return (
              item.projectId &&
              item.type !== "notification" &&
              snapshot &&
              snapshot.pages[0].accountId === item.accountId &&
              snapshot.pages[0].viewer === item.viewer
            );
          })
          .sort(
            (a, b) =>
              Number(b.id === selected) - Number(a.id === selected) ||
              Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
          )
      : [];
  const windowKey = targets.length ? JSON.stringify(targets.map(keyOf)) : null;
  const currentTargets = useEffectEvent(() => targets);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Cancel outstanding reads on disconnect, account changes or opt-out.
  useEffect(() => {
    if (windowKey === null) {
      budget.current.attempts.clear();
      return;
    }
    return schedule(registry, currentTargets(), budget.current);
  }, [registry, windowKey]);
}

export function InboxPatch({ patch }: { patch: string }) {
  const highlight =
    patch.length <= MAX_PATCH + 1 && patch.split("\n", MAX_LINES + 1).length <= MAX_LINES;
  if (!highlight) {
    return (
      <pre className="overflow-auto rounded-lg border bg-card p-3 text-xs leading-5">{patch}</pre>
    );
  }
  return (
    <pre className="overflow-auto rounded-lg border bg-card py-2 text-xs leading-5">
      {Array.from(patch.matchAll(/[^\n]+(?:\n|$)|\n/g), (match) => {
        const line = match[0];
        return (
          <span
            key={match.index}
            className={
              line.startsWith("+")
                ? "block min-w-max bg-success/10 px-3 text-success-foreground"
                : line.startsWith("-")
                  ? "block min-w-max bg-destructive/10 px-3 text-destructive-foreground"
                  : "block min-w-max px-3 text-muted-foreground"
            }
          >
            {line}
          </span>
        );
      })}
    </pre>
  );
}

export function InboxOfflinePreview({ item }: { item: InboxItem }) {
  const messages = useMessages();
  const entry = savedPreview(useAtomValue(snapshots).get(item.environmentId), item);
  const preview = entry?.preview;
  const partial =
    preview?.partial ||
    entry?.version !== previewVersion(item) ||
    (item.type === "pullRequest" && preview?.patch === undefined);
  return (
    <article key={item.id} className="h-full space-y-4 overflow-y-auto p-4 text-sm wrap-anywhere">
      <header className="space-y-1">
        <p className="text-xs text-muted-foreground">
          <T>Offline preview</T>
        </p>
        <h2 className="text-base font-semibold">{item.title}</h2>
        {item.author ? <p className="text-xs text-muted-foreground">{item.author}</p> : null}
      </header>
      {item.type === "notification" ? (
        <p className="text-muted-foreground">
          {[item.repository, item.subjectType].filter(Boolean).join(" · ")}
        </p>
      ) : !preview ? (
        <p className="text-muted-foreground">
          <T>This item was not saved for offline reading.</T>
        </p>
      ) : (
        <>
          {preview.body ? <p className="whitespace-pre-wrap">{preview.body}</p> : null}
          {partial ? (
            <p className="text-xs text-muted-foreground">
              <T>Some content is unavailable offline.</T>
            </p>
          ) : null}
          {preview.comments.length > 0 || !partial ? (
            <section className="space-y-2">
              <h3 className="font-medium">
                <T>Discussion</T>
              </h3>
              {preview.comments.length === 0 ? (
                <p className="text-muted-foreground">
                  <T>No comments yet.</T>
                </p>
              ) : null}
              {preview.comments.map((comment) => (
                <div key={comment.id} className="space-y-1 rounded-lg border bg-card p-3">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="font-medium">{comment.author}</span>
                    <time className="text-muted-foreground" dateTime={comment.createdAt}>
                      {formatRelativeTimeLabel(comment.createdAt, messages)}
                    </time>
                  </div>
                  {comment.path ? (
                    <p className="font-mono text-xs text-muted-foreground">{comment.path}</p>
                  ) : null}
                  <p className="whitespace-pre-wrap">{comment.body}</p>
                </div>
              ))}
            </section>
          ) : null}
          {preview.patch ? (
            <section className="space-y-2">
              <h3 className="font-medium">
                <T>Changes</T>
              </h3>
              <InboxPatch patch={preview.patch} />
            </section>
          ) : null}
        </>
      )}
    </article>
  );
}
