import {
  isOrchestrationV2WorkActive,
  OrchestrationV2CommandOutputError,
  type OrchestrationV2CommandOutputFrame,
  type OrchestrationV2SubscribeCommandOutputInput,
  type OrchestrationV2TurnItem,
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

import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import {
  legacyWorkflowTranscriptId,
  workflowTranscriptPrefix,
} from "./workflowTranscriptIdentity.ts";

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

interface CommandTail {
  readonly screen: TerminalOutputScreenState;
  readonly sourceTaskId?: string | undefined;
  // Save only the immutable screen, never a chain of previous task records.
  readonly previous?: TerminalOutputScreenState | undefined;
}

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
    input: CommandOutputTarget & {
      readonly chunk: string;
      readonly replace?: boolean | undefined;
      readonly sourceTaskId?: string | undefined;
    },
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
}

export class CommandOutputHub extends Context.Service<CommandOutputHub, CommandOutputHubShape>()(
  "t3/orchestration-v2/CommandOutputHub",
) {}

const isCommandOutputError = Schema.is(OrchestrationV2CommandOutputError);

function commandKey(target: CommandOutputTarget): string {
  // Live output bypasses the event sink, which keeps an existing command's legacy ID.
  // The thread already scopes this key, so both forms can share one tail.
  const itemId = legacyWorkflowTranscriptId(target.threadId, target.itemId) ?? target.itemId;
  return `${target.threadId}\u0000${itemId}`;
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
  const eventSink = yield* EventSink.EventSinkV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const tails = new Map<string, CommandTail>();
  const finished = new Map<string, CommandTail>();
  const subscribers = new Map<string, Set<Subscriber>>();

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
      const { chunk, replace, sourceTaskId } = input;
      if (chunk.length === 0 && !replace) return Effect.void;
      const key = commandKey(input);
      const current = tails.get(key);
      if (sourceTaskId !== undefined && chunk.length === 0) {
        // A roster can correct the owner even after finish, but never clear a newer call.
        const entries = current ? tails : finished;
        const source = current ?? finished.get(key);
        if (source?.sourceTaskId !== sourceTaskId) return Effect.void;
        if (source.previous) entries.set(key, { screen: source.previous });
        else entries.delete(key);
        return wakeAll(key, "", true);
      }
      const screen = appendTerminalOutputScreen(
        replace ? EMPTY_TERMINAL_OUTPUT_SCREEN : (current?.screen ?? EMPTY_TERMINAL_OUTPUT_SCREEN),
        chunk,
      );
      const previous =
        sourceTaskId === undefined
          ? undefined
          : current?.sourceTaskId === sourceTaskId
            ? current.previous
            : current?.screen;
      if (!current) finished.delete(key);
      const tail = { screen, sourceTaskId, previous };
      setBounded(tails, key, tail, MAX_LIVE_COMMANDS, (oldest) => {
        // Eviction invalidates viewers' state; resync on their next frame.
        for (const subscriber of subscribers.get(oldest) ?? []) {
          subscriber.needsReplace = true;
          subscriber.pendingAppend = "";
        }
      });
      return wakeAll(key, chunk, replace === true);
    });

  const finish: CommandOutputHubShape["finish"] = (target) =>
    Effect.sync(() => {
      const key = commandKey(target);
      const tail = tails.get(key);
      if (tail === undefined) return;
      tails.delete(key);
      setBounded(finished, key, tail, MAX_FINISHED_COMMANDS);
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
        const observe = (item: OrchestrationV2TurnItem) =>
          Effect.suspend(() => {
            if (item.type !== "command_execution") return Effect.void;
            if (!isOrchestrationV2WorkActive(item.status)) {
              settled = item;
            } else if (item.output !== undefined && item.output !== snapshotOutput) {
              snapshotOutput = item.output;
            } else {
              return Effect.void;
            }
            subscriber.needsReplace = true;
            return Queue.offer(wake, undefined);
          });
        const fromSequence = yield* eventSink.latestSequence({ threadId: target.threadId });
        // Task rosters use the adapter ID. The sink may have scoped it or kept an older ID.
        // Take the cursor first so a settlement during either lookup is replayed below.
        let item = yield* projections.getTurnItem(target);
        if (item === null) {
          const legacy = legacyWorkflowTranscriptId(target.threadId, target.itemId);
          if ((legacy ?? target.itemId).startsWith("turn-item:provider:claudeAgent:native-item:")) {
            item = yield* projections.getTurnItem({
              threadId: target.threadId,
              itemId: TurnItemId.make(
                legacy ?? workflowTranscriptPrefix(target.threadId) + target.itemId,
              ),
            });
          }
        }
        // Non-command rows would hold output subscriptions open forever.
        if (item === null || item.type !== "command_execution") {
          return yield* new OrchestrationV2CommandOutputError({
            threadId: target.threadId,
            message: "No such command.",
          });
        }
        yield* observe(item);
        const itemId = item.id;
        yield* eventSink
          .stream({
            threadId: target.threadId,
            afterSequence: fromSequence,
            eventType: "turn-item.updated",
          })
          .pipe(
            Stream.runForEach((stored) =>
              stored.event.type === "turn-item.updated" && stored.event.payload.id === itemId
                ? observe(stored.event.payload)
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
          const tail = (tails.get(key) ?? finished.get(key))?.screen;
          if (settled !== undefined) {
            if (settled.output === undefined && tail !== undefined) {
              const formatted = formatTerminalOutput(tail);
              return {
                kind: "replace",
                text: formatted.text,
                truncated: formatted.truncated,
                running: false,
              };
            }
            return {
              kind: "replace",
              ...persistedCommandOutput(commandItemOutput(settled)),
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
      const tail = (tails.get(key) ?? finished.get(key))?.screen;
      return tail === undefined ? item : { ...item, output: formatTerminalOutput(tail).text };
    });

  return CommandOutputHub.of({ append, finish, subscribe, withLiveOutput });
});

export const layer: Layer.Layer<
  CommandOutputHub,
  never,
  EventSink.EventSinkV2 | ProjectionStore.ProjectionStoreV2
> = Layer.effect(CommandOutputHub, make);
