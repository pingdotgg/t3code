import {
  type DispatchPairSnapshot,
  type DispatchPairSnapshotStatus,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { compareDpVersions, locateDp, runDpJson } from "../pluginCards/runs/dpCommand.ts";
import * as ProcessRunner from "../processRunner.ts";
import {
  DISPATCH_PAIR_MIN_DP_VERSION,
  DpPairIntentsDocument,
  DpPairStateDocument,
  type DpPairStateEntry,
  runDpPair,
} from "./dpPairCli.ts";
import * as DispatchPairStore from "./DispatchPairStore.ts";
import { pairsForEnvironment, toDispatchPairView } from "./pairView.ts";

export interface DispatchPairPass {
  readonly snapshot: DispatchPairSnapshot;
  /** Empty unless the snapshot is ready: intents from an earlier read must not be acted on. */
  readonly pending: ReadonlyArray<DpPairIntentsDocument["pairs"][number]>;
  readonly entries: ReadonlyArray<DpPairStateEntry>;
}

export class DispatchPairState extends Context.Service<
  DispatchPairState,
  {
    /** The current snapshot at once, then each different one. */
    readonly changes: Stream.Stream<DispatchPairSnapshot>;
    readonly latest: Effect.Effect<DispatchPairPass | null>;
    /** Runs dp now and publishes what it said. */
    readonly read: Effect.Effect<DispatchPairPass>;
  }
>()("t3/dispatchPair/DispatchPairState") {}

const unavailableSnapshot: DispatchPairSnapshot = { status: "unreadable", detail: "", pairs: [] };

export const unavailable: DispatchPairState["Service"] = {
  changes: Stream.succeed(unavailableSnapshot),
  latest: Effect.succeed(null),
  read: Effect.succeed({ snapshot: unavailableSnapshot, pending: [], entries: [] }),
};

const decodeCatalog = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ version: Schema.String })),
);

const isOlderThanPairWire = Effect.gen(function* () {
  const dp = yield* locateDp;
  if (dp === null) return false;
  const catalog = yield* runDpJson(dp, ["catalog", "--json"], (stdout) =>
    Option.match(decodeCatalog(stdout), {
      onNone: () => ({ kind: "incompatible" as const, detail: "" }),
      onSome: ({ version }) => ({ kind: "ok" as const, value: version }),
    }),
  );
  return (
    catalog.kind === "ok" && compareDpVersions(catalog.value, DISPATCH_PAIR_MIN_DP_VERSION) < 0
  );
});

export const make = Effect.fn("DispatchPairState.make")(function* (
  options: { readonly initiativesRoot?: string } = {},
) {
  const store = yield* DispatchPairStore.DispatchPairStore;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const processEnv = yield* HostProcess.Environment;
  const context = yield* Effect.context<
    ProcessRunner.ProcessRunner | FileSystem.FileSystem | Path.Path
  >();
  const dpEnv =
    options.initiativesRoot === undefined
      ? processEnv
      : { ...processEnv, DISPATCH_INITIATIVES_ROOT: options.initiativesRoot };
  const published = yield* SubscriptionRef.make<DispatchPairPass | null>(null);
  // A slower, older read must not publish over a newer one.
  const permit = yield* Semaphore.make(1);

  const failed = Effect.fnUntraced(function* (status: DispatchPairSnapshotStatus, detail: string) {
    const previous = yield* SubscriptionRef.get(published);
    return {
      snapshot: { status, detail, pairs: previous?.snapshot.pairs ?? [] },
      pending: [],
      entries: previous?.entries ?? [],
    } satisfies DispatchPairPass;
  });

  const liveParents = Effect.fnUntraced(function* (entries: ReadonlyArray<DpPairStateEntry>) {
    const parents = new Set(
      entries.flatMap((entry) =>
        entry.environment_id === "" && entry.parent_thread_id !== ""
          ? [entry.parent_thread_id]
          : [],
      ),
    );
    const live = yield* Effect.forEach(parents, (parent) =>
      Effect.map(projections.findThread(ThreadId.make(parent)), (thread) =>
        thread !== null && thread.deletedAt === null ? [parent] : [],
      ),
    );
    return new Set(live.flat());
  });

  const collect = Effect.gen(function* () {
    const [intents, state] = yield* Effect.all(
      [
        runDpPair({
          args: ["pair", "intents", "--all", "--pending", "--json"],
          type: "pair-intents",
          schema: DpPairIntentsDocument,
        }),
        runDpPair({
          args: ["pair", "state", "--all", "--json"],
          type: "pair-state",
          schema: DpPairStateDocument,
        }),
      ],
      { concurrency: "unbounded" },
    );
    if (intents._tag === "error" || state._tag === "error") {
      const errors = [state, intents].flatMap((result) =>
        result._tag === "error" ? [result.error] : [],
      );
      const missing = errors.find((error) => error.reason === "dp-missing");
      if (missing !== undefined) return yield* failed("dp-missing", missing.message);
      const status = (yield* isOlderThanPairWire) ? "dp-incompatible" : "unreadable";
      return yield* failed(status, errors[0]!.message);
    }

    const environmentId = yield* environment.getEnvironmentId;
    const live = yield* liveParents(state.value.pairs).pipe(Effect.result);
    if (Result.isFailure(live)) return yield* failed("unreadable", live.failure.message);
    const entries = pairsForEnvironment(state.value.pairs, environmentId, live.success);
    const { pairs: stored } = yield* store.read;
    const pairs = entries
      .map((entry) => {
        const local = stored[entry.initiative];
        return toDispatchPairView(
          entry,
          local?.generation === entry.generation ? local : { notes: [], notNow: false },
        );
      })
      .toSorted((left, right) => (left.initiative < right.initiative ? -1 : 1));
    return {
      snapshot: { status: "ready", detail: "", pairs },
      pending: intents.value.pairs.filter((pair) => pair.environment_id === environmentId),
      entries,
    } satisfies DispatchPairPass;
  }).pipe(Effect.provideService(HostProcess.Environment, dpEnv), Effect.provideContext(context));

  const read = permit.withPermits(1)(
    collect.pipe(Effect.tap((pass) => SubscriptionRef.set(published, pass))),
  );

  return DispatchPairState.of({
    changes: SubscriptionRef.changes(published).pipe(
      Stream.filter((pass) => pass !== null),
      Stream.map((pass) => pass.snapshot),
      Stream.changesWith((left, right) => JSON.stringify(left) === JSON.stringify(right)),
    ),
    latest: SubscriptionRef.get(published),
    read,
  });
});

export const layer = Layer.effect(DispatchPairState, make());
