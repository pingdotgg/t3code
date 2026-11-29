import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { SourceControlProviderKind, IssueTrackerKind } from "@t3tools/contracts";
import {
  isStandaloneIssueTracker,
  type IssueTrackerApi,
  type StandaloneIssueTrackerApi,
} from "@t3tools/source-control-core/server/IssueTracker";

import * as BuiltInDrivers from "../sourceControl/builtInDrivers.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import * as IssueTrackerHostLive from "./IssueTrackerHostLive.ts";

export class IssueTrackerRegistry extends Context.Service<
  IssueTrackerRegistry,
  {
    /** Null for a kind with no implementation, which the service reports as unsupported. */
    readonly get: (kind: IssueTrackerKind) => Effect.Effect<IssueTrackerApi | null>;
    readonly kinds: ReadonlyArray<IssueTrackerKind>;
    /** The trackers a user connects with a credential of their own, in registration order. */
    readonly standalone: Effect.Effect<ReadonlyArray<StandaloneIssueTrackerApi>>;
    readonly standaloneKinds: ReadonlyArray<IssueTrackerKind>;
  }
>()("t3/issue/IssueTrackerRegistry") {}

/** Exported for tests, which stand a registry up from trackers they supply themselves. */
export function fromTrackers(
  trackers: ReadonlyArray<IssueTrackerApi>,
): IssueTrackerRegistry["Service"] {
  const byKind = new Map(trackers.map((tracker) => [tracker.kind, tracker]));
  return {
    get: (kind) => Effect.succeed(byKind.get(kind) ?? null),
    kinds: trackers.map((tracker) => tracker.kind),
    standalone: Effect.succeed(trackers.filter(isStandaloneIssueTracker)),
    standaloneKinds: trackers.filter(isStandaloneIssueTracker).map((tracker) => tracker.kind),
  };
}

/** Trackers that are not a git host's own. Each signs requests with a credential from Settings. */
const STANDALONE_TRACKERS = [
  [IssueTrackerKind.make("linear"), () => import("@t3tools/issue-tracker-linear/server/driver")],
  [IssueTrackerKind.make("jira"), () => import("@t3tools/issue-tracker-jira/server/driver")],
] as const;

const make = Effect.gen(function* () {
  const drivers = yield* BuiltInDrivers.SourceControlDrivers;
  const load = (loader: (typeof STANDALONE_TRACKERS)[number][1]) =>
    Effect.promise(loader).pipe(Effect.flatMap((module) => module.make));
  const services = yield* Effect.context<Effect.Services<ReturnType<typeof load>>>();
  const byKind = new Map(
    yield* Effect.forEach(STANDALONE_TRACKERS, ([kind, loader]) =>
      Effect.cached(load(loader).pipe(Effect.provideContext(services))).pipe(
        Effect.map((get) => [kind, get] as const),
      ),
    ),
  );
  const standalone = Effect.all([...byKind.values()]);
  return IssueTrackerRegistry.of({
    get: Effect.fn("IssueTrackerRegistry.get")((kind) => {
      const tracker = byKind.get(kind);
      return tracker !== undefined
        ? tracker
        : drivers
            .get(SourceControlProviderKind.make(kind))
            .pipe(Effect.map((instance) => instance?.issues ?? null));
    }),
    kinds: [
      ...drivers.kinds
        .filter(
          (kind) =>
            sourceControlDefinitions.definitions.find((definition) => definition.kind === kind)
              ?.parseIssueUrl !== undefined,
        )
        .map((kind) => IssueTrackerKind.make(kind)),
      ...byKind.keys(),
    ],
    standalone,
    standaloneKinds: [...byKind.keys()],
  });
});

export const layer = Layer.effect(IssueTrackerRegistry, make).pipe(
  Layer.provide(Layer.merge(BuiltInDrivers.layer, IssueTrackerHostLive.layer)),
);
