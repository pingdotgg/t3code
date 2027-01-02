import * as Deferred from "effect/Deferred";
import {
  isOrchestrationV2WorkActive,
  OrchestrationV2CommandOutputError,
  type OrchestrationV2CommandOutputFrame,
  type OrchestrationV2SubscribeCommandOutputInput,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  normalizeTerminalOutput,
  TERMINAL_OUTPUT_TAIL_CHARS,
  TerminalOutputBuffer,
} from "@t3tools/shared/terminalOutput";
import { commandItemOutput } from "@t3tools/shared/commandOutput";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type { FollowCommandOutput } from "@t3tools/provider-core/server/ProviderAdapter";

import * as HistoryReads from "../diagnostics/HistoryReads.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

/** Output bypasses orchestration events; expanded rows receive tails, coalesced appends, then persisted output. */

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

interface BackgroundOutput {
  readonly target: CommandOutputTarget;
  readonly follow: FollowCommandOutput;
  /** Set while a reader runs; completing it stops that reader. */
  unwatched: Deferred.Deferred<void> | undefined;
  /** The tail holds everything the last reader was given up to the output's end. */
  complete: boolean;
  ended: boolean;
}

export type CommandOutputTarget = OrchestrationV2SubscribeCommandOutputInput;

export interface CommandOutputHubShape {
  readonly append: (
    input: CommandOutputTarget & {
      readonly chunk: string;
      readonly replace?: boolean | undefined;
      readonly snapshot?: (() => string) | undefined;
    },
  ) => Effect.Effect<void>;
  /** Retains the tail briefly for settlements without output; otherwise rows use persisted output. */
  readonly finish: (input: CommandOutputTarget) => Effect.Effect<void>;
  /** Keeps a command live past its settled row; `follow` runs only while someone views it. */
  readonly hold: (
    input: CommandOutputTarget & { readonly follow: FollowCommandOutput },
  ) => Effect.Effect<void>;
  /** Ends a hold and sends viewers the final output; without a hold it does nothing. */
  readonly release: (input: CommandOutputTarget) => Effect.Effect<void>;
  /** Running command rows store output at most once, so reads of a row take the live tail. */
  readonly withLiveOutput: (
    item: OrchestrationV2TurnItem,
  ) => Effect.Effect<OrchestrationV2TurnItem>;
  readonly subscribe: (
    input: CommandOutputTarget,
  ) => Stream.Stream<OrchestrationV2CommandOutputFrame, OrchestrationV2CommandOutputError>;
}

export class CommandOutputHub extends Context.Service<CommandOutputHub, CommandOutputHubShape>()(
  "t3/orchestration-v2/CommandOutputHub",
) {}

const isCommandOutputError = Schema.is(OrchestrationV2CommandOutputError);

