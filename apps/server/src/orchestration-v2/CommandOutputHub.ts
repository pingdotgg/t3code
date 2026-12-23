import {
  isOrchestrationV2WorkActive,
  OrchestrationV2CommandOutputError,
  type OrchestrationV2CommandOutputFrame,
  type OrchestrationV2SubscribeCommandOutputInput,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  type CommandProgressSample,
  type CompiledCommandProgressHint,
  type Osc94Progress,
  parseCommandProgress,
  scanOsc94Progress,
} from "@t3tools/shared/commandProgress";
import {
  appendTerminalOutputScreen,
  EMPTY_TERMINAL_OUTPUT_SCREEN,
  formatTerminalOutput,
  normalizeTerminalOutput,
  terminalOutputPlainText,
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
/** Progress subscribers are parsed for at most once per interval. */
const COMMAND_PROGRESS_FRAME_INTERVAL_MS = 1000;
/** A shorter observation gives a time-left estimate that jumps around. */
const COMMAND_PROGRESS_MIN_ETA_WINDOW_MS = 5000;
/** Output this long with no new OSC 9;4 report means the tool that sent it is done. */
const COMMAND_PROGRESS_OSC94_STALE_MS = 30_000;
/** Longer than any OSC 9;4 report, so one split across chunks is found. */
const OSC94_CARRY_CHARS = 16;
/** Agents hint a few commands each; kept apart so busy output cannot evict a quiet one's hint. */
const MAX_HINTED_COMMANDS = 256;

interface Subscriber {
  /** Receives parsed progress only, never output text. */
  readonly progressOnly: boolean;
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
  /** An agent's description of the command's output; undefined clears it. Never persisted. */
  readonly setProgressHint: (
    input: CommandOutputTarget & { readonly hint: CompiledCommandProgressHint | undefined },
  ) => Effect.Effect<void>;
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
  const tails = new Map<string, TerminalOutputScreenState>();
  const finished = new Map<string, TerminalOutputScreenState>();
  const subscribers = new Map<string, Set<Subscriber>>();
  /** Never persisted; parsed lazily for progress subscribers, once per tail. */
  const progress = new Map<
    string,
    {
      /** Absent until the command prints, so a hint alone never reads as quiet output. */
      lastOutputAt?: number | undefined;
      osc94?: Osc94Progress | undefined;
      osc94At?: number | undefined;
      oscCarry?: string | undefined;
      parsedTail?: TerminalOutputScreenState;
      sample?: CommandProgressSample;
      /** Where the current climb of `fraction` began; a drop or a new source starts another. */
      climb?:
        | {
            readonly at: number;
            readonly fraction?: number;
            readonly current?: number;
            readonly recognizer?: string;
          }
        | undefined;
      lastFraction?: number | undefined;
      lastCurrent?: number | undefined;
      etaSeconds?: number | undefined;
      rate?: number | undefined;
    }
  >();
  const hints = new Map<string, CompiledCommandProgressHint>();
  /** For providers that never append: the snapshot last fed, and the screen built from it. */
  const snapshotFed = new Map<string, string>();
  // Only progress reads these; output subscribers follow the snapshots themselves.
  const snapshotTails = new Map<string, TerminalOutputScreenState>();
  const progressTail = (key: string) =>
    tails.get(key) ?? snapshotTails.get(key) ?? finished.get(key);

  const progressOf = (key: string, now: number) => {
    const entry = progress.get(key);
    if (entry === undefined) return undefined;
    const tail = progressTail(key);
    if (tail !== undefined && tail !== entry.parsedTail) {
      // The whole tail, so counts collected across a run (failures, resources, layers) miss no
      // line between two parses; recognizers still read only its end.
      const screen = terminalOutputPlainText(formatTerminalOutput(tail).text);
      const osc94Fresh =
        entry.osc94At !== undefined &&
        (entry.lastOutputAt ?? now) - entry.osc94At < COMMAND_PROGRESS_OSC94_STALE_MS;
      entry.sample = parseCommandProgress(
        screen,
        entry.sample,
        osc94Fresh ? entry.osc94 : undefined,
        hints.get(key),
      );
      entry.parsedTail = tail;
      const { fraction, current, unit, recognizer } = entry.sample.progress ?? {};
      const climb = entry.climb;
      const at = entry.lastOutputAt ?? now;
      entry.etaSeconds = undefined;
      entry.rate = undefined;
      // A count with no total still climbs, for its rate. A climb that began before the tool
      // printed a count (rsync's `0B 0%`) has no rate base.
      if (
        (fraction === undefined && current === undefined) ||
        climb === undefined ||
        recognizer !== climb.recognizer ||
        (fraction !== undefined && fraction < (entry.lastFraction ?? 0)) ||
        (current !== undefined && current < (entry.lastCurrent ?? 0)) ||
        (climb.current === undefined && current !== undefined) ||
        (climb.fraction === undefined && fraction !== undefined)
      ) {
        entry.climb =
          fraction === undefined && current === undefined
            ? undefined
            : {
                at,
                ...(fraction === undefined ? {} : { fraction }),
                ...(current === undefined ? {} : { current }),
                ...(recognizer === undefined ? {} : { recognizer }),
              };
      } else if (at - climb.at >= COMMAND_PROGRESS_MIN_ETA_WINDOW_MS) {
        // Steps vary too much in length for a rate or an estimate to mean anything.
        if (
          unit !== "steps" &&
          fraction !== undefined &&
          climb.fraction !== undefined &&
          fraction > climb.fraction &&
          fraction < 1
        ) {
          entry.etaSeconds = Math.round(
            ((1 - fraction) * (at - climb.at)) / (fraction - climb.fraction) / 1000,
          );
        }
        if (current !== undefined && climb.current !== undefined && unit !== "steps") {
          entry.rate = ((current - climb.current) * 1000) / (at - climb.at);
        }
      }
      entry.lastFraction = fraction;
      entry.lastCurrent = current;
    }
    return {
      ...entry.sample?.progress,
      ...(entry.etaSeconds === undefined ? {} : { etaSeconds: entry.etaSeconds }),
      ...(entry.rate === undefined ? {} : { rate: entry.rate }),
      ...(entry.lastOutputAt === undefined
        ? {}
        : { quietMs: Math.max(0, now - entry.lastOutputAt) }),
    };
  };

  const wakeAll = (key: string, chunk: string, replace = false) =>
    Effect.forEach(
      subscribers.get(key) ?? [],
      (subscriber) => {
        if (subscriber.progressOnly) {
          // Progress reads the shared tail; nothing accumulates per subscriber.
        } else if (replace) {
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

  const noteOutput = (
    key: string,
    chunk: string,
    now: number,
    restart: boolean,
    resetParser: boolean,
  ) => {
    const entry = progress.get(key);
    const carry = restart ? "" : (entry?.oscCarry ?? "");
    const osc94 = scanOsc94Progress(chunk, carry);
    const osc = {
      oscCarry:
        chunk.length >= OSC94_CARRY_CHARS
          ? chunk.slice(-OSC94_CARRY_CHARS)
          : (carry + chunk).slice(-OSC94_CARRY_CHARS),
      ...(osc94 === undefined ? {} : { osc94, osc94At: now }),
    };
    setBounded(
      progress,
      key,
      entry === undefined
        ? { lastOutputAt: now, ...osc }
        : Object.assign(entry, {
            lastOutputAt: now,
            ...osc,
            ...(resetParser ? { sample: undefined } : {}),
          }),
      MAX_LIVE_COMMANDS,
    );
  };

  const wakeProgress = (key: string) =>
    Effect.forEach(
      subscribers.get(key) ?? [],
      (subscriber) =>
        subscriber.progressOnly ? Queue.offer(subscriber.wake, undefined) : Effect.void,
      { discard: true },
    );

  const append: CommandOutputHubShape["append"] = ({ chunk, replace, ...target }) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) => {
      if (chunk.length === 0) return Effect.void;
      const key = commandKey(target);
      // A backgrounded Claude command settles its row first and keeps writing afterwards.
      const live = tails.get(key);
      const tail = appendTerminalOutputScreen(
        replace === true
          ? EMPTY_TERMINAL_OUTPUT_SCREEN
          : (live ?? finished.get(key) ?? EMPTY_TERMINAL_OUTPUT_SCREEN),
        chunk,
      );
      // The live tail supersedes the settled snapshot; an evicted tail must not fall back to it.
      if (live === undefined) finished.delete(key);
      noteOutput(key, chunk, now, replace === true, replace === true);
      setBounded(tails, key, tail, MAX_LIVE_COMMANDS, (oldest) => {
        // Eviction invalidates viewers' state; resync on their next frame.
        for (const subscriber of subscribers.get(oldest) ?? []) {
          subscriber.needsReplace = true;
          subscriber.pendingAppend = "";
        }
      });
      return wakeAll(key, chunk, replace === true);
    });

  const setProgressHint: CommandOutputHubShape["setProgressHint"] = ({ hint, ...target }) =>
    Effect.suspend(() => {
      const key = commandKey(target);
      if (hint === undefined) {
        if (!hints.delete(key)) return Effect.void;
      } else {
        setBounded(hints, key, hint, MAX_HINTED_COMMANDS);
      }
      // Reparse with the new hint, keeping what the run printed once; the estimate restarts, and a
      // generic match seen once must still wait for new output to confirm it.
      const entry = progress.get(key);
      if (entry !== undefined) {
        const remembered = entry.sample?.remembered;
        Object.assign(entry, {
          parsedTail: undefined,
          sample:
            entry.sample === undefined
              ? undefined
              : { progress: undefined, ...(remembered === undefined ? {} : { remembered }) },
          climb: undefined,
          etaSeconds: undefined,
          rate: undefined,
        });
      }
      return wakeProgress(key);
    });

  const finish: CommandOutputHubShape["finish"] = (target) =>
    Effect.sync(() => {
      const key = commandKey(target);
      const tail = tails.get(key);
      if (tail === undefined) return;
      tails.delete(key);
      setBounded(finished, key, tail, MAX_FINISHED_COMMANDS);
    });

  const subscribe: CommandOutputHubShape["subscribe"] = ({ mode, ...target }) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const key = commandKey(target);
        const wake = yield* Queue.sliding<void>(1);
        const subscriber: Subscriber = {
          progressOnly: mode === "progress",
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

        if (subscriber.progressOnly) {
          // Snapshot-only providers (ACP, Pi) never append, so their running item's output feeds
          // the tail instead; a command that streams has a tail of its own and is left alone.
          const feedSnapshot = (next: OrchestrationV2TurnItem) =>
            Effect.flatMap(Clock.currentTimeMillis, (now) => {
              if (
                next.type !== "command_execution" ||
                !isOrchestrationV2WorkActive(next.status) ||
                tails.has(key)
              ) {
                return Effect.void;
              }
              const { output } = next;
              const fed = snapshotFed.get(key);
              const screen = snapshotTails.get(key);
              if (output === undefined || (output === fed && screen !== undefined)) {
                return Effect.void;
              }
              if (output === fed) {
                // Reopened on output already seen: rebuild the screen, but nothing new printed.
                // An evicted entry comes back without a quiet time, which no output started.
                if (!progress.has(key)) setBounded(progress, key, {}, MAX_LIVE_COMMANDS);
                setBounded(
                  snapshotTails,
                  key,
                  appendTerminalOutputScreen(EMPTY_TERMINAL_OUTPUT_SCREEN, output),
                  MAX_LIVE_COMMANDS,
                );
                return wakeProgress(key);
              }
              // A snapshot that grows the last one adds only its new lines, so the parser keeps
              // what it confirmed and remembered; any other snapshot rebuilds the screen.
              const grows = screen !== undefined && fed !== undefined && output.startsWith(fed);
              const chunk = grows ? output.slice(fed.length) : output;
              setBounded(snapshotFed, key, output, MAX_LIVE_COMMANDS);
              setBounded(
                snapshotTails,
                key,
                appendTerminalOutputScreen(grows ? screen : EMPTY_TERMINAL_OUTPUT_SCREEN, chunk),
                MAX_LIVE_COMMANDS,
              );
              noteOutput(key, chunk, now, !grows, false);
              return wakeProgress(key);
            });
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              for (const other of subscribers.get(key) ?? []) {
                if (other !== subscriber && other.progressOnly) return;
              }
              // The fed snapshot stays, so reopening doesn't read old output as new.
              snapshotTails.delete(key);
            }),
          );
          let streamFed = false;
          const fromSequence = yield* eventSink.latestSequence({ threadId: target.threadId });
          yield* eventSink
            .stream({
              threadId: target.threadId,
              afterSequence: fromSequence,
              eventType: "turn-item.updated",
            })
            .pipe(
              Stream.runForEach((stored) => {
                if (
                  stored.event.type !== "turn-item.updated" ||
                  stored.event.payload.id !== target.itemId
                ) {
                  return Effect.void;
                }
                streamFed = true;
                return feedSnapshot(stored.event.payload);
              }),
              // Best effort: a lost stream only stops snapshot progress.
              Effect.ignoreCause,
              Effect.forkScoped,
            );
          const item = yield* projections.getTurnItem(target);
          if (item === null || item.type !== "command_execution") {
            return yield* new OrchestrationV2CommandOutputError({
              threadId: target.threadId,
              message: "No such command.",
            });
          }
          // The stream may already have fed a newer snapshot than this read.
          if (!streamFed) yield* feedSnapshot(item);
          // Runs until the client drops it: background work outlives its row's settlement.
          let sentTail: TerminalOutputScreenState | undefined;
          let sentHint: CompiledCommandProgressHint | undefined;
          let sentAt: number | undefined;
          const nextProgress = Effect.gen(function* () {
            if (sentAt !== undefined) {
              yield* Queue.take(wake);
              if (progressTail(key) === sentTail && hints.get(key) === sentHint) {
                return undefined;
              }
              const waited = (yield* Clock.currentTimeMillis) - sentAt;
              if (waited < COMMAND_PROGRESS_FRAME_INTERVAL_MS) {
                yield* Effect.sleep(COMMAND_PROGRESS_FRAME_INTERVAL_MS - waited);
              }
            }
            sentAt = yield* Clock.currentTimeMillis;
            sentTail = progressTail(key);
            sentHint = hints.get(key);
            const frame: OrchestrationV2CommandOutputFrame = {
              kind: "progress",
              text: "",
              truncated: false,
              running: true,
            };
            const current = progressOf(key, sentAt);
            return current === undefined ? frame : { ...frame, progress: current };
          });
          return Stream.fromEffectRepeat(nextProgress).pipe(
            Stream.filter((frame) => frame !== undefined),
          );
        }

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
          if (settled !== undefined && mode !== "background") {
            const output =
              settled.output === undefined && tail !== undefined
                ? formatTerminalOutput(tail)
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
              // A settled background row's stored output is its launch message, not what it printed.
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

  return CommandOutputHub.of({ append, finish, subscribe, setProgressHint, withLiveOutput });
});

export const layer: Layer.Layer<
  CommandOutputHub,
  never,
  EventSink.EventSinkV2 | ProjectionStore.ProjectionStoreV2
> = Layer.effect(CommandOutputHub, make);
