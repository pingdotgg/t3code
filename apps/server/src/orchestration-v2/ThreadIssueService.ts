/**
 * Issues linked to threads: the link and unlink commands the server's own surfaces (MCP) go
 * through, and which link a URL or key comes to. A link records how the tracker named the issue when it was made; nothing refreshes
 * it, and opening the issue reads its live state.
 *
 * @module orchestration-v2/ThreadIssueService
 */
import {
  CommandId,
  IssueOperationError,
  threadIssueKeysEqual,
  urlIssueKey,
  type IssueError,
  type IssueLinkedThreadsResult,
  type IssueRef,
  type ProjectId,
  type ThreadId,
  type ThreadIssueKey,
  type ThreadIssueLink,
  type ThreadIssueLinkSource,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import type { TrackerIssueLink } from "@t3tools/source-control-core/server/IssueTracker";

import * as IssueService from "../issue/IssueService.ts";
import { listLinkedIssueThreads } from "../issue/linkedThreads.ts";
import * as Orchestrator from "./Orchestrator.ts";

export interface LinkThreadIssueInput {
  readonly threadId: ThreadId;
  readonly ref: IssueRef & { readonly host: string };
  readonly url: string;
  readonly displayKey: string;
  readonly title: string;
  readonly source: ThreadIssueLinkSource;
}

export interface UnlinkThreadIssueInput {
  readonly threadId: ThreadId;
  readonly key: ThreadIssueKey;
}

/** How a caller names an issue: its web URL, or its key in the project's tracker. */
export type IssueReference = { readonly url: string } | { readonly key: string };

export interface ThreadIssueReferenceInput {
  readonly threadId: ThreadId;
  /** The project the issue is read through; a key is completed with its tracker. */
  readonly projectId: ProjectId;
  readonly reference: IssueReference;
}

/** The link a reference came to, as stored. `url` is absent for a key that was never linked. */
export type ThreadIssueIdentity = IssueRef & { readonly host: string };

type LinkTarget = Omit<LinkThreadIssueInput, "threadId" | "source">;

/** A link saved by URL alone, named by the ticket id its path ends in as far as one shows. */
function urlLinkOf(projectId: ProjectId, url: string): LinkTarget | null {
  const key = urlIssueKey(url);
  if (key === null) return null;
  const segments = new URL(key.key).pathname.split("/").filter((segment) => segment !== "");
  return {
    ref: { projectId, ...key },
    url: key.key,
    displayKey:
      segments.findLast((segment) => /^([a-z][a-z0-9]*-)?\d+$/i.test(segment)) ??
      segments.at(-1)?.slice(0, 32) ??
      key.host,
    title: key.key,
  };
}

const identityOf = (link: ThreadIssueLink): ThreadIssueIdentity => ({
  projectId: link.projectId,
  tracker: link.tracker,
  host: link.host,
  scope: link.scope,
  key: link.key,
});

export class ThreadIssueService extends Context.Service<
  ThreadIssueService,
  {
    /**
     * Linking a linked issue is a no-op. A tracker's link replaces the one saved by the same URL
     * alone, in the one thread update that stores it.
     */
    readonly link: (
      input: LinkThreadIssueInput,
    ) => Effect.Effect<{ readonly alreadyLinked: boolean }, Orchestrator.OrchestratorV2Error>;
    readonly unlink: (
      input: UnlinkThreadIssueInput,
    ) => Effect.Effect<{ readonly wasLinked: boolean }, Orchestrator.OrchestratorV2Error>;
    /**
     * Link the issue a URL or key names, read through whichever tracker reaches it. A URL no
     * tracker reads, or that only another workspace's account reads under the same key, is saved
     * by the URL alone. A link already saved with the URL is kept as it is.
     */
    readonly linkReference: (
      input: ThreadIssueReferenceInput & { readonly source: ThreadIssueLinkSource },
    ) => Effect.Effect<
      ThreadIssueIdentity & { readonly url: string; readonly alreadyLinked: boolean },
      IssueError | Orchestrator.OrchestratorV2Error
    >;
    /** Remove the link a URL or key names. The URL it was saved with needs no tracker read. */
    readonly unlinkReference: (
      input: ThreadIssueReferenceInput,
    ) => Effect.Effect<
      ThreadIssueIdentity & { readonly url?: string; readonly wasLinked: boolean },
      IssueError | Orchestrator.OrchestratorV2Error
    >;
    /** Every thread the issue is linked to, most recently active first. */
    readonly linkedThreads: (
      key: ThreadIssueKey,
    ) => Effect.Effect<IssueLinkedThreadsResult, IssueOperationError>;
  }
>()("t3/orchestration-v2/ThreadIssueService") {}

const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const random = yield* SecureRandom.SecureRandom;
  const sql = yield* SqlClient.SqlClient;
  const issues = yield* IssueService.IssueService;

  const commandId = (tag: string, threadId: ThreadId) =>
    random.uuidV4().pipe(
      Effect.orDie,
      Effect.map((uuid) => CommandId.make(`server:thread-issue-${tag}:${threadId}:${uuid}`)),
    );

  const isLinked = (threadId: ThreadId, key: ThreadIssueKey) =>
    orchestrator
      .getThreadShell(threadId)
      .pipe(
        Effect.map(
          (thread) => thread?.issues?.some((link) => threadIssueKeysEqual(link, key)) === true,
        ),
      );

  const link: ThreadIssueService["Service"]["link"] = Effect.fn("ThreadIssueService.link")(
    function* (input) {
      if (yield* isLinked(input.threadId, input.ref)) return { alreadyLinked: true };
      yield* orchestrator.dispatch({
        type: "thread.issue.link",
        commandId: yield* commandId("link", input.threadId),
        threadId: input.threadId,
        tracker: input.ref.tracker,
        host: input.ref.host,
        scope: input.ref.scope,
        key: input.ref.key,
        projectId: input.ref.projectId,
        url: input.url,
        displayKey: input.displayKey,
        title: input.title,
        source: input.source,
      });
      return { alreadyLinked: false };
    },
  );

  const unlink: ThreadIssueService["Service"]["unlink"] = Effect.fn("ThreadIssueService.unlink")(
    function* (input) {
      if (!(yield* isLinked(input.threadId, input.key))) return { wasLinked: false };
      yield* orchestrator.dispatch({
        type: "thread.issue.unlink",
        commandId: yield* commandId("unlink", input.threadId),
        threadId: input.threadId,
        tracker: input.key.tracker,
        host: input.key.host,
        scope: input.key.scope,
        key: input.key.key,
      });
      return { wasLinked: true };
    },
  );

  const resolve = (
    projectId: ProjectId,
    reference: IssueReference,
  ): Effect.Effect<
    {
      readonly ref: ThreadIssueIdentity;
      readonly writable: boolean;
      /** Present when resolving the URL already read the issue. */
      readonly issue: TrackerIssueLink | undefined;
    },
    IssueError
  > =>
    "url" in reference
      ? issues
          .resolveUrl(reference.url, projectId)
          .pipe(Effect.map(({ writable, issue, ...ref }) => ({ ref, writable, issue })))
      : issues.projectScope(projectId, { key: reference.key }).pipe(
          Effect.map((scope) => ({
            // Every tracker's keys are numbers or case-insensitive like ENG-7; links store them canonical.
            ref: { ...scope, key: reference.key.trim().toUpperCase() },
            writable: true,
            issue: undefined,
          })),
        );

  /**
   * The issue as a tracker here reads it for `projectId`, or null when only another project's
   * tracker can. That project lends the read but does not own the link, and the asked-for
   * project's own account may reach a different workspace with the same key, so the link is
   * read through it only when it reads the very same issue.
   */
  const liveLink = Effect.fn("ThreadIssueService.liveLink")(function* (
    projectId: ProjectId,
    reference: IssueReference,
  ) {
    const { ref, writable, issue: read } = yield* resolve(projectId, reference);
    // Reading the issue proves it exists and names it for the thread's row.
    const issue = read ?? (yield* issues.linkMetadata(ref));
    const named = {
      url: "url" in reference ? reference.url : issue.url,
      displayKey: issue.displayKey,
      title: issue.title,
    };
    if (writable || ref.projectId === projectId) return { ref, ...named } satisfies LinkTarget;
    // Its account not reaching the issue is an answer; a rate limit is not one.
    const unreadable = (error: IssueError) =>
      error._tag === "IssueOperationError" && error.reason === "rate-limited"
        ? Effect.fail(error)
        : Effect.succeed(null);
    const own = yield* issues
      .linkMetadata({ ...ref, projectId })
      .pipe(
        Effect.catchTags({ IssueOperationError: unreadable, IssueUnavailableError: unreadable }),
      );
    return own?.url === issue.url
      ? ({ ref: { ...ref, projectId }, ...named } satisfies LinkTarget)
      : null;
  });

  /** A URL no tracker could read falls back to the URL alone; a rate limit is worth a retry. */
  const orUrlOnly =
    <A>(byUrl: A | null) =>
    (error: IssueError) =>
      byUrl === null || (error._tag === "IssueOperationError" && error.reason === "rate-limited")
        ? Effect.fail(error)
        : Effect.succeed(byUrl);

  /** The thread's link saved with this URL, under whichever tracker. */
  const savedByUrl = (threadId: ThreadId, byUrl: LinkTarget | null, reference: IssueReference) =>
    byUrl === null || !("url" in reference)
      ? Effect.undefined
      : orchestrator
          .getThreadShell(threadId)
          .pipe(
            Effect.map((thread) =>
              thread?.issues?.find(
                (saved) => saved.url === reference.url || saved.url === byUrl.url,
              ),
            ),
          );

  const linkReference: ThreadIssueService["Service"]["linkReference"] = Effect.fn(
    "ThreadIssueService.linkReference",
  )(function* (input) {
    const { projectId, reference } = input;
    const byUrl = "url" in reference ? urlLinkOf(projectId, reference.url) : null;
    const fallback = orUrlOnly(byUrl);
    const target =
      (yield* liveLink(projectId, reference).pipe(
        Effect.catchTags({ IssueOperationError: fallback, IssueUnavailableError: fallback }),
      )) ?? byUrl;
    if (target === null) {
      return yield* new IssueOperationError({
        operation: "link",
        detail: `Project ${projectId} cannot read this issue.`,
      });
    }
    if (target === byUrl) {
      // A link whose tracker went away since is the same link, not a second one.
      const saved = yield* savedByUrl(input.threadId, byUrl, reference);
      if (saved !== undefined) return { ...identityOf(saved), url: saved.url, alreadyLinked: true };
    }
    const { alreadyLinked } = yield* link({
      threadId: input.threadId,
      ...target,
      source: input.source,
    });
    return { ...target.ref, url: target.url, alreadyLinked };
  });

  const unlinkReference: ThreadIssueService["Service"]["unlinkReference"] = Effect.fn(
    "ThreadIssueService.unlinkReference",
  )(function* (input) {
    const { threadId, projectId, reference } = input;
    const remove = (saved: ThreadIssueLink) =>
      unlink({ threadId, key: saved }).pipe(
        Effect.map(({ wasLinked }) => ({ ...identityOf(saved), url: saved.url, wasLinked })),
      );
    const byUrl = "url" in reference ? urlLinkOf(projectId, reference.url) : null;
    const saved = yield* savedByUrl(threadId, byUrl, reference);
    if (saved !== undefined) return yield* remove(saved);
    const fallback = orUrlOnly(byUrl === null ? null : byUrl.ref);
    const ref = yield* resolve(projectId, reference).pipe(
      Effect.map((resolved) => resolved.ref),
      Effect.catchTags({ IssueOperationError: fallback, IssueUnavailableError: fallback }),
    );
    const thread = yield* orchestrator.getThreadShell(threadId);
    const existing = thread?.issues?.find((candidate) => threadIssueKeysEqual(candidate, ref));
    if (existing !== undefined) return yield* remove(existing);
    return { ...ref, ...("url" in reference ? { url: reference.url } : {}), wasLinked: false };
  });

  const linkedThreads: ThreadIssueService["Service"]["linkedThreads"] = (key) =>
    listLinkedIssueThreads(key).pipe(Effect.provideService(SqlClient.SqlClient, sql));

  return ThreadIssueService.of({ link, unlink, linkReference, unlinkReference, linkedThreads });
});

export const layer = Layer.effect(ThreadIssueService, make);