function commandKey(target: CommandOutputTarget): string {
  return `${target.threadId}\u0000${target.itemId}`;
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
  const tails = new Map<string, TerminalOutputBuffer>();
  const finished = new Map<string, TerminalOutputBuffer>();
  const subscribers = new Map<string, Set<Subscriber>>();
  const scope = yield* Effect.scope;
  const backgrounds = new Map<string, BackgroundOutput>();
  /** Tails of released commands, whose rows persisted only the launch message. */
  const backgroundTails = new WeakSet<TerminalOutputBuffer>();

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

  const append: CommandOutputHubShape["append"] = (input) =>
    Effect.suspend(() => {
      if (input.chunk.length === 0 && !input.replace) return Effect.void;
      const key = commandKey(input);
      const previous = tails.get(key);
      const recover = !input.replace && previous === undefined ? input.snapshot : undefined;
      const replace = input.replace === true || recover !== undefined;
      const chunk = recover === undefined ? input.chunk : recover();
      const tail = replace || previous === undefined ? new TerminalOutputBuffer() : previous;
      tail.append(chunk);
      setBounded(tails, key, tail, MAX_LIVE_COMMANDS, (oldest) => {
        // Eviction invalidates viewers' state; resync on their next frame.
        for (const subscriber of subscribers.get(oldest) ?? []) {
          subscriber.needsReplace = true;
          subscriber.pendingAppend = "";
        }
      });
      return wakeAll(key, chunk, replace);
    });

  const finish: CommandOutputHubShape["finish"] = (target) =>
    Effect.sync(() => {
      const key = commandKey(target);
      const tail = tails.get(key);
      if (tail === undefined || backgrounds.has(key)) return;
      tails.delete(key);
      setBounded(finished, key, tail, MAX_FINISHED_COMMANDS);
    });

  const settleBackground = (key: string, background: BackgroundOutput) =>
    Effect.suspend(() => {
      backgrounds.delete(key);
      const tail = tails.get(key);
      // A tail nobody followed to the end would pass for the whole output.
      if (tail !== undefined && background.complete) backgroundTails.add(tail);
      else tails.delete(key);
      return finish(background.target).pipe(Effect.andThen(wakeAll(key, "", true)));
    });

  const startFollowing = (key: string) =>
    Effect.suspend(() => {
      const background = backgrounds.get(key);
      if (background === undefined || background.unwatched !== undefined || !subscribers.has(key)) {
        return Effect.void;
      }
      const unwatched = Deferred.makeUnsafe<void>();
      background.unwatched = unwatched;
      background.complete = false;
      let started = false;
      return background
        .follow((chunk) =>
          Effect.suspend(() => {
            if (background.unwatched !== unwatched) return Effect.void;
            // Every reader starts over, so its first chunk replaces what an earlier one left.
            const replace = !started;
            started = true;
            return append({ ...background.target, chunk, replace });
          }),
        )
        .pipe(
          Effect.exit,
          Effect.andThen(
            Effect.suspend(() => {
              if (background.unwatched !== unwatched) return Effect.void;
              background.unwatched = undefined;
              background.complete = started;
              return background.ended ? settleBackground(key, background) : Effect.void;
            }),
          ),
          Effect.raceFirst(Deferred.await(unwatched)),
          Effect.forkIn(scope),
          Effect.asVoid,
        );
    });

  const stopFollowing = (key: string) =>
    Effect.suspend(() => {
      const background = backgrounds.get(key);
      const unwatched = background?.unwatched;
      if (background === undefined || unwatched === undefined) return Effect.void;
      background.unwatched = undefined;
      tails.delete(key);
      return Deferred.succeed(unwatched, undefined).pipe(
        Effect.andThen(background.ended ? settleBackground(key, background) : Effect.void),
      );
    });

  const hold: CommandOutputHubShape["hold"] = ({ follow, ...target }) =>
    Effect.suspend(() => {
      const key = commandKey(target);
      backgrounds.set(key, {
        target,
        follow,
        unwatched: undefined,
        complete: false,
        ended: false,
      });
      return startFollowing(key);
    });

  const release: CommandOutputHubShape["release"] = (target) =>
    Effect.suspend(() => {
      const key = commandKey(target);
      const background = backgrounds.get(key);
      if (background === undefined) return Effect.void;
      background.ended = true;
      // A running reader settles the command after its last read.
      return background.unwatched === undefined ? settleBackground(key, background) : Effect.void;
    });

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
          Effect.suspend(() => {
            keySubscribers.delete(subscriber);
            if (keySubscribers.size > 0 || subscribers.get(key) !== keySubscribers) {
              return Effect.void;
            }
            subscribers.delete(key);
            return stopFollowing(key);
          }),
        );
        yield* startFollowing(key);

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
        const ready = yield* Deferred.make<void>();
        yield* eventSink
          .stream({
            threadId: target.threadId,
            liveOnly: Deferred.succeed(ready, undefined).pipe(Effect.asVoid),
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
            Effect.ensuring(Deferred.succeed(ready, undefined)),
            Effect.forkScoped,
          );
        yield* Deferred.await(ready);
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
          if (settled !== undefined && !backgrounds.has(key)) {
            const output =
              tail !== undefined && (settled.output === undefined || backgroundTails.has(tail))
                ? { text: tail.read().text, truncated: tail.truncated }
                : persistedCommandOutput(commandItemOutput(settled));
            if (settledAtSubscribe) {
              observeRead?.("command", [{ ...settled, output: output.text }]);
            }
            return {
              kind: "replace",
              ...output,
              ...(settled.savedOutputPath !== undefined
                ? { savedOutputPath: settled.savedOutputPath }
                : {}),
              running: false,
            };
          }
          if (subscriber.needsReplace || tail === undefined) {
            if (subscriber.overflowed) throttle = COMMAND_OUTPUT_REPLACE_INTERVAL_MS;
            subscriber.needsReplace = false;
            subscriber.overflowed = false;
            subscriber.pendingAppend = "";
            if (tail === undefined) {
              return { kind: "replace", ...persistedCommandOutput(snapshotOutput), running: true };
            }
            const { text, pending, truncated } = tail.read();
            // The next append may finish a pending escape.
            return {
              kind: "replace",
              text: text + pending,
              truncated,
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
      return tail === undefined ? item : { ...item, output: tail.read().text };
    });

  return CommandOutputHub.of({ append, finish, hold, release, subscribe, withLiveOutput });
});

export const layer: Layer.Layer<
  CommandOutputHub,
  never,
  EventSink.EventSinkV2 | ProjectionStore.ProjectionStoreV2
> = Layer.effect(CommandOutputHub, make);
