import {
  isOrchestrationV2WorkActive,
  OrchestrationV2CommandOutputError,
  type OrchestrationV2CommandOutputFrame,
  OrchestrationV2CommandProgress,
  type OrchestrationV2CommandProgressFrame,
  type OrchestrationV2SubscribeCommandOutputInput,
  type OrchestrationV2TurnItem,
  type RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import {
  appendTerminalOutputScreen,
  EMPTY_TERMINAL_OUTPUT_SCREEN,
  formatTerminalOutput,
  normalizeTerminalOutput,
  type TerminalOutputScreenState,
  TERMINAL_OUTPUT_TAIL_CHARS,
  terminalOutputResumeText,
} from "@t3tools/shared/terminalOutput";
import { commandItemOutput } from "@t3tools/shared/commandOutput";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as HistoryReads from "../diagnostics/HistoryReads.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { commandOutputProgress } from "./commandOutputProgress.ts";

/** Output bypasses orchestration events; expanded rows receive tails, coalesced appends, then persisted output. */

/** Fastest a thread's progress subscriber re-reads its commands' tails. */
const COMMAND_PROGRESS_FRAME_INTERVAL_MS = 250;
/** Fastest a subscriber receives frames while output flows. */
const COMMAND_OUTPUT_FRAME_INTERVAL_MS = 100;
/** After a subscriber falls behind and is sent the whole tail, it waits this long. */
const COMMAND_OUTPUT_REPLACE_INTERVAL_MS = 500;
/** Raw text a subscriber may accumulate before it is sent the tail instead. */
const COMMAND_OUTPUT_MAX_APPEND_CHARS = 16 * 1024;
/** Evict the least recently written command beyond this limit. */
const MAX_LIVE_COMMANDS = 64;
/** Retain finished tails for settlements that omit output. */
const MAX_FINISHED_COMMANDS = 16;
const MAX_FINAL_SOURCE_CHARS = TERMINAL_OUTPUT_TAIL_CHARS * 4;

interface Subscriber {
  pendingAppend: string;
  needsReplace: boolean;
  /** `needsReplace` was caused by the subscriber falling behind. */
  overflowed: boolean;
  readonly wake: Queue.Queue<void>;
}

export type CommandOutputTarget = OrchestrationV2SubscribeCommandOutputInput;

export interface CommandOutputHubShape {
  readonly append: (
    input: CommandOutputTarget & { readonly chunk: string; readonly replace?: boolean | undefined },
  ) => Effect.Effect<void>;
  /** Retains the tail briefly for settlements without output; otherwise rows use persisted output. */
  readonly finish: (input: CommandOutputTarget) => Effect.Effect<void>;
  /** Running command rows store output at most once, so reads of a row take the live tail. */
  readonly withLiveOutput: (
    item: OrchestrationV2TurnItem,
  ) => Effect.Effect<OrchestrationV2TurnItem>;
  readonly subscribe: (
    input: CommandOutputTarget,
  ) => Stream.Stream<OrchestrationV2CommandOutputFrame, OrchestrationV2CommandOutputError>;
  /** Counts the thread's running commands print, read from live tails or stored snapshots. */
  readonly subscribeProgress: (
    threadId: ThreadId,
  ) => Stream.Stream<OrchestrationV2CommandProgressFrame>;
}

export class CommandOutputHub extends Context.Service<CommandOutputHub, CommandOutputHubShape>()(
  "t3/orchestration-v2/CommandOutputHub",
) {}

const sameProgress = Schema.toEquivalence(Schema.Array(OrchestrationV2CommandProgress));
const isCommandOutputError = Schema.is(OrchestrationV2CommandOutputError);

function threadKeyPrefix(threadId: ThreadId): string {
  return `${threadId}\u0000`;
}

function commandKeyThreadId(key: string): ThreadId {
  return ThreadId.make(key.slice(0, key.indexOf("\u0000")));
}

function commandKey(target: CommandOutputTarget): string {
  return `${threadKeyPrefix(target.threadId)}${target.itemId}`;
}

function persistedCommandOutput(output: string | undefined): {
  readonly text: string;
  readonly truncated: boolean;
} {
  if (output === undefined) return { text: "", truncated: false };
  let source = output;
  if (output.length > MAX_FINAL_SOURCE_CHARS) {
    // Cut at a newline to avoid splitting escape sequences.
    source = output.slice(output.length - MAX_FINAL_SOURCE_CHARS);
    const newline = source.indexOf("\n");
    if (newline !== -1 && source.length - (newline + 1) >= TERMINAL_OUTPUT_TAIL_CHARS) {
      source = source.slice(newline + 1);
    }
  }
  const normalized = normalizeTerminalOutput(source);
  return {
    text: normalized.text,
    truncated: normalized.truncated || source.length !== output.length,
  };
}

function setBounded<V>(
  map: Map<string, V>,
  key: string,
  value: V,
  max: number,
  onEvict?: (key: string) => void,
): void {
  map.delete(key);
  map.set(key, value);
  if (map.size <= max) return;
  const oldest = map.keys().next().value!;
  map.delete(oldest);
  onEvict?.(oldest);
}

export const make = Effect.gen(function* () {
  const observeRead = yield* HistoryReads.HistoryReads;
  const eventSink = yield* EventSink.EventSinkV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const tails = new Map<string, TerminalOutputScreenState>();
  const finished = new Map<string, TerminalOutputScreenState>();
  const subscribers = new Map<string, Set<Subscriber>>();
  const progressSubscribers = new Map<ThreadId, Set<Queue.Queue<void>>>();

  const wakeProgress = (threadId: ThreadId) =>
    Effect.forEach(
      progressSubscribers.get(threadId) ?? [],
      (wake) => Queue.offer(wake, undefined),
      {
        discard: true,
      },
    );

  const threadProgress = (
    threadId: ThreadId,
    snapshots: ReadonlyMap<string, OrchestrationV2CommandProgress>,
    rolledBackItems: ReadonlySet<string>,
  ): Array<OrchestrationV2CommandProgress> => {
    const prefix = threadKeyPrefix(threadId);
    const items = new Map(snapshots);
    for (const [key, tail] of tails) {
      if (!key.startsWith(prefix)) continue;
      const itemId = TurnItemId.make(key.slice(prefix.length));
      if (rolledBackItems.has(itemId)) continue;
      const progress = commandOutputProgress(formatTerminalOutput(tail).text);
      if (progress) {
        items.set(itemId, { itemId, ...progress });
      }
    }
    // Appends reorder `tails`, so sort to keep unchanged counts from looking like a new frame.
    return [...items.values()].toSorted((left, right) => left.itemId.localeCompare(right.itemId));
  };

  const wakeAll = (key: string, chunk: string, replace = false) =>
    Effect.forEach(
      subscribers.get(key) ?? [],
      (subscriber) => {
        if (replace) {
          subscriber.needsReplace = true;
          subscriber.overflowed = false;
          subscriber.pendingAppend = "";
        } else if (!subscriber.needsReplace) {
          subscriber.pendingAppend += chunk;
          if (subscriber.pendingAppend.length > COMMAND_OUTPUT_MAX_APPEND_CHARS) {
            subscriber.needsReplace = true;
            subscriber.overflowed = true;
            subscriber.pendingAppend = "";
          }
        }
        return Queue.offer(subscriber.wake, undefined);
      },
      { discard: true },
    );

  const append: CommandOutputHubShape["append"] = ({ chunk, replace, ...target }) =>
    Effect.suspend(() => {
      if (chunk.length === 0) return Effect.void;
      const key = commandKey(target);
      const tail = appendTerminalOutputScreen(
        replace === true
          ? EMPTY_TERMINAL_OUTPUT_SCREEN
          : (tails.get(key) ?? EMPTY_TERMINAL_OUTPUT_SCREEN),
        chunk,
      );
      let evictedThreadId: ThreadId | undefined;
      setBounded(tails, key, tail, MAX_LIVE_COMMANDS, (oldest) => {
        evictedThreadId = commandKeyThreadId(oldest);
        // Eviction invalidates viewers' state; resync on their next frame.
        for (const subscriber of subscribers.get(oldest) ?? []) {
          subscriber.needsReplace = true;
          subscriber.pendingAppend = "";
        }
      });
      return wakeAll(key, chunk, replace === true).pipe(
        Effect.andThen(wakeProgress(target.threadId)),
        Effect.andThen(
          evictedThreadId === undefined || evictedThreadId === target.threadId
            ? Effect.void
            : wakeProgress(evictedThreadId),
        ),
      );
    });

  const finish: CommandOutputHubShape["finish"] = (target) =>
    Effect.suspend(() => {
      const key = commandKey(target);
      const tail = tails.get(key);
      if (tail === undefined) return Effect.void;
      tails.delete(key);
      setBounded(finished, key, tail, MAX_FINISHED_COMMANDS);
      return wakeProgress(target.threadId);
    });

  const subscribeProgress: CommandOutputHubShape["subscribeProgress"] = (threadId) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const wake = yield* Queue.sliding<void>(1);
        const threadSubscribers = progressSubscribers.get(threadId) ?? new Set<Queue.Queue<void>>();
        threadSubscribers.add(wake);
        progressSubscribers.set(threadId, threadSubscribers);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            threadSubscribers.delete(wake);
            if (
              threadSubscribers.size === 0 &&
              progressSubscribers.get(threadId) === threadSubscribers
            ) {
              progressSubscribers.delete(threadId);
            }
          }),
        );
        const snapshots = new Map<string, OrchestrationV2CommandProgress>();
        const commandLabels = new Map<string, string>();
        const rolledBackRuns = new Set<RunId>();
        const rolledBackItems = new Set<string>();
        const itemRuns = new Map<string, RunId>();
        const observe = (item: OrchestrationV2TurnItem) => {
          if (item.type !== "command_execution") return;
          if (item.status === "running") {
            setBounded(
              commandLabels,
              item.id,
              item.input.trim().replace(/\s+/g, " ").slice(0, 120),
              MAX_LIVE_COMMANDS,
            );
          } else {
            commandLabels.delete(item.id);
          }
          if (item.runId !== null && rolledBackRuns.has(item.runId)) {
            rolledBackItems.add(item.id);
            snapshots.delete(item.id);
            itemRuns.delete(item.id);
            return;
          }
          if (item.runId !== null && isOrchestrationV2WorkActive(item.status)) {
            itemRuns.set(item.id, item.runId);
          } else {
            itemRuns.delete(item.id);
          }
          const output = commandItemOutput(item);
          const progress =
            isOrchestrationV2WorkActive(item.status) && output !== undefined
              ? commandOutputProgress(persistedCommandOutput(output).text)
              : null;
          if (progress)
            setBounded(snapshots, item.id, { itemId: item.id, ...progress }, MAX_LIVE_COMMANDS);
          else snapshots.delete(item.id);
        };
        const fromSequence = yield* eventSink.latestSequence({ threadId }).pipe(Effect.orDie);
        const { turnItems, runs } = yield* projections
          .getThreadRecords(threadId, ["turnItems", "runs"], {
            runStatuses: ["rolled_back"],
            turnItemTypes: ["command_execution"],
            turnItemStatuses: ["pending", "running", "waiting"],
          })
          .pipe(Effect.orDie);
        for (const run of runs) if (run.status === "rolled_back") rolledBackRuns.add(run.id);
        for (const item of turnItems) observe(item);
        yield* Stream.merge(
          eventSink.stream({
            threadId,
            afterSequence: fromSequence,
            eventType: "turn-item.updated",
          }),
          eventSink.stream({ threadId, afterSequence: fromSequence, eventType: "run.updated" }),
        ).pipe(
          Stream.runForEach(({ event }) => {
            if (event.type === "turn-item.updated") {
              if (event.payload.type !== "command_execution") return Effect.void;
              return Effect.sync(() => observe(event.payload)).pipe(
                Effect.andThen(Queue.offer(wake, undefined)),
              );
            }
            if (event.type !== "run.updated" || event.payload.status !== "rolled_back") {
              return Effect.void;
            }
            return Effect.sync(() => {
              rolledBackRuns.add(event.payload.id);
              for (const [itemId, runId] of itemRuns) {
                if (runId !== event.payload.id) continue;
                rolledBackItems.add(itemId);
                snapshots.delete(itemId);
                itemRuns.delete(itemId);
              }
            }).pipe(Effect.andThen(Queue.offer(wake, undefined)));
          }),
          Effect.orDie,
          Effect.forkScoped,
        );
        yield* Queue.offer(wake, undefined);
        let sent: ReadonlyArray<OrchestrationV2CommandProgress> | undefined;
        let lastReadAt: number | undefined;
        const nextFrame = Effect.gen(function* () {
          while (true) {
            yield* Queue.take(wake);
            const now = yield* Clock.currentTimeMillis;
            if (lastReadAt !== undefined && now - lastReadAt < COMMAND_PROGRESS_FRAME_INTERVAL_MS) {
              yield* Effect.sleep(COMMAND_PROGRESS_FRAME_INTERVAL_MS - (now - lastReadAt));
            }
            lastReadAt = yield* Clock.currentTimeMillis;
            const items = threadProgress(threadId, snapshots, rolledBackItems).map((item) => {
              const commandLabel = commandLabels.get(item.itemId);
              return commandLabel ? { ...item, commandLabel } : item;
            });
            if (sent === undefined || !sameProgress(sent, items)) {
              sent = items;
              return { items } satisfies OrchestrationV2CommandProgressFrame;
            }
          }
        });
        return Stream.fromEffectRepeat(nextFrame);
      }),
    );

  const subscribe: CommandOutputHubShape["subscribe"] = (target) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const key = commandKey(target);
        const wake = yield* Queue.sliding<void>(1);
        const subscriber: Subscriber = {
          pendingAppend: "",
          needsReplace: true,
          overflowed: false,
          wake,
        };
        // Subscribe before reading to avoid losing intervening chunks.
        const keySubscribers = subscribers.get(key) ?? new Set<Subscriber>();
        keySubscribers.add(subscriber);
        subscribers.set(key, keySubscribers);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            keySubscribers.delete(subscriber);
            if (keySubscribers.size === 0 && subscribers.get(key) === keySubscribers) {
              subscribers.delete(key);
            }
          }),
        );

        // Persisted items provide settlement and final output; snapshot-only providers (ACP, Pi) also stream here.
        let snapshotOutput: string | undefined;
        let lost: Cause.Cause<unknown> | undefined;
        let settled: Extract<OrchestrationV2TurnItem, { type: "command_execution" }> | undefined;
        let streamObserved = false;
        const observe = (item: OrchestrationV2TurnItem | undefined, fromStream = false) =>
          Effect.suspend(() => {
            if (item === undefined || item.type !== "command_execution") return Effect.void;
            if (!isOrchestrationV2WorkActive(item.status)) {
              settled = item;
              if (fromStream) streamObserved = true;
            } else if (item.output !== undefined && item.output !== snapshotOutput) {
              snapshotOutput = item.output;
              if (fromStream) streamObserved = true;
            } else {
              return Effect.void;
            }
            subscriber.needsReplace = true;
            return Queue.offer(wake, undefined);
          });
        const fromSequence = yield* eventSink.latestSequence({ threadId: target.threadId });
        yield* eventSink
          .stream({
            threadId: target.threadId,
            afterSequence: fromSequence,
            eventType: "turn-item.updated",
          })
          .pipe(
            Stream.runForEach((stored) =>
              stored.event.type === "turn-item.updated" && stored.event.payload.id === target.itemId
                ? observe(stored.event.payload, true)
                : Effect.void,
            ),
            // A lost event stream cannot settle the row; end with an error.
            Effect.catchCause((cause) =>
              Effect.sync(() => {
                lost = cause;
              }).pipe(Effect.andThen(Queue.offer(wake, undefined))),
            ),
            Effect.forkScoped,
          );
        const item = yield* projections.getTurnItem(target);
        // Non-command rows would hold output subscriptions open forever.
        if (item === null || item.type !== "command_execution") {
          return yield* new OrchestrationV2CommandOutputError({
            threadId: target.threadId,
            message: "No such command.",
          });
        }
        const settledAtSubscribe = !streamObserved && !isOrchestrationV2WorkActive(item.status);
        if (!streamObserved) yield* observe(item);
        yield* Queue.offer(wake, undefined);

        let lastFrameAt: number | undefined;
        let throttle = COMMAND_OUTPUT_FRAME_INTERVAL_MS;
        const nextFrame = Effect.gen(function* (): Effect.fn.Return<
          OrchestrationV2CommandOutputFrame,
          OrchestrationV2CommandOutputError
        > {
          yield* Queue.take(wake);
          if (lost !== undefined) {
            return yield* new OrchestrationV2CommandOutputError({
              threadId: target.threadId,
              message: "Lost the thread's event stream.",
              cause: Cause.squash(lost),
            });
          }
          const now = yield* Clock.currentTimeMillis;
          if (lastFrameAt !== undefined && now - lastFrameAt < throttle) {
            yield* Effect.sleep(throttle - (now - lastFrameAt));
          }
          lastFrameAt = yield* Clock.currentTimeMillis;
          throttle = COMMAND_OUTPUT_FRAME_INTERVAL_MS;
          const tail = tails.get(key) ?? finished.get(key);
          if (settled !== undefined) {
            const output =
              settled.output === undefined && tail !== undefined
                ? formatTerminalOutput(tail)
                : persistedCommandOutput(commandItemOutput(settled));
            if (settledAtSubscribe) {
              observeRead?.("command", [{ ...settled, output: output.text }]);
            }
            return { kind: "replace", ...output, running: false };
          }
          if (subscriber.needsReplace || tail === undefined) {
            if (subscriber.overflowed) throttle = COMMAND_OUTPUT_REPLACE_INTERVAL_MS;
            subscriber.needsReplace = false;
            subscriber.overflowed = false;
            subscriber.pendingAppend = "";
            if (tail === undefined) {
              return { kind: "replace", ...persistedCommandOutput(snapshotOutput), running: true };
            }
            // Include terminal state so clients interpret later appends identically.
            return {
              kind: "replace",
              text: terminalOutputResumeText(tail),
              truncated: tail.truncated,
              running: true,
            };
          }
          const text = subscriber.pendingAppend;
          subscriber.pendingAppend = "";
          return { kind: "append", text, truncated: tail.truncated, running: true };
        });
        return Stream.fromEffectRepeat(nextFrame).pipe(
          Stream.filter((frame) => frame.kind !== "append" || frame.text.length > 0),
          Stream.takeUntil((frame) => !frame.running),
        );
      }).pipe(
        Effect.mapError((cause) =>
          isCommandOutputError(cause)
            ? cause
            : new OrchestrationV2CommandOutputError({
                threadId: target.threadId,
                message: "Failed to read command output.",
                cause,
              }),
        ),
      ),
    );

  const withLiveOutput: CommandOutputHubShape["withLiveOutput"] = (item) =>
    Effect.sync(() => {
      if (item.type !== "command_execution" || !isOrchestrationV2WorkActive(item.status)) {
        return item;
      }
      const key = commandKey({ threadId: item.threadId, itemId: item.id });
      const tail = tails.get(key) ?? finished.get(key);
      return tail === undefined ? item : { ...item, output: formatTerminalOutput(tail).text };
    });

  return CommandOutputHub.of({ append, finish, subscribe, subscribeProgress, withLiveOutput });
});

export const layer: Layer.Layer<
  CommandOutputHub,
  never,
  EventSink.EventSinkV2 | ProjectionStore.ProjectionStoreV2
> = Layer.effect(CommandOutputHub, make);
