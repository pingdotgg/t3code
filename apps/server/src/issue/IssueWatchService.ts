import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import {
  CommandId,
  MessageId,
  IssueOperationError,
  threadIssueKeysEqual,
  type IssueDetail,
  type IssueRef,
  type ThreadId,
  type ThreadIssueLink,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as IssueService from "./IssueService.ts";

export class IssueWatchService extends Context.Service<
  IssueWatchService,
  {
    readonly setWatching: (input: {
      readonly threadId: ThreadId;
      readonly ref: IssueRef & { readonly host: string };
      readonly watching: boolean;
    }) => Effect.Effect<
      { readonly watching: boolean; readonly wasWatching: boolean },
      IssueOperationError
    >;
    readonly poll: Effect.Effect<void, IssueOperationError>;
    readonly start: () => Effect.Effect<void, never, Scope.Scope | Scheduler.Scheduler>;
  }
>()("t3/issue/IssueWatchService") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const issues = yield* IssueService.IssueService;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const issueWatchFingerprint = (issue: IssueDetail) =>
    digest.digestHex(
      Digest.sha256,
      new TextEncoder().encode(
        JSON.stringify({
          title: issue.title,
          body: issue.body,
          state: issue.state,
          updatedAt: issue.updatedAt,
          assignees: issue.assignees,
          labels: issue.labels,
          comments: issue.comments,
          events: issue.events,
        }),
      ),
    );

  const failures = new Map<string, number>();
  const failure = (cause: unknown) =>
    new IssueOperationError({
      operation: "watch",
      detail: "Could not change the issue watch. Check the thread and issue connection.",
      cause,
    });
  const id = () => random.uuidV4().pipe(Effect.orDie);
  const sync = Effect.fn("IssueWatchService.sync")(function* (
    threadId: ThreadId,
    link: ThreadIssueLink,
    watch: ThreadIssueLink["watch"] | null,
    text?: string,
  ) {
    const uuid = yield* id();
    yield* engine
      .dispatch({
        type: "thread.issue-watch.sync",
        threadId,
        commandId: CommandId.make(`server:issue-watch:${uuid}`),
        tracker: link.tracker,
        host: link.host,
        scope: link.scope,
        key: link.key,
        watch: watch ?? null,
        ...(link.watch === undefined
          ? {}
          : {
              expectedStartedAt: link.watch.startedAt,
              expectedFingerprint: link.watch.fingerprint,
            }),
        ...(text === undefined
          ? {}
          : {
              wake: {
                messageId: MessageId.make(`message:issue-watch:${uuid}`),
                text,
                final: watch === null,
              },
            }),
      })
      .pipe(Effect.mapError(failure));
  });

  const setWatching: IssueWatchService["Service"]["setWatching"] = Effect.fn(
    "IssueWatchService.setWatching",
  )(function* (input) {
    const thread = yield* engine.getThreadShell(input.threadId).pipe(Effect.mapError(failure));
    const link = thread?.issues?.find((link) => threadIssueKeysEqual(link, input.ref));
    if (link === undefined)
      return yield* new IssueOperationError({
        operation: "watch",
        detail: "Link this issue to the thread first.",
      });
    const wasWatching = link.watch !== undefined;
    if (wasWatching === input.watching) return { watching: input.watching, wasWatching };
    if (!input.watching) {
      yield* sync(input.threadId, link, null);
    } else {
      const issue = yield* issues.detail(input.ref).pipe(Effect.mapError(failure));
      const now = yield* DateTime.now;
      yield* sync(input.threadId, link, {
        startedAt: DateTime.formatIso(now),
        fingerprint: yield* issueWatchFingerprint(issue),
        wakes: 0,
      });
    }
    return { watching: input.watching, wasWatching };
  });

  const poll = Effect.gen(function* () {
    const shell = yield* engine.getShellSnapshot().pipe(Effect.mapError(failure));
    const targets = shell.threads.flatMap((thread) =>
      thread.archivedAt !== null ||
      thread.settledOverride === "settled" ||
      (thread.handoff !== undefined && thread.handoff.state !== "failed")
        ? []
        : (thread.issues ?? []).flatMap((link) =>
            link.watch === undefined ? [] : [{ threadId: thread.id, link, watch: link.watch }],
          ),
    );
    const live = new Set(
      targets.map(({ threadId, link }) => `${threadId}:${link.watch!.startedAt}:${link.url}`),
    );
    for (const key of failures.keys()) if (!live.has(key)) failures.delete(key);
    yield* Effect.forEach(
      targets,
      Effect.fnUntraced(
        function* ({ threadId, link, watch }: (typeof targets)[number]) {
          const key = `${threadId}:${watch.startedAt}:${link.url}`;
          const read = yield* issues
            .detail({
              projectId: link.projectId,
              tracker: link.tracker,
              host: link.host,
              scope: link.scope,
              key: link.key,
            })
            .pipe(Effect.timeout("45 seconds"), Effect.result);
          if (read._tag === "Failure") {
            const count = (failures.get(key) ?? 0) + 1;
            failures.set(key, count);
            if (count < 8) return;
            yield* sync(
              threadId,
              link,
              null,
              `T3 Code stopped watching ${link.displayKey} (${link.url}) after eight failed reads. Check the tracker connection, then call watch_issue to resume.`,
            );
            failures.delete(key);
            return;
          }
          failures.delete(key);
          const fingerprint = yield* issueWatchFingerprint(read.success);
          if (fingerprint === watch.fingerprint) return;
          const stopped = watch.wakes >= 9;
          yield* sync(
            threadId,
            link,
            stopped ? null : { ...watch, fingerprint, wakes: watch.wakes + 1 },
            `Watched issue ${link.displayKey} changed: ${read.success.title}\n${link.url}\nStatus: ${read.success.state.name}. Read the issue and its latest comments before deciding whether to act.` +
              (stopped
                ? "\nT3 Code stopped this watch after ten updates. Call watch_issue again if more follow-up is needed."
                : ""),
          );
        },
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Issue watch update failed", { cause }),
        ),
      ),
      { concurrency: 4, discard: true },
    );
  }).pipe(Effect.withSpan("IssueWatchService.poll"));

  let nextPoll = 0;
  const start = Effect.fn("IssueWatchService.start")(function* () {
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register(
      "issue-watches",
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        if (now < nextPoll) return;
        nextPoll = now + 60_000;
        yield* poll;
      }),
    );
  });
  return IssueWatchService.of({ setWatching, poll, start });
});

export const layer = Layer.effect(IssueWatchService, make);
