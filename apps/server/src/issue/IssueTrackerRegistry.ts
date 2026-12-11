import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
<<<<<<< HEAD
import * as Path from "effect/Path";
import type { IssueTrackerKind } from "@t3tools/contracts";
import * as JiraDriver from "@t3tools/issue-tracker-jira/server/driver";
import * as LinearDriver from "@t3tools/issue-tracker-linear/server/driver";
import * as NotesDriver from "@t3tools/issue-tracker-notes/server/driver";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
||||||| 163c174803
import type { IssueTrackerKind } from "@t3tools/contracts";
import * as JiraDriver from "@t3tools/issue-tracker-jira/server/driver";
import * as LinearDriver from "@t3tools/issue-tracker-linear/server/driver";
=======
import { IssueTrackerKind, SourceControlProviderKind } from "@t3tools/contracts";
>>>>>>> 48308f146c
import {
  isStandaloneIssueTracker,
  type IssueTrackerApi,
  type StandaloneIssueTrackerApi,
} from "@t3tools/source-control-core/server/IssueTracker";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BuiltInDrivers from "../sourceControl/builtInDrivers.ts";
import * as IssueTrackerHostLive from "./IssueTrackerHostLive.ts";

export class IssueTrackerRegistry extends Context.Service<
  IssueTrackerRegistry,
  {
    /** Null for a kind with no implementation, which the service reports as unsupported. */
    readonly get: (kind: IssueTrackerKind) => Effect.Effect<IssueTrackerApi | null>;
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
    standalone: Effect.succeed(trackers.filter(isStandaloneIssueTracker)),
    standaloneKinds: trackers.filter(isStandaloneIssueTracker).map((tracker) => tracker.kind),
  };
}

/** Trackers that are not a git host's own. Each signs requests with a credential from Settings. */
const STANDALONE_TRACKERS = new Map([
  [IssueTrackerKind.make("linear"), () => import("@t3tools/issue-tracker-linear/server/driver")],
  [IssueTrackerKind.make("jira"), () => import("@t3tools/issue-tracker-jira/server/driver")],
]);

/**
 * Read on every call, so a changed setting applies without a restart. A settings read that fails
 * serves the default folder: notes stay reachable, and the failure is logged. `~` is expanded
 * here; the tracker refuses whatever is still not absolute.
 */
export const notesDirectory = Effect.fn("IssueTrackerRegistry.notesDirectory")(function* (
  settings: ServerSettings.ServerSettingsService["Service"],
  baseDir: string,
  path: Path.Path,
) {
  const fallback = path.join(baseDir, "notes");
  const setting = yield* settings.getSettings.pipe(
    Effect.map((current) => current.notesDirectory),
    Effect.catch((cause) =>
      Effect.logWarning("Could not read the notes folder setting.", { cause }).pipe(
        Effect.as(undefined),
      ),
    ),
  );
  return setting === undefined
    ? fallback
    : expandHomePath(setting, yield* HostProcess.HomeDirectory);
});

const make = Effect.gen(function* () {
  const drivers = yield* BuiltInDrivers.SourceControlDrivers;
<<<<<<< HEAD
  const standalone = yield* Effect.all(STANDALONE_TRACKERS);
  const notes = yield* NotesDriver.make({
    directory: notesDirectory(
      yield* ServerSettings.ServerSettingsService,
      (yield* ServerConfig.ServerConfig).baseDir,
      yield* Path.Path,
    ),
  });
  return fromTrackers([
    ...drivers.flatMap(({ instance }) => instance.issues ?? []),
    notes,
    ...standalone,
  ]);
||||||| 163c174803
  const standalone = yield* Effect.all(STANDALONE_TRACKERS);
  return fromTrackers([...drivers.flatMap(({ instance }) => instance.issues ?? []), ...standalone]);
=======
  const standaloneKinds = [...STANDALONE_TRACKERS.keys()];
  const trackers = yield* Cache.makeWith(
    (kind: IssueTrackerKind) =>
      Effect.promise(STANDALONE_TRACKERS.get(kind)!).pipe(Effect.flatMap((module) => module.make)),
    {
      capacity: Number.POSITIVE_INFINITY,
      // A failed import is retried by the next request instead of lasting until restart.
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
    },
  );
  return IssueTrackerRegistry.of({
    get: Effect.fn("IssueTrackerRegistry.get")((kind) =>
      STANDALONE_TRACKERS.has(kind)
        ? Cache.get(trackers, kind)
        : drivers
            .get(SourceControlProviderKind.make(kind))
            .pipe(Effect.map((instance) => instance?.issues ?? null)),
    ),
    standalone: Effect.forEach(standaloneKinds, (kind) => Cache.get(trackers, kind)),
    standaloneKinds,
  });
>>>>>>> 48308f146c
});

export const layer = Layer.effect(IssueTrackerRegistry, make).pipe(
  Layer.provide(Layer.merge(BuiltInDrivers.layer, IssueTrackerHostLive.layer)),
);
