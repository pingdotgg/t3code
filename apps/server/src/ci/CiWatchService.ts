import {
  CiWatchTarget,
  type CiWatchStatus,
  CommandId,
  type ThreadId,
  type ThreadEventCallback,
  type OrchestrationV2ThreadShell,
  SourceControlProviderKind,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as Providers from "../pullRequest/PullRequestProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";

export class CiWatchError extends Schema.TaggedError<CiWatchError>()("CiWatchError", {
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    return this.detail;
  }
}

const decodeTarget = Schema.decodeUnknownOption(Schema.fromJsonString(CiWatchTarget));
const encodeTarget = Schema.encodeSync(Schema.fromJsonString(CiWatchTarget));

const parseTarget = Effect.fn("CiWatchService.parseTarget")(function* (url: string) {
  const parsed = yield* Effect.try({
    try: () => new URL(url),
    catch: (cause) =>
      new CiWatchError({ detail: "Pass a GitHub Actions workflow run or job URL.", cause }),
  });
  const match =
    /^\/([\w.-]+\/[\w.-]+)\/actions\/runs\/([1-9]\d*)(?:\/attempts\/([1-9]\d*))?(?:\/jobs?\/([1-9]\d*))?\/?$/u.exec(
      parsed.pathname,
    );
  const legacy = /^\/([\w.-]+\/[\w.-]+)\/runs\/([1-9]\d*)(?:\/jobs?\/([1-9]\d*))?\/?$/u.exec(
    parsed.pathname,
  );
  const repository = match?.[1] ?? legacy?.[1];
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    parsed.port ||
    repository === undefined ||
    repository.split("/").some((part) => part === "." || part === "..")
  ) {
    return yield* new CiWatchError({
      detail: "Pass an HTTPS GitHub Actions workflow run or job URL.",
    });
  }
  const target: CiWatchTarget = {
    host: parsed.hostname.toLowerCase(),
    repository: repository.toLowerCase(),
    kind: legacy !== null || match?.[4] !== undefined ? "job" : "run",
    id: legacy?.[3] ?? legacy?.[2] ?? match?.[4] ?? match![2]!,
    ...(match?.[3] === undefined || match[4] !== undefined ? {} : { attempt: Number(match[3]) }),
  };
  if (encodeTarget(target).length > 240)
    return yield* new CiWatchError({ detail: "The CI watch target is too long." });
  return target;
});

export class CiWatchService extends Context.Service<
  CiWatchService,
  {
    readonly read: (input: {
      threadId: ThreadId;
      url: string;
    }) => Effect.Effect<CiWatchStatus, CiWatchError>;
    readonly watch: (input: {
      threadId: ThreadId;
      url: string;
      continuation?: string | undefined;
    }) => Effect.Effect<
      {
        state: CiWatchStatus;
        watching: boolean;
        wasWatching: boolean;
        callback?: typeof ThreadEventCallback.Type;
        next: string;
      },
      CiWatchError
    >;
    readonly unwatch: (input: {
      threadId: ThreadId;
      waitId: string;
    }) => Effect.Effect<{ wasWatching: boolean }, CiWatchError>;
    readonly sweep: Effect.Effect<void>;
    readonly start: () => Effect.Effect<void, CiWatchError, Scope.Scope>;
  }
>()("t3/ci/CiWatchService") {}

const isWatchError = Schema.is(CiWatchError);
const failure = (cause: unknown) =>
  isWatchError(cause)
    ? cause
    : new CiWatchError({
        detail: cause instanceof Error ? cause.message : "The CI watch could not be updated.",
        cause,
      });

