import {
  PluginCardError,
  PluginRunMessage,
  type PluginRunAttachment,
  type PluginRunMessageReason,
  type PluginRunMessageRef,
  type PluginRunRole,
  type PluginRunSendInput,
  type PluginRunSendResult,
  runMessageDelivery,
  runMessageRefusal,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ProcessRunner from "../../processRunner.ts";
import { locateDp, runDpJson } from "./dpCommand.ts";
import { decodePairStatus, type PairRecord } from "./pairStatus.ts";
import { classifyTabSend, type TabSendOutcome, tabSendArgs } from "./tabSend.ts";

const TAB_SEND_TIMEOUT = Duration.seconds(30);
const RETRY_WAKE = Duration.seconds(30);
const SETTLED_KEPT_PER_RUN = 20;
const SETTLED_MAX_AGE_MS = Duration.toMillis(Duration.days(7));

const PersistedMessage = Schema.Struct({
  ...PluginRunMessage.fields,
  clientRequestId: Schema.String,
  /** Part of the idempotency key; only an explicit retry moves it, so dp replays any other repeat. */
  epoch: Schema.Number,
});
type PersistedMessage = typeof PersistedMessage.Type;

const SteeringState = Schema.Struct({
  v: Schema.Literal(1),
  messages: Schema.Array(PersistedMessage),
});
const decodeSteeringState = Schema.decodeUnknownOption(Schema.fromJsonString(SteeringState));

export interface SteeringQueue {
  readonly send: (input: PluginRunSendInput) => Effect.Effect<PluginRunSendResult, PluginCardError>;
  readonly cancel: (ref: PluginRunMessageRef) => Effect.Effect<void, PluginCardError>;
  readonly retry: (ref: PluginRunMessageRef) => Effect.Effect<PluginRunSendResult, PluginCardError>;
  /** Unsettled messages plus the newest settled ones, oldest first. */
  readonly messagesFor: (slug: string) => Effect.Effect<ReadonlyArray<PluginRunMessage>>;
  readonly changes: Stream.Stream<void>;
  /** A run changed: retry its queued heads. */
  readonly nudge: (slug: string) => Effect.Effect<void>;
}

const isSettled = (message: PersistedMessage) =>
  message.status === "delivered" || message.status === "failed" || message.status === "cancelled";

const toWire = ({ clientRequestId: _request, epoch: _epoch, ...message }: PersistedMessage) =>
  message satisfies PluginRunMessage as PluginRunMessage;

const retain = (messages: ReadonlyArray<PersistedMessage>) => {
  const settledSeen = new Map<string, number>();
  const kept: Array<PersistedMessage> = [];
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (isSettled(message)) {
      const seen = settledSeen.get(message.slug) ?? 0;
      if (seen >= SETTLED_KEPT_PER_RUN) continue;
      settledSeen.set(message.slug, seen + 1);
    }
    kept.push(message);
  }
  return kept.reverse();
};

// A stuck head means dp still holds an unsettled send in that tab; anything behind it would be
// refused the same way, so the lane waits for the user to cancel or retry it.
const laneHead = (messages: ReadonlyArray<PersistedMessage>, slug: string, role: PluginRunRole) =>
  messages.find(
    (message) =>
      message.slug === slug &&
      message.to === role &&
      (message.status === "queued" || message.status === "sending" || message.status === "stuck"),
  );

const refuse = (reason: PluginCardError["reason"], detail?: string) =>
  Effect.fail(new PluginCardError(detail === undefined ? { reason } : { reason, detail }));

const safeFileName = (name: string) => {
  const cleaned = name.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[.]+/, "");
  return cleaned === "" ? "attachment" : cleaned.slice(0, 120);
};

type PairLookup =
  | { readonly kind: "ok"; readonly record: PairRecord }
  | {
      readonly kind: "unavailable";
      readonly reason: PluginRunMessageReason;
      readonly detail: string | null;
    }
  | { readonly kind: "not-found"; readonly detail: string | null };

const ROLES: ReadonlyArray<PluginRunRole> = ["driver", "supervisor"];

