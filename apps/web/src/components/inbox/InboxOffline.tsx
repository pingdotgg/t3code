import { RegistryContext, useAtomMount, useAtomValue } from "@effect/atom-react";
import { EnvironmentSupervisor } from "@t3tools/client-runtime/connection";
import { PullRequestDiffLoader } from "@t3tools/client-runtime/state/pull-requests";
import {
  createEnvironmentQueryAtomFamily,
  createEnvironmentRpcQueryAtomFamily,
  executeAtomQuery,
} from "@t3tools/client-runtime/state/runtime";
import {
  IssueTrackerKind,
  pullRequestConversationThreads,
  WS_METHODS,
  type PullRequestDiffInput,
  type PullRequestThreadComment,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, type AtomRegistry } from "effect/reactivity";
import { T } from "gt-react";
import { useContext, useEffect, useEffectEvent } from "react";

import { connectionAtomRuntime } from "~/connection/runtime";
import { formatRelativeTimeLabel } from "~/timestampFormat";
import type { InboxItem } from "./inbox";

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
export const inboxDiff = createEnvironmentQueryAtomFamily(connectionAtomRuntime, {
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

const MAX_ITEMS = 3;
const MAX_COMMENTS = 10;
const MAX_PATCH = 32_768;
const MAX_LINES = 400;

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

interface Preview {
  body?: string;
  comments: ReturnType<typeof discussion>;
  patch?: string;
  partial: boolean;
}

const previews = Atom.make<ReadonlyMap<string, Preview>>(new Map()).pipe(Atom.setIdleTTL(0));

async function prefetch(
  registry: AtomRegistry.AtomRegistry,
  items: readonly InboxItem[],
  signal: AbortSignal,
) {
  for (const item of items) {
    if (signal.aborted) return;
    const key = keyOf(item);
    const { environmentId, projectId, repository, number, host } = item;
    const cached = registry.get(previews).get(key);
    if (!projectId || (cached && (item.type === "issue" || cached.patch !== undefined))) continue;
    const save = (preview: Preview) => {
      if (!signal.aborted)
        registry.update(previews, (current) => new Map(current).set(key, preview));
    };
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
        scope: repository,
        key: String(number),
        refresh: true,
      };
      const result = await executeAtomQuery(registry, issue({ environmentId, input }), options);
      if (
        result._tag !== "Success" ||
        result.value.viewer?.toLowerCase() !== item.viewer.toLowerCase()
      )
        continue;
      const detail = result.value;
      save({
        body: excerpt(detail.body, 4096),
        comments: discussion(detail.comments),
        partial:
          !!detail.commentsUnavailable ||
          !!detail.commentsCursor ||
          detail.comments.length > MAX_COMMENTS,
      });
      continue;
    }

    const input = {
      projectId,
      host,
      repository,
      number,
      expectedAccountId: item.accountId,
      allowStale: false,
    };
    const result = await executeAtomQuery(registry, activity({ environmentId, input }), options);
    if (options.signal.aborted || result._tag !== "Success") continue;
    const threads = pullRequestConversationThreads(result.value);
    const byId = new Map<string, Comment>(
      result.value.comments.map((comment) => [comment.id, comment]),
    );
    for (const thread of threads) {
      for (const comment of thread.comments) {
        byId.set(comment.id, { ...comment, path: thread.path });
      }
    }
    const comments = discussion(
      [...byId.values()].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)),
    );
    const partial =
      byId.size > MAX_COMMENTS ||
      result.value.commentsTruncated ||
      !!result.value.reviewThreadsTruncated ||
      threads.some((thread) => !!thread.nextCommentsCursor);
    save({ comments, partial: true });
    const changes = await executeAtomQuery(registry, inboxDiff({ environmentId, input }), options);
    if (changes._tag !== "Success" || !changes.value) continue;
    const { patch, truncated, nextCursor, omittedFileStats } = changes.value;
    const savedPatch = excerpt(patch, MAX_PATCH).split("\n", MAX_LINES).join("\n");
    save({
      comments,
      patch: savedPatch,
      partial:
        partial || truncated || !!nextCursor || !!omittedFileStats?.length || savedPatch !== patch,
    });
  }
}

export function useInboxPrefetch(items: readonly InboxItem[], enabled: boolean, offline: boolean) {
  const registry = useContext(RegistryContext);
  useAtomMount(previews);
  const targets: InboxItem[] = [];
  if (enabled) {
    for (const item of items) {
      if (item.projectId) targets.push(item);
      if (targets.length === MAX_ITEMS) break;
    }
  }
  const windowKey = targets.length ? JSON.stringify(targets.map(keyOf)) : null;
  const currentTargets = useEffectEvent(() => targets);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Cancel outstanding reads on disconnect, account changes or opt-out.
  useEffect(() => {
    const current = windowKey === null ? [] : currentTargets();
    const keys = new Set(current.map(keyOf));
    const cache = registry.get(previews);
    if ([...cache.keys()].some((key) => !keys.has(key))) {
      registry.set(previews, new Map([...cache].filter(([key]) => keys.has(key))));
    }
    if (offline || current.length === 0) return;
    const controller = new AbortController();
    void prefetch(registry, current, controller.signal);
    return () => controller.abort();
  }, [registry, windowKey, offline]);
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
  const preview = useAtomValue(previews).get(keyOf(item));
  return (
    <article key={item.id} className="h-full space-y-4 overflow-y-auto p-4 text-sm wrap-anywhere">
      <header className="space-y-1">
        <p className="text-xs text-muted-foreground">
          <T>Offline preview</T>
        </p>
        <h2 className="text-base font-semibold">{item.title}</h2>
        {item.author ? <p className="text-xs text-muted-foreground">{item.author}</p> : null}
      </header>
      {!preview ? (
        <p className="text-muted-foreground">
          <T>This item was not saved for offline reading.</T>
        </p>
      ) : (
        <>
          {preview.body ? <p className="whitespace-pre-wrap">{preview.body}</p> : null}
          {preview.partial ? (
            <p className="text-xs text-muted-foreground">
              <T>Some content is unavailable offline.</T>
            </p>
          ) : null}
          {preview.comments.length > 0 || !preview.partial ? (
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
                      {formatRelativeTimeLabel(comment.createdAt)}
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