export const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const random = yield* SecureRandom.SecureRandom;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const providers = yield* Providers.PullRequestProviderRegistry;
  const watched = new Map<ThreadId, OrchestrationV2ThreadShell>();
  const failures = new Map<string, { count: number; retryAt: number }>();
  const passes = yield* Semaphore.make(1);
  const mutations = yield* Semaphore.make(1);
  const remember = (thread: OrchestrationV2ThreadShell) => {
    if (
      thread.deletedAt !== null ||
      thread.archivedAt !== null ||
      thread.settledOverride === "settled" ||
      !thread.pendingEventWaits?.some((wait) => wait.event === "ci")
    )
      watched.delete(thread.id);
    else watched.set(thread.id, thread);
  };
  const requireThread = Effect.fn("CiWatchService.requireThread")(function* (threadId: ThreadId) {
    const thread = yield* engine.getThreadShell(threadId);
    if (!thread || thread.deletedAt !== null)
      return yield* new CiWatchError({ detail: "The thread was not found." });
    return thread;
  });
  const readTarget = Effect.fn("CiWatchService.readTarget")(function* (
    thread: OrchestrationV2ThreadShell,
    target: CiWatchTarget,
  ) {
    let cwd = thread.worktreePath;
    if (cwd === null) {
      const project = yield* projects.get(thread.projectId);
      if (Option.isNone(project))
        return yield* new CiWatchError({ detail: "The thread's project was not found." });
      cwd = project.value.workspaceRoot;
    }
    const provider = yield* providers.get(SourceControlProviderKind.make("github"));
    if (!provider?.readCi)
      return yield* new CiWatchError({
        detail: "This server does not support GitHub Actions watching.",
      });
    const input = { ...target, cwd };
    const read = provider.readCi(input);
    return yield* provider.withVerifiedCredential
      ? provider.withVerifiedCredential(input, () => read)
      : read;
  });
  const read = Effect.fn("CiWatchService.read")(function* (input: {
    threadId: ThreadId;
    url: string;
  }) {
    return yield* readTarget(yield* requireThread(input.threadId), yield* parseTarget(input.url));
  }, Effect.mapError(failure));
  const watch = Effect.fn("CiWatchService.watch")(
    function* (input: { threadId: ThreadId; url: string; continuation?: string | undefined }) {
      const thread = yield* requireThread(input.threadId);
      if (thread.lineage.relationshipToParent === "subagent")
        return yield* new CiWatchError({
          detail: "The parent thread owns CI watching. Report the CI URL to it.",
        });
      const target = yield* parseTarget(input.url);
      const state = yield* readTarget(thread, target);
      if (state.finished)
        return {
          state,
          watching: false,
          wasWatching: false,
          next: "This CI target has finished. Continue from its current result; no watch was registered.",
        };
      const key = encodeTarget({
        ...target,
        ...(target.kind === "run" ? { attempt: state.attempt } : {}),
      });
      if (key.length > 256)
        return yield* new CiWatchError({ detail: "The CI watch target is too long." });
      const existing = thread.pendingEventWaits?.find(
        (wait) => wait.event === "ci" && wait.key === key,
      );
      const id = existing?.id ?? `ci-watch:${yield* random.uuidV4().pipe(Effect.orDie)}`;
      if (!existing)
        yield* engine.dispatch({
          type: "thread.event-wait.register",
          commandId: CommandId.make(id),
          threadId: thread.id,
          wait: {
            id,
            event: "ci",
            key,
            reason: `${state.name}: ${state.url}`.slice(0, 512),
            continuation:
              input.continuation ??
              "Continue the user's CI task from the reported result. This one-shot CI watch has ended. Recheck the published revision before making repairs; preserve newer or unrelated work.",
          },
        });
      remember(yield* requireThread(thread.id));
      return {
        state,
        watching: true,
        wasWatching: existing !== undefined,
        callback: { threadId: thread.id, waitId: id },
        next: "End your turn. T3 wakes this thread when the watched job or workflow attempt finishes. No automation or Codex GitHub connection is needed.",
      };
    },
    Effect.mapError(failure),
    mutations.withPermit,
  );
  const unwatch = Effect.fn("CiWatchService.unwatch")(
    function* (input: { threadId: ThreadId; waitId: string }) {
      const thread = yield* requireThread(input.threadId);
      const exists =
        thread.pendingEventWaits?.some(
          (wait) => wait.event === "ci" && wait.id === input.waitId,
        ) === true;
      if (exists)
        yield* engine.dispatch({
          type: "thread.event-wait.cancel",
          threadId: thread.id,
          waitId: input.waitId,
          commandId: CommandId.make(`ci-unwatch:${yield* random.uuidV4().pipe(Effect.orDie)}`),
        });
      remember(yield* requireThread(thread.id));
      return { wasWatching: exists };
    },
    Effect.mapError(failure),
    mutations.withPermit,
  );
  const sweep = passes
    .withPermit(
      Effect.gen(function* () {
        const groups = new Map<string, Array<{ thread: OrchestrationV2ThreadShell; id: string }>>();
        for (const thread of watched.values())
          for (const wait of thread.pendingEventWaits ?? []) {
            if (wait.event === "ci")
              groups.set(wait.key, [...(groups.get(wait.key) ?? []), { thread, id: wait.id }]);
          }
        for (const key of failures.keys()) if (!groups.has(key)) failures.delete(key);
        yield* Effect.forEach(
          groups,
          ([key, targets]) =>
            Effect.gen(function* () {
              const decoded = decodeTarget(key);
              if (Option.isNone(decoded)) return;
              const now = yield* Clock.currentTimeMillis;
              const previous = failures.get(key);
              if (previous && previous.retryAt > now) return;
              const detail = yield* readTarget(targets[0]!.thread, decoded.value).pipe(
                Effect.map((state) => {
                  failures.delete(key);
                  return state.finished
                    ? `${state.name}: ${state.conclusion ?? state.status}\n${state.url}\nRevision: ${state.sha}\nAttempt: ${state.attempt}`
                    : null;
                }),
                Effect.catch((cause) => {
                  const limited = "reason" in cause && cause.reason === "rate-limited";
                  const count = (previous?.count ?? 0) + (limited ? 0 : 1);
                  const retryAt =
                    "retryAt" in cause && typeof cause.retryAt === "number"
                      ? cause.retryAt
                      : now + 30_000;
                  failures.set(key, { count, retryAt });
                  return Effect.succeed(
                    count >= 3
                      ? `CI watching stopped after three failed reads: ${cause.message}`
                      : null,
                  );
                }),
              );
              if (detail === null) return;
              yield* Effect.forEach(
                targets,
                ({ thread, id }) =>
                  engine
                    .dispatch({
                      type: "thread.event-wait.signal",
                      commandId: CommandId.make(`ci-signal:${id}`),
                      threadId: thread.id,
                      waitId: id,
                      detail: detail.slice(0, 2000),
                    })
                    .pipe(
                      Effect.andThen(requireThread(thread.id)),
                      Effect.tap((current) => Effect.sync(() => remember(current))),
                      Effect.catch((cause) =>
                        Effect.logWarning("CI watch notification failed", {
                          threadId: thread.id,
                          cause,
                        }),
                      ),
                    ),
                { discard: true },
              );
            }),
          { concurrency: 2, discard: true },
        );
      }),
    )
    .pipe(Effect.provideService(SourceControlRateLimit.Interactive, false));
  const start = Effect.fn("CiWatchService.start")(function* () {
    const snapshot = yield* engine.getShellSnapshot({ location: "active" });
    for (const thread of snapshot.threads) remember(thread);
    yield* forkParked(
      Stream.runForEach(engine.streamDomainEventsFrom(snapshot.snapshotSequence), (event) => {
        if (
          event.type !== "thread.event-wait.registered" &&
          event.type !== "thread.event-wait.cancelled" &&
          event.type !== "thread.event-wait.signalled" &&
          event.type !== "thread.archived" &&
          event.type !== "thread.deleted" &&
          event.type !== "thread.settled" &&
          event.type !== "thread.metadata-updated"
        )
          return Effect.void;
        if (
          !event.threadId ||
          (event.type !== "thread.event-wait.registered" && !watched.has(event.threadId))
        )
          return Effect.void;
        return engine.getThreadShell(event.threadId).pipe(
          Effect.tap((thread) =>
            Effect.sync(() => {
              if (thread) remember(thread);
              else watched.delete(event.threadId!);
            }),
          ),
          Effect.ignore({ log: true }),
        );
      }).pipe(Effect.ignore({ log: true })),
    );
    yield* forkParked(sweep.pipe(Effect.repeat(Schedule.spaced("30 seconds"))));
  }, Effect.mapError(failure));
  return CiWatchService.of({
    read,
    watch,
    unwatch,
    sweep,
    start,
  });
});

export const layer = Layer.effect(CiWatchService, make);
