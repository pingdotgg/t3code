import { threadKey } from "@t3tools/client-runtime/state/entities";
import { applyTerminalMetadataStreamEvent } from "@t3tools/client-runtime/state/terminal";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type TerminalSummary } from "@t3tools/contracts/terminal";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import * as Environments from "../../services/Environments.ts";
import * as EnvironmentServices from "../../services/EnvironmentServices.ts";
import * as T3Rpc from "../../services/T3Rpc.ts";

/** Each thread's terminals with a running subprocess, by the thread's `threadKey`. */
export type RunningTerminals = Readonly<Record<string, ReadonlyArray<string>>>;

const EMPTY: ReadonlyArray<string> = [];

/** apps/web's selectRunningSubprocessTerminalIds, over one environment's terminal metadata. */
export function runningTerminalsOf(
  environmentId: EnvironmentId,
  terminals: ReadonlyArray<TerminalSummary>,
): RunningTerminals {
  const byThread: Record<string, Array<string>> = {};
  for (const terminal of terminals) {
    if (!terminal.hasRunningSubprocess) continue;
    const key = threadKey({ environmentId, threadId: ThreadId.make(terminal.threadId) });
    (byThread[key] ??= []).push(terminal.terminalId);
  }
  return byThread;
}

const sameIds = <A extends string>(a: ReadonlyArray<A>, b: ReadonlyArray<A>) =>
  a.length === b.length && a.every((id, index) => id === b[index]);

/**
 * Keeps each thread's array when its terminals are unchanged, so rows that compare it by
 * reference draw again only for their own thread.
 */
const keepUnchanged = (previous: RunningTerminals, next: RunningTerminals): RunningTerminals => {
  const kept: Record<string, ReadonlyArray<string>> = {};
  for (const [key, ids] of Object.entries(next)) {
    const before = previous[key];
    kept[key] = before !== undefined && sameIds(before, ids) ? before : ids;
  }
  return kept;
};

export const runningTerminalsFor = (terminals: RunningTerminals, key: string) =>
  terminals[key] ?? EMPTY;

/**
 * The running terminals of every connected environment, from the terminal metadata feed apps/web
 * reads (`subscribeTerminalMetadata`). An environment this session may not read terminals in
 * fails its subscription and simply shows none.
 */
export const environmentRunningTerminals = Stream.unwrap(
  Effect.gen(function* () {
    const environments = yield* Environments.Environments;
    return environments.entries.pipe(
      Stream.map((entries) =>
        entries
          .filter((entry) => entry.phase === "connected")
          .map((entry) => EnvironmentId.make(entry.environmentId)),
      ),
      Stream.changesWith(sameIds),
      Stream.switchMap((connected) =>
        connected.length === 0
          ? Stream.succeed<RunningTerminals>({})
          : Stream.mergeAll(
              connected.map((environmentId) =>
                Stream.unwrap(
                  Effect.map(T3Rpc.T3Rpc, (rpc) =>
                    rpc.follow((client) => client[WS_METHODS.subscribeTerminalMetadata]({})),
                  ),
                ).pipe(
                  EnvironmentServices.streamInEnvironment(environmentId),
                  Stream.scan(
                    (): ReadonlyArray<TerminalSummary> => [],
                    applyTerminalMetadataStreamEvent,
                  ),
                  // The scan seed is not the server's snapshot.
                  Stream.drop(1),
                  Stream.map((terminals) => ({
                    environmentId,
                    running: runningTerminalsOf(environmentId, terminals),
                  })),
                  Stream.catchCause(() => Stream.empty),
                ),
              ),
              { concurrency: "unbounded" },
            ).pipe(
              Stream.mapAccum(
                () => new Map<EnvironmentId, RunningTerminals>(),
                (byEnvironment, { environmentId, running }) => {
                  const next = new Map(byEnvironment);
                  next.set(environmentId, running);
                  return [next, [Object.assign({}, ...next.values()) as RunningTerminals]];
                },
              ),
            ),
      ),
      Stream.mapAccum(
        (): RunningTerminals => ({}),
        (previous, next) => {
          const kept = keepUnchanged(previous, next);
          return [kept, [kept]];
        },
      ),
      Stream.changesWith(
        (a, b) =>
          Object.keys(a).length === Object.keys(b).length &&
          Object.entries(b).every(([key, ids]) => a[key] === ids),
      ),
    );
  }),
);
