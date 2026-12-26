import * as Subscription from "effect/ui/Subscription";
import { EnvironmentId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as SettingsDataApi from "../../services/SettingsDataApi.ts";
import { GetArchiveSnapshot } from "../../queries/settings/GetArchiveSnapshot.ts";

/** Follows the connected server's settings for as long as the section is mounted. */
export const dataSettingsSubscription = <M>(
  /** `now` is when the settings arrived, for the views that order by time. */
  onSettings: (settings: SettingsDataApi.DataServerSettings, now: number) => M,
  onFailure: (message: string) => M,
) =>
  Subscription.make(
    "data-server-settings",
    Stream.unwrap(
      Effect.map(SettingsDataApi.SettingsDataApi, (api) =>
        api.settings.pipe(
          Stream.mapEffect((settings) =>
            Effect.map(Clock.currentTimeMillis, (now) => onSettings(settings, now)),
          ),
          Stream.catch((message) => Stream.make(onFailure(message))),
        ),
      ),
    ),
  );

/**
 * A section's settings writes the server has not answered, oldest first. The writes queue, so each
 * reply answers the oldest; the rest stay shown over it, so a quick second change never snaps
 * back while the first one's reply lands.
 */
export const PendingPatches = Schema.Array(SettingsDataApi.DataSettingsPatch);

/** Settings the server sent, with `pending` writes still shown over them. */
export const withPendingPatches = (
  settings: SettingsDataApi.DataServerSettings,
  pending: ReadonlyArray<SettingsDataApi.DataSettingsPatch>,
) => pending.reduce(SettingsDataApi.applyDataSettingsPatch, settings);

/** The model fields after the server answered the oldest pending write with `settings`. */
export const settledWrite = (
  settings: SettingsDataApi.DataServerSettings,
  pending: ReadonlyArray<SettingsDataApi.DataSettingsPatch>,
) => {
  const pendingPatches = pending.slice(1);
  return { settings: withPendingPatches(settings, pendingPatches), pendingPatches };
};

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
