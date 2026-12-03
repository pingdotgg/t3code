import { Subscription } from "effect/ui";
import { EnvironmentId, type ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as SettingsDataApi from "../../services/SettingsDataApi.ts";
import { GetArchiveSnapshot } from "../../queries/settings/GetArchiveSnapshot.ts";

/** Follows the connected server's settings for as long as the section is mounted. */
export const dataSettingsSubscription = <M>(
  onSettings: (settings: SettingsDataApi.DataServerSettings) => M,
  onFailure: (message: string) => M,
) =>
  Subscription.make(
    "data-server-settings",
    Stream.unwrap(
      Effect.map(SettingsDataApi.SettingsDataApi, (api) =>
        api.settings.pipe(
          Stream.map(onSettings),
          Stream.catch((message) => Stream.make(onFailure(message))),
        ),
      ),
    ),
  );

/** The arguments of a section's archive snapshot; `fresh` refetches it after the section's own change. */
export const ArchiveSnapshotArgs = {
  environmentId: Schema.NullOr(EnvironmentId),
  projectIds: Schema.String,
  fresh: Schema.Boolean,
};

export const archiveSnapshotArgs = (
  props: {
    readonly environmentId: EnvironmentId | null;
    readonly projects: ReadonlyArray<{ readonly id: ProjectId }>;
  },
  fresh: boolean,
) => ({
  environmentId: props.environmentId,
  projectIds: props.projects.map((project) => project.id).join(","),
  fresh,
});

/** Reads the snapshot through the cache, invalidating it first when `fresh`. */
export const cachedArchiveSnapshot = (args: {
  readonly environmentId: EnvironmentId | null;
  readonly projectIds: string;
  readonly fresh: boolean;
}) => {
  const key = { environmentId: args.environmentId, projectIds: args.projectIds };
  return args.fresh
    ? Effect.andThen(GetArchiveSnapshot.invalidate(key), GetArchiveSnapshot.get(key))
    : GetArchiveSnapshot.get(key);
};
