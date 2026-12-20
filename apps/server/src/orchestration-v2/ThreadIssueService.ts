/**
 * Issues linked to threads: the link and unlink commands the server's own surfaces (MCP) go
 * through. A link records how the tracker named the issue when it was made; nothing refreshes
 * it, and opening the issue reads its live state. A URL-only link names no tracker and needs none.
 *
 * @module orchestration-v2/ThreadIssueService
 */
import {
  CommandId,
  threadIssueKeysEqual,
  type IssueLinkedThreadsResult,
  IssueOperationError,
  threadIssueKeyFromUrl,
  type ProjectId,
  type IssueRef,
  type ThreadId,
  type ThreadIssueKey,
  type ThreadIssueLinkSource,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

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

export class ThreadIssueService extends Context.Service<
  ThreadIssueService,
  {
    /** Linking a linked issue is a no-op. */
    readonly link: (
      input: LinkThreadIssueInput,
    ) => Effect.Effect<{ readonly alreadyLinked: boolean }, Orchestrator.OrchestratorV2Error>;
    /** Attach a URL without requiring a project tracker or claiming live issue metadata. */
    readonly linkUrl: (input: {
      readonly threadId: ThreadId;
      readonly projectId: ProjectId;
      readonly url: string;
      readonly source: ThreadIssueLinkSource;
    }) => Effect.Effect<
      {
        readonly alreadyLinked: boolean;
        readonly ref: IssueRef & { readonly host: string };
        readonly url: string;
      },
      Orchestrator.OrchestratorV2Error | IssueOperationError
    >;
    readonly unlink: (
      input: UnlinkThreadIssueInput,
    ) => Effect.Effect<{ readonly wasLinked: boolean }, Orchestrator.OrchestratorV2Error>;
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

  const commandId = (tag: string, threadId: ThreadId) =>
    random.uuidV4().pipe(
      Effect.orDie,
      Effect.map((uuid) => CommandId.make(`server:thread-issue-${tag}:${threadId}:${uuid}`)),
    );

  const isLinked = (threadId: ThreadId, key: ThreadIssueKey, url?: string) =>
    orchestrator
      .getThreadShell(threadId)
      .pipe(
        Effect.map(
          (thread) =>
            thread?.issues?.some(
              (link) => threadIssueKeysEqual(link, key) || (url !== undefined && link.url === url),
            ) === true,
        ),
      );

  const link: ThreadIssueService["Service"]["link"] = Effect.fn("ThreadIssueService.link")(
    function* (input) {
      if (yield* isLinked(input.threadId, input.ref, input.url)) return { alreadyLinked: true };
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

  const linkUrl: ThreadIssueService["Service"]["linkUrl"] = Effect.fn("ThreadIssueService.linkUrl")(
    function* (input) {
      const key = threadIssueKeyFromUrl(input.url);
      if (key === null) {
        return yield* new IssueOperationError({
          operation: "link",
          detail: "Use an HTTP or HTTPS ticket URL without embedded credentials.",
        });
      }
      const ref = { projectId: input.projectId, ...key };
      const parsed = new URL(key.key);
      const result = yield* link({
        threadId: input.threadId,
        ref,
        url: parsed.href,
        displayKey: parsed.pathname.split("/").filter(Boolean).at(-1) ?? parsed.host,
        title: parsed.href,
        source: input.source,
      });
      return { ...result, ref, url: parsed.href };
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

  const linkedThreads: ThreadIssueService["Service"]["linkedThreads"] = (key) =>
    listLinkedIssueThreads(key).pipe(Effect.provideService(SqlClient.SqlClient, sql));

  return ThreadIssueService.of({ link, linkUrl, unlink, linkedThreads });
});

export const layer = Layer.effect(ThreadIssueService, make);
