import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { WrappedHistory, WrappedModel } from "@t3tools/contracts/wrapped";
import {
  COMPARED_FROM,
  EVERYONE,
  WRAPPED_FROM,
  WRAPPED_UNTIL,
} from "@t3tools/shared/wrappedEveryone";
import {
  retiredVendorName,
  WRAPPED_VENDOR_NAMES,
  wrappedFamilyOf,
  wrappedModelName,
} from "@t3tools/shared/wrappedReport";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { getInitialServerConfig, request, subscribe } from "../rpc/client.ts";

const FROM = Date.parse(WRAPPED_FROM);
const UNTIL = Date.parse(WRAPPED_UNTIL);
const COMPARED = Date.parse(COMPARED_FROM);
const THREADS_AT_ONCE = 32;

/** Clients give a prompt a bare UUID. Ids the server or an agent makes start with what they are. */
const CLIENT_MESSAGE_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
const EFFORT_SUFFIX = /-(?:minimal|low|medium|high|xhigh|max)$/u;

const millis = (at: DateTime.DateTime | null | undefined) =>
  at ? DateTime.toEpochMillis(at) : null;
const within = (at: number | null, from: number): at is number =>
  at !== null && at >= from && at < UNTIL;

const readShells = Effect.fnUntraced(function* () {
  const [active, archived] = yield* Effect.all(
    [
      subscribe(ORCHESTRATION_V2_WS_METHODS.subscribeShell, {
        compactShell: true,
        compactIds: true,
      }).pipe(
        Stream.filter((item) => item.kind === "snapshot"),
        Stream.runHead,
      ),
      request(ORCHESTRATION_V2_WS_METHODS.getArchivedShellSnapshot, {
        compactShell: true,
        compactIds: true,
      }),
    ],
    { concurrency: 2 },
  );
  const shells = new Map<string, OrchestrationV2ThreadShell>();
  for (const shell of [
    ...Option.match(active, { onNone: () => [], onSome: ({ snapshot }) => snapshot.threads }),
    ...archived.threads,
  ]) {
    shells.set(shell.id, shell);
  }
  return shells;
});

/** The query label apps/web saves each machine's year under, in its per-query cache. */
export const WRAPPED_HISTORY_QUERY_LABEL = "environment-data:server:wrapped-history";

/**
 * Whether a saved year is final, so it is never read again: not one rebuilt from threads, and with
 * the retired-name mapping and spend by day that newer servers send.
 */
export const isFinalWrappedHistory = (saved: WrappedHistory): boolean =>
  saved.fromThreads !== 1 &&
  saved.namesRetired === 1 &&
  saved.countsPaths === 1 &&
  saved.spend?.byDay !== undefined &&
  saved.spend.items.every(({ d }) => d !== undefined);

/** Null for a thread the server cannot load, such as one deleted since it was listed. */
const readThread = (threadId: OrchestrationV2ThreadShell["id"]) =>
  request(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, {
    threadId,
    fields: ["runs", "subagents"],
  }).pipe(
    Effect.retry({ times: 1 }),
    Effect.catchTags({ OrchestrationV2GetThreadProjectionError: () => Effect.succeed(null) }),
  );

function makeModels(providers: ServerConfig["providers"]) {
  const drivers = new Map<string, string>(
    providers.map((provider) => [provider.instanceId, provider.driver]),
  );
  const names = new Map<string, string>();
  for (const { driver, models } of providers) {
    for (const { slug, name, isCustom } of models) {
      if (isCustom) continue;
      const shown =
        slug in EVERYONE.launched ? wrappedModelName(name) : WRAPPED_VENDOR_NAMES[driver];
      if (shown !== undefined) names.set(slug, shown);
    }
  }
  const listedName = (id: string) => names.get(id) ?? names.get(id.replace(EFFORT_SUFFIX, ""));
  // A custom id of the retired provider can hold another lab's name.
  const familyOf = (driver: string, id: string) =>
    wrappedFamilyOf(driver, listedName(id) === undefined && retiredVendorName(driver) ? "" : id);
  const models: WrappedModel[] = [];
  const indexes = new Map<string, number>();
  return {
    models,
    familyOf,
    // A retired provider is only listed while its settings are, and by default its id is its driver.
    driverOf: (instanceId: string) => drivers.get(instanceId) ?? instanceId,
    indexOf: (driver: string, id: string) => {
      const name = listedName(id) ?? retiredVendorName(driver);
      if (name === undefined) return undefined;
      const known = indexes.get(name);
      if (known !== undefined) return known;
      indexes.set(name, models.length);
      return models.push({ name, family: familyOf(driver, id) }) - 1;
    },
  };
}