export const makeSteeringQueue = Effect.fn("SteeringQueue.make")(function* (options: {
  readonly statePath: string;
  readonly initiativesRoot: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const scope = yield* Scope.Scope;
  const home = yield* HostProcess.HomeDirectory;
  const platform = yield* HostProcess.Platform;
  // dp must read the same pairs the runs view watches.
  const dpEnv = {
    ...(yield* HostProcess.Environment),
    DISPATCH_INITIATIVES_ROOT: options.initiativesRoot,
  };

  const provide = <A, E>(
    effect: Effect.Effect<A, E, ProcessRunner.ProcessRunner | FileSystem.FileSystem | Path.Path>,
  ) =>
    effect.pipe(
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.provideService(HostProcess.Environment, dpEnv),
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(HostProcess.Platform, platform),
    );

  const isoAt = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
  const nowIso = Effect.map(Clock.currentTimeMillis, isoAt);
  const epochMs = (iso: string) =>
    Option.match(DateTime.make(iso), { onNone: () => 0, onSome: DateTime.toEpochMillis });

  const loadedAt = yield* Clock.currentTimeMillis;
  const stored = yield* fs.readFileString(options.statePath).pipe(
    Effect.map(decodeSteeringState),
    Effect.orElseSucceed(() => Option.none()),
  );
  const loadedAtIso = isoAt(loadedAt);
  let reloadedInFlight = false;
  let messages: ReadonlyArray<PersistedMessage> = retain(
    (Option.isSome(stored) ? stored.value.messages : []).flatMap((message) => {
      if (isSettled(message) && loadedAt - epochMs(message.updatedAt) > SETTLED_MAX_AGE_MS) {
        return [];
      }
      if (message.status !== "sending") return [message];
      // The server stopped mid-send: dp may have typed it, so only the user may send it again.
      reloadedInFlight = true;
      return [
        {
          ...message,
          status: "unconfirmed" as const,
          reason: "ambiguous" as const,
          updatedAt: loadedAtIso,
        },
      ];
    }),
  );

  const lock = yield* Semaphore.make(1);
  const signals = yield* PubSub.unbounded<void>();
  const wakeups = yield* Queue.sliding<void>(1);
  const pendingSlugs = new Set<string>();
  const inFlightRequests = new Map<
    string,
    Deferred.Deferred<PluginRunSendResult, PluginCardError>
  >();

  const persist = (next: ReadonlyArray<PersistedMessage>) =>
    provide(
      writeFileStringAtomically({
        filePath: options.statePath,
        contents: JSON.stringify({ v: 1, messages: next }),
      }),
    ).pipe(
      Effect.mapError(
        (cause) => new PluginCardError({ reason: "unavailable", detail: cause.message, cause }),
      ),
    );

  // Callers hold `lock`. A strict commit is undone when it cannot be persisted.
  const commit = Effect.fnUntraced(function* (
    next: ReadonlyArray<PersistedMessage>,
    mode: "strict" | "lenient",
  ) {
    const previous = messages;
    messages = retain(next);
    const written = yield* persist(messages).pipe(Effect.result);
    if (written._tag === "Failure") {
      if (mode === "strict") {
        messages = previous;
        return yield* written.failure;
      }
      yield* Effect.logWarning("SteeringQueue could not persist a transition", written.failure);
    }
    yield* PubSub.publish(signals, undefined);
  });

  const patch = (id: string, change: (message: PersistedMessage) => PersistedMessage) =>
    messages.map((message) => (message.id === id ? change(message) : message));

  const transition = (
    id: string,
    change: (message: PersistedMessage, at: string) => PersistedMessage,
  ) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const at = yield* nowIso;
        yield* commit(
          patch(id, (message) => ({ ...change(message, at), updatedAt: at })),
          "lenient",
        );
      }),
    );

  const wake = (slug: string) =>
    Effect.sync(() => {
      pendingSlugs.add(slug);
      Queue.offerUnsafe(wakeups, undefined);
    });

  const lookupPair = (dp: string, slug: string) =>
    Effect.gen(function* () {
      const read = yield* provide(
        runDpJson(dp, ["pair", "status", slug, "--json"], decodePairStatus),
      );
      switch (read.kind) {
        case "ok": {
          const record = read.value.find((candidate) => candidate.slug === slug);
          return record === undefined
            ? ({ kind: "not-found", detail: null } satisfies PairLookup)
            : ({ kind: "ok", record } satisfies PairLookup);
        }
        case "missing":
          return { kind: "unavailable", reason: "dp-missing", detail: null } satisfies PairLookup;
        case "incompatible":
          return {
            kind: "unavailable",
            reason: "dp-incompatible",
            detail: read.detail,
          } satisfies PairLookup;
        case "failed":
          // Exit 2 is dp's not-found exit for pair verbs.
          return read.exitCode === 2
            ? ({ kind: "not-found", detail: read.detail } satisfies PairLookup)
            : ({
                kind: "unavailable",
                reason: "dp-failed",
                detail: read.detail,
              } satisfies PairLookup);
      }
    }) as Effect.Effect<PairLookup>;

  const writeMessageFile = Effect.fnUntraced(
    function* (
      record: PairRecord,
      id: string,
      text: string,
      attachments: ReadonlyArray<PluginRunAttachment>,
    ) {
      const dir = path.resolve(record.dir, ".claude", "work", "rucode-messages", id);
      yield* fs.makeDirectory(dir, { recursive: true });
      const attachmentPaths: Array<string> = [];
      for (const [index, attachment] of attachments.entries()) {
        const file = path.join(dir, `${index + 1}-${safeFileName(attachment.fileName)}`);
        yield* fs.writeFile(file, attachment.bytes);
        attachmentPaths.push(file);
      }
      const messagePath = path.join(dir, "message.md");
      const listing =
        attachmentPaths.length === 0
          ? ""
          : `${text === "" ? "" : "\n\n"}Attachments:\n${attachmentPaths.map((file) => `- ${file}`).join("\n")}`;
      yield* fs.writeFileString(messagePath, `${text}${listing}\n`);
      return messagePath;
    },
    Effect.mapError(
      (cause) => new PluginCardError({ reason: "unavailable", detail: cause.message, cause }),
    ),
  );

  const enqueue = Effect.fnUntraced(function* (
    input: PluginRunSendInput,
    attachments: ReadonlyArray<PluginRunAttachment>,
  ) {
    const dp = yield* provide(locateDp);
    if (dp === null) return yield* refuse("dp-missing");
    const pair = yield* lookupPair(dp, input.slug);
    if (pair.kind === "not-found") return yield* refuse("run-not-found");
    if (pair.kind === "unavailable") {
      const reason =
        pair.reason === "dp-incompatible" || pair.reason === "dp-missing"
          ? pair.reason
          : "dp-failed";
      return yield* refuse(reason, pair.detail ?? undefined);
    }
    if (pair.record.state === "closed") return yield* refuse("run-closed");

    const id = SecureRandom.uuidV4Unsafe();
    const delivery = runMessageDelivery(input.text, attachments.length);
    const filePath =
      delivery.kind === "file"
        ? yield* writeMessageFile(pair.record, id, input.text, attachments)
        : null;
    const createdAt = yield* nowIso;
    const message: PersistedMessage = {
      id,
      slug: input.slug,
      to: input.to,
      text: input.text,
      sentText: delivery.kind === "file" ? `Read ${filePath}` : delivery.text,
      filePath,
      attachmentCount: attachments.length,
      status: "queued",
      reason: null,
      detail: null,
      targetSessionId: null,
      attempts: 0,
      createdAt,
      updatedAt: createdAt,
      deliveredAt: null,
      clientRequestId: input.clientRequestId,
      epoch: 1,
    };
    yield* lock.withPermits(1)(Effect.suspend(() => commit([...messages, message], "strict")));
    yield* wake(input.slug);
    return { message: toWire(message) } satisfies PluginRunSendResult;
  });

  const send = Effect.fn("SteeringQueue.send")(function* (input: PluginRunSendInput) {
    const attachments = input.attachments ?? [];
    const refusal = runMessageRefusal(
      input.text,
      attachments.map((attachment) => attachment.bytes.byteLength),
    );
    if (refusal !== null) return yield* refuse("message-refused", refusal);
    const claim = yield* Effect.sync(() => {
      const existing = messages.find(
        (message) => message.clientRequestId === input.clientRequestId,
      );
      if (existing !== undefined) return { kind: "existing", message: existing } as const;
      const pending = inFlightRequests.get(input.clientRequestId);
      if (pending !== undefined) return { kind: "joined", reply: pending } as const;
      const reply = Deferred.makeUnsafe<PluginRunSendResult, PluginCardError>();
      inFlightRequests.set(input.clientRequestId, reply);
      return { kind: "claimed", reply } as const;
    });
    if (claim.kind === "existing") return { message: toWire(claim.message) };
    if (claim.kind === "claimed") {
      // Forked so a client that disconnects mid-send cannot leave a twin request waiting forever.
      yield* enqueue(input, attachments).pipe(
        Effect.onExit((exit) =>
          Deferred.done(claim.reply, exit).pipe(
            Effect.andThen(Effect.sync(() => void inFlightRequests.delete(input.clientRequestId))),
          ),
        ),
        Effect.forkIn(scope),
      );
    }
    return yield* Deferred.await(claim.reply);
  });

  const findMessage = (ref: PluginRunMessageRef) =>
    messages.find((message) => message.id === ref.messageId && message.slug === ref.slug);

  const cancel = Effect.fn("SteeringQueue.cancel")(function* (ref: PluginRunMessageRef) {
    yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const message = findMessage(ref);
        if (message === undefined) return yield* refuse("message-not-found");
        if (message.status !== "queued" && message.status !== "stuck") {
          return yield* refuse("message-not-cancellable");
        }
        const at = yield* nowIso;
        yield* commit(
          patch(message.id, (current) => ({ ...current, status: "cancelled", updatedAt: at })),
          "strict",
        );
      }),
    );
    yield* wake(ref.slug);
  });

  const retry = Effect.fn("SteeringQueue.retry")(function* (ref: PluginRunMessageRef) {
    const retried = yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const message = findMessage(ref);
        if (message === undefined) return yield* refuse("message-not-found");
        if (
          message.status !== "failed" &&
          message.status !== "unconfirmed" &&
          message.status !== "stuck"
        ) {
          return yield* refuse("message-not-retryable");
        }
        const next: PersistedMessage = {
          ...message,
          status: "queued",
          reason: null,
          detail: null,
          epoch: message.epoch + 1,
          updatedAt: yield* nowIso,
        };
        yield* commit(
          patch(message.id, () => next),
          "strict",
        );
        return next;
      }),
    );
    yield* wake(ref.slug);
    return { message: toWire(retried) } satisfies PluginRunSendResult;
  });

  const waitWith = (id: string, reason: PluginRunMessageReason, detail: string | null) =>
    Effect.suspend(() => {
      const current = messages.find((message) => message.id === id);
      if (
        current?.status !== "queued" ||
        (current.reason === reason && current.detail === detail)
      ) {
        return Effect.void;
      }
      return transition(id, (message) => ({ ...message, reason, detail }));
    });

  const failWith = (id: string, reason: PluginRunMessageReason, detail: string | null) =>
    transition(id, (message) =>
      message.status === "queued" ? { ...message, status: "failed", reason, detail } : message,
    );

  const applyOutcome = (id: string, outcome: TabSendOutcome) =>
    transition(id, (message, at) => {
      switch (outcome.kind) {
        case "delivered":
          return { ...message, status: "delivered", reason: null, detail: null, deliveredAt: at };
        case "transient":
          return { ...message, status: "queued", reason: outcome.reason, detail: outcome.detail };
        case "stuck":
          return { ...message, status: "stuck", reason: "unsettled-send", detail: outcome.detail };
        case "unconfirmed":
          return { ...message, status: "unconfirmed", reason: "ambiguous", detail: outcome.detail };
        case "failed":
          return { ...message, status: "failed", reason: outcome.reason, detail: outcome.detail };
      }
    });

  const deliver = Effect.fnUntraced(function* (
    dp: string,
    head: PersistedMessage,
    sessionId: string,
  ) {
    const marked = yield* lock
      .withPermits(1)(
        Effect.gen(function* () {
          const current = messages.find((message) => message.id === head.id);
          if (current?.status !== "queued") return null;
          const sending: PersistedMessage = {
            ...current,
            status: "sending",
            targetSessionId: sessionId,
            attempts: current.attempts + 1,
            updatedAt: yield* nowIso,
          };
          // Persisted before dp runs, so a crash mid-send reloads as unconfirmed instead of resending.
          yield* commit(
            patch(current.id, () => sending),
            "strict",
          );
          return sending;
        }),
      )
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("SteeringQueue could not record a send attempt", error).pipe(
            Effect.as(null),
          ),
        ),
      );
    if (marked === null) return;
    const outcome = yield* runner
      .run({
        command: dp,
        args: tabSendArgs({
          sessionId,
          text: marked.sentText ?? marked.text,
          key: `rucode:${marked.id}:${sessionId}:${marked.epoch}`,
        }),
        cwd: home,
        env: dpEnv,
        timeout: TAB_SEND_TIMEOUT,
        timeoutBehavior: "timedOutResult",
      })
      .pipe(
        Effect.map((output) =>
          classifyTabSend({
            stdout: output.stdout,
            stderr: output.stderr,
            exitCode: output.code,
            timedOut: output.timedOut,
          }),
        ),
        Effect.catch((error): Effect.Effect<TabSendOutcome> =>
          // Only a failed spawn proves dp never ran; any later error may follow a typed send.
          Effect.succeed(
            error._tag === "ProcessSpawnError"
              ? { kind: "failed", reason: "dp-failed", detail: error.message }
              : { kind: "unconfirmed", detail: error.message },
          ),
        ),
      );
    yield* applyOutcome(marked.id, outcome);
  });

  const attemptRun = Effect.fnUntraced(function* (slug: string) {
    const queuedHead = (role: PluginRunRole) => {
      const head = laneHead(messages, slug, role);
      return head?.status === "queued" ? head : undefined;
    };
    if (ROLES.every((role) => queuedHead(role) === undefined)) return;
    const dp = yield* provide(locateDp);
    const pair: PairLookup =
      dp === null
        ? { kind: "unavailable", reason: "dp-missing", detail: null }
        : yield* lookupPair(dp, slug);
    // Each message is tried at most once per pass; a lane moves on only once its head has left
    // the queue, so a waiting head holds the messages behind it.
    const attempted = new Set<string>();
    for (const role of ROLES) {
      let head = queuedHead(role);
      while (head !== undefined && !attempted.has(head.id)) {
        attempted.add(head.id);
        yield* attemptHead(dp, pair, head);
        head = queuedHead(role);
      }
    }
  });

  const attemptHead = Effect.fnUntraced(function* (
    dp: string | null,
    pair: PairLookup,
    head: PersistedMessage,
  ) {
    if (pair.kind === "unavailable") return yield* waitWith(head.id, pair.reason, pair.detail);
    if (pair.kind === "not-found") return yield* failWith(head.id, "target-missing", pair.detail);
    if (pair.record.state === "closed") return yield* failWith(head.id, "run-closed", null);
    const sessionId = pair.record.roles[head.to].sessionId;
    if (sessionId === null || dp === null) return yield* waitWith(head.id, "role-unbound", null);
    yield* deliver(dp, head, sessionId);
  });

  const hasQueued = () => messages.some((message) => message.status === "queued");

  const worker = Effect.gen(function* () {
    while (true) {
      if (hasQueued()) {
        const woken = yield* Queue.take(wakeups).pipe(
          Effect.as(true),
          Effect.timeoutOrElse({ duration: RETRY_WAKE, orElse: () => Effect.succeed(false) }),
        );
        if (!woken) {
          for (const message of messages) {
            if (message.status === "queued") pendingSlugs.add(message.slug);
          }
        }
      } else {
        yield* Queue.take(wakeups);
      }
      const slugs = [...pendingSlugs];
      pendingSlugs.clear();
      for (const slug of slugs) {
        yield* attemptRun(slug).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("SteeringQueue delivery attempt failed", cause),
          ),
        );
      }
    }
  });

  if (reloadedInFlight) {
    yield* persist(messages).pipe(
      Effect.catch((error) =>
        Effect.logWarning("SteeringQueue could not persist reloaded sends", error),
      ),
    );
  }
  for (const message of messages) {
    if (message.status === "queued") pendingSlugs.add(message.slug);
  }
  if (pendingSlugs.size > 0) Queue.offerUnsafe(wakeups, undefined);
  yield* worker.pipe(Effect.forkIn(scope, { startImmediately: true }));

  return {
    send,
    cancel,
    retry,
    messagesFor: (slug: string) =>
      Effect.sync(() =>
        messages.filter((message) => message.slug === slug).map((message) => toWire(message)),
      ),
    changes: Stream.fromPubSub(signals),
    nudge: wake,
  } satisfies SteeringQueue;
});
