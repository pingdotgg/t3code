import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { IssueTrackerKind } from "@t3tools/contracts";
import * as JiraDriver from "@t3tools/issue-tracker-jira/server/driver";
import * as LinearDriver from "@t3tools/issue-tracker-linear/server/driver";
import {
  isStandaloneIssueTracker,
  type IssueTrackerApi,
  type StandaloneIssueTrackerApi,
} from "@t3tools/source-control-core/server/IssueTracker";

import { IssueTrackerHost } from "@t3tools/source-control-core/server/IssueTrackerHost";
import { PluginCatalog } from "../plugins/PluginCatalog.ts";
import { makePluginIssueTracker, PluginProtocolFetch } from "../plugins/PluginSourceControl.ts";
import * as BuiltInDrivers from "../sourceControl/builtInDrivers.ts";
import * as IssueTrackerHostLive from "./IssueTrackerHostLive.ts";

export class IssueTrackerRegistry extends Context.Service<
  IssueTrackerRegistry,
  {
    /** Null for a kind with no implementation, which the service reports as unsupported. */
    readonly get: (kind: IssueTrackerKind) => IssueTrackerApi | null;
    readonly kinds: ReadonlyArray<IssueTrackerKind>;
    /** The trackers a user connects with a credential of their own, in registration order. */
    readonly standalone: ReadonlyArray<StandaloneIssueTrackerApi>;
  }
>()("t3/issue/IssueTrackerRegistry") {}

/** Exported for tests, which stand a registry up from trackers they supply themselves. */
export function fromTrackers(
  trackers: ReadonlyArray<IssueTrackerApi>,
  pluginTrackers: () => ReadonlyArray<StandaloneIssueTrackerApi> = () => [],
): IssueTrackerRegistry["Service"] {
  const byKind = new Map(trackers.map((tracker) => [tracker.kind, tracker]));
  return {
    get: (kind) =>
      byKind.get(kind) ?? pluginTrackers().find((tracker) => tracker.kind === kind) ?? null,
    get kinds() {
      return [...byKind.keys(), ...pluginTrackers().map((tracker) => tracker.kind)];
    },
    get standalone() {
      return [...trackers.filter(isStandaloneIssueTracker), ...pluginTrackers()];
    },
  };
}

/** Trackers that are not a git host's own. Each signs requests with a credential from Settings. */
const STANDALONE_TRACKERS = [LinearDriver.make, JiraDriver.make];

/** @public */
export const make = Effect.gen(function* () {
  const drivers = yield* BuiltInDrivers.SourceControlDrivers;
  const standalone = yield* Effect.all(STANDALONE_TRACKERS);
  const catalog = yield* PluginCatalog;
  const fetchProtocol = yield* PluginProtocolFetch;
  const { credentials } = yield* IssueTrackerHost;
  return fromTrackers(
    [...drivers.flatMap(({ instance }) => instance.issues ?? []), ...standalone],
    () =>
      catalog.enabledSnapshot().flatMap((manifest) => {
        const config = manifest.contributes?.issueTracker;
        return config === undefined
          ? []
          : [
              makePluginIssueTracker(fetchProtocol, credentials, manifest.id, config, () =>
                catalog.enabledSnapshot().includes(manifest),
              ),
            ];
      }),
  );
});

export const layer = Layer.effect(IssueTrackerRegistry, make).pipe(
  Layer.provide(Layer.merge(BuiltInDrivers.layer, IssueTrackerHostLive.layer)),
);