/**
 * The year of a machine from before `server.getWrappedHistory`, from its threads. It misses what
 * thread lists leave out: prompts that steered a running agent, which computer or phone sent one,
 * and all but the last turn of threads the user never wrote in. Null when the server is too old to
 * send parts of a thread.
 */
export const readWrappedThreadHistory = Effect.fn("WrappedThreadHistory.read")(function* () {
  const [{ providers }, shells] = yield* Effect.all([getInitialServerConfig(), readShells()], {
    concurrency: 2,
  });
  const { models, driverOf, familyOf, indexOf } = makeModels(providers);
  const threads = new Map<string, number>();
  const thread = (id: string) => {
    const index = threads.get(id) ?? threads.size;
    threads.set(id, index);
    return index;
  };
  const prompts: Array<WrappedHistory["prompts"][number]> = [];
  const settled: Array<WrappedHistory["settled"][number]> = [];
  const turns: Array<WrappedHistory["turns"][number]> = [];
  const tasks: Array<WrappedHistory["tasks"][number]> = [];
  const addTurn = (
    id: string,
    startedAt: DateTime.DateTime | null | undefined,
    endedAt: DateTime.DateTime | null | undefined,
  ) => {
    const [start, end] = [millis(startedAt), millis(endedAt)];
    if (start !== null && within(end, COMPARED)) turns.push([thread(id), start, end]);
  };

  const own: Array<OrchestrationV2ThreadShell["id"]> = [];
  for (const shell of shells.values()) {
    const settledAt = millis(shell.settledAt);
    if (within(settledAt, FROM)) settled.push([thread(shell.id), settledAt]);
    const wroteAt = millis(shell.latestUserAuthoredMessageAt);
    if (wroteAt !== null && wroteAt >= FROM) own.push(shell.id);
    else addTurn(shell.id, shell.latestRunStartedAt, shell.latestRunCompletedAt);
  }

  let isComplete = true;
  const read = Effect.fnUntraced(function* (id: OrchestrationV2ThreadShell["id"]) {
    const projection = yield* readThread(id);
    if (projection === null) {
      isComplete = false;
      return true;
    }
    // A server that does not know `fields` sends the thread itself, which is far too much to read.
    if (projection.turnItems.length > 0 || projection.visibleTurnItems.length > 0) return false;
    const runs = new Map(projection.runs.map((run) => [run.id, run]));
    for (const run of projection.runs) {
      addTurn(id, run.startedAt, run.completedAt);
      const at = DateTime.toEpochMillis(run.requestedAt);
      if (!CLIENT_MESSAGE_ID.test(run.userMessageId) || !within(at, FROM)) continue;
      const driver = driverOf(run.providerInstanceId);
      const m = indexOf(driver, run.modelSelection.model);
      prompts.push({
        t: thread(id),
        at,
        f: familyOf(driver, run.modelSelection.model),
        ...(m === undefined ? {} : { m }),
      });
    }
    for (const task of projection.subagents) {
      const at = millis(task.completedAt);
      if (task.origin !== "app_owned" || !within(at, FROM)) continue;
      const run = task.runId === null ? undefined : runs.get(task.runId);
      const from = run && indexOf(driverOf(run.providerInstanceId), run.modelSelection.model);
      const to = task.model === null ? undefined : indexOf(task.driver, task.model);
      tasks.push({
        t: thread(id),
        at,
        ...(from === undefined ? {} : { from }),
        ...(to === undefined ? {} : { to }),
      });
    }
    return true;
  });
  const [first, ...rest] = own;
  if (first !== undefined && !(yield* read(first))) return null;
  yield* Effect.forEach(rest, read, { concurrency: THREADS_AT_ONCE, discard: true });

  return {
    threads: Array.from(threads.keys()),
    models,
    prompts: prompts.sort((a, b) => a.at - b.at),
    settled,
    turns,
    tasks,
    fromThreads: 1,
    ...(isComplete ? { namesRetired: 1 } : {}),
  } satisfies WrappedHistory;
});
