import * as Command from "effect/ui/Command";
import * as Subscription from "effect/ui/Subscription";
import { DesktopUpdateChannelSchema, DesktopUpdateStateSchema } from "@t3tools/contracts/ipc";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  acceptsTrackSwitchRelease,
  cliReleaseChannelOf,
  desktopUpdateChannelOf,
} from "@t3tools/shared/cliRelease";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { messagesFor } from "../../../i18n/messages.ts";
import { Toast } from "../../../ui/index.ts";
import * as DesktopHost from "../../../services/DesktopHost.ts";
import {
  localSwitchBlockReason,
  localUpdaterStaysPut,
} from "../../../domain/updates/trackSwitch.ts";
import { UpdateEverything, type UpdateNotice } from "../../../services/desktop/UpdateEverything.ts";
import { UpdateFleet, type FleetMachine } from "../../../services/desktop/UpdateFleet.ts";
import { planUpdateEverything } from "./updatePlan.ts";
import type { UpdateEverythingRun } from "../../../domain/updates/updateEverything.logic.ts";
import { channelLabel } from "../../../domain/updates/updateLogic.ts";
import { UpdateTracks } from "../../../services/desktop/UpdateTracks.ts";

// The Commands and Subscriptions the sidebar pill and Settings → About use to plan, start and
// steer an "update everything" run or an update-track switch.

const ReleaseSchema = Schema.Struct({
  channel: DesktopUpdateChannelSchema,
  version: Schema.String,
  databaseMigration: Schema.UndefinedOr(Schema.Number),
});

export const machinesSubscription = <M>(
  key: string,
  toMessage: (machines: ReadonlyArray<FleetMachine>) => M,
) =>
  Subscription.make(
    key,
    Stream.unwrap(
      Effect.map(Effect.service(UpdateFleet), (fleet) =>
        fleet.machines.pipe(Stream.map(toMessage)),
      ),
    ),
  );

export const runSubscription = <M>(
  key: string,
  /** `now` is the clock when the run arrived, for countdowns and elapsed times. */
  toMessage: (run: UpdateEverythingRun | null, now: number) => M,
) =>
  Subscription.make(
    key,
    Stream.unwrap(
      Effect.map(Effect.service(UpdateEverything), (everything) =>
        everything.run.pipe(
          Stream.mapEffect((run) =>
            Effect.map(Clock.currentTimeMillis, (now) => toMessage(run, now)),
          ),
        ),
      ),
    ),
  );

/** Each finished run's summary; `restore` also reports the run that restarted this app. */
export const noticesSubscription = <M>(
  key: string,
  locale: string,
  toMessage: (notice: UpdateNotice) => M,
) =>
  Subscription.make(
    key,
    Stream.unwrap(
      Effect.map(Effect.service(UpdateEverything), (everything) =>
        Stream.merge(
          everything.notices,
          Stream.fromEffect(everything.restoreAfterLaunch(messagesFor(locale))).pipe(Stream.drain),
        ).pipe(Stream.map(toMessage)),
      ),
    ),
  );

export class CountRunningThreads extends Command.Service<CountRunningThreads>()(
  "desktop-updates/CountRunningThreads",
  {
    args: {
      stopped: Schema.Array(EnvironmentId),
      continuing: Schema.Array(EnvironmentId),
    },
    success: Schema.Struct({ stopped: Schema.Number, continuing: Schema.Number }),
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const fleet = yield* UpdateFleet;
      return ({ stopped, continuing }) =>
        Effect.all({
          stopped: fleet.runningThreads(stopped),
          continuing: fleet.runningThreads(continuing),
        });
    }),
  );
}

/**
 * Machines that still cache an older latest provider version add their rows while it runs. With a
 * `locale`, it answers the lines for apps/web's "Could not check provider updates" toast.
 */
export class RefreshProviderUpdates extends Command.Service<RefreshProviderUpdates>()(
  "desktop-updates/RefreshProviderUpdates",
  {
    args: { locale: Schema.NullOr(Schema.String) },
    success: Schema.Struct({ lines: Schema.Array(Schema.String), versionsFailed: Schema.Boolean }),
    mode: "queue",
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.service(UpdateFleet),
      (fleet) =>
        ({ locale }) =>
          fleet.refreshProviders(locale === null ? null : messagesFor(locale)),
    ),
  );
}

/** apps/web's toast for a provider update check that some machines could not make. */
export const providerCheckFailedToast = (m: M, lines: ReadonlyArray<string>) =>
  Toast.add({
    id: "provider-update-check",
    variant: "error",
    title: m(msg("Could not check provider updates")),
    description: lines.join("\n"),
  });

/** Plans the run again from the machines as they are now, then starts it in the background. */
export class StartUpdateEverything extends Command.Service<StartUpdateEverything>()(
  "desktop-updates/StartUpdateEverything",
  {
    args: {
      locale: Schema.String,
      /** This app's update: download first, install, or stay. */
      local: Schema.Literals(["download", "install", "none"]),
      localUpdateVersion: Schema.NullOr(Schema.String),
    },
    success: Schema.Void,
    mode: "queue",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const host = yield* DesktopHost.DesktopHost;
      const fleet = yield* UpdateFleet;
      const everything = yield* UpdateEverything;
      const tracks = yield* UpdateTracks;
      return ({ locale, local, localUpdateVersion }) =>
        Effect.gen(function* () {
          const m = messagesFor(locale);
          const machines = yield* fleet.machines.pipe(
            Stream.runHead,
            Effect.map(Option.getOrElse((): ReadonlyArray<FleetMachine> => [])),
          );
          const appVersion = (yield* host.runningAppVersion) ?? localUpdateVersion ?? "";
          // Servers follow the registry only when this app updates in the same run, so they never
          // move ahead of it. Preview builds have no registry track. A managed fleet can install
          // from an update mirror that trails the registry, so it keeps the version this app found.
          const registryVersion =
            localUpdateVersion !== null &&
            cliReleaseChannelOf(appVersion) !== "preview" &&
            machines.every((machine) => machine.serverConfig?.managedPolicy === undefined)
              ? yield* tracks.latestRelease(desktopUpdateChannelOf(appVersion), m).pipe(
                  Effect.map((release) => release?.version ?? null),
                  Effect.orElseSucceed(() => null),
                )
              : null;
          const plan = planUpdateEverything({
            machines,
            localUpdateVersion,
            appVersion,
            registryVersion,
            m,
          });
          yield* everything.start({
            m,
            appVersion,
            servers: plan.servers,
            providerMachines: plan.providerMachines,
            stageable: plan.stageable,
            trackSwitch: false,
            local:
              local === "none" || localUpdateVersion === null
                ? null
                : { version: localUpdateVersion, download: local === "download" },
          });
        });
    }),
  );
}

/** What a track switch to `channel` would do here, before anything moves. */
export const TrackSwitchPlan = Schema.Struct({
  release: ReleaseSchema,
  crossesLocal: Schema.Boolean,
  updatesOff: Schema.Boolean,
  /** This app reinstalls on the new track. */
  switchesLocal: Schema.Boolean,
  /** Why this app's own databases refuse the switch, or null. */
  localBlocked: Schema.NullOr(Schema.String),
});
export type TrackSwitchPlan = typeof TrackSwitchPlan.Type;

export class PlanTrackSwitch extends Command.Service<PlanTrackSwitch>()(
  "desktop-updates/PlanTrackSwitch",
  {
    args: {
      locale: Schema.String,
      channel: DesktopUpdateChannelSchema,
      state: DesktopUpdateStateSchema,
      appVersion: Schema.String,
    },
    success: Schema.Union([
      Schema.TaggedStruct("Planned", { plan: TrackSwitchPlan }),
      Schema.TaggedStruct("Failed", { title: Schema.String, reason: Schema.String }),
    ]),
    mode: "queue",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const host = yield* DesktopHost.DesktopHost;
      const tracks = yield* UpdateTracks;
      return ({ locale, channel, state, appVersion }) =>
        Effect.gen(function* () {
          const m = messagesFor(locale);
          const label = channelLabel(channel, m);
          const title = m(msg`Could not switch to ${{ label }}`);
          const release = yield* tracks.latestRelease(channel, m);
          if (release === null) {
            return {
              _tag: "Failed",
              title,
              reason: m(
                msg`Could not find the latest ${{ label }} release in this environment's npm registry.`,
              ),
            } as const;
          }
          const crossesLocal = desktopUpdateChannelOf(appVersion) !== channel;
          const updatesOff = localUpdaterStaysPut(state, channel);
          const switchesLocal = crossesLocal && !updatesOff;
          const backends = switchesLocal
            ? yield* host.localBackends.pipe(
                Effect.orElseSucceed(() => ({ count: 0, enabled: false })),
              )
            : { count: 0, enabled: false };
          // This app's reinstall restarts every server it hosts, so each database must allow it.
          const localBlocked = switchesLocal
            ? localSwitchBlockReason(
                appVersion,
                release,
                yield* tracks.hostedServers,
                backends.count,
                backends.enabled,
                m,
              )
            : null;
          return {
            _tag: "Planned",
            plan: { release, crossesLocal, updatesOff, switchesLocal, localBlocked },
          } as const;
        }).pipe(
          Effect.catch((error) =>
            Effect.succeed({
              _tag: "Failed",
              title: messagesFor(locale)(
                msg`Could not switch to ${{ label: channelLabel(channel, messagesFor(locale)) }}`,
              ),
              reason: error.message,
            } as const),
          ),
        );
    }),
  );
}

/**
 * apps/web's UpdateTrackSwitchDialog `run`: saves the track and, when this app reinstalls, finds
 * a build the database check covers; then moves every connected machine whose own database
 * check passed (collectChannelSwitchTargets) and, last, reinstalls this app.
 */
export class StartTrackSwitch extends Command.Service<StartTrackSwitch>()(
  "desktop-updates/StartTrackSwitch",
  {
    args: { locale: Schema.String, plan: TrackSwitchPlan },
    /** The failure to toast, or null when the run started. */
    success: Schema.NullOr(Schema.Struct({ title: Schema.String, description: Schema.String })),
    mode: "queue",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const host = yield* DesktopHost.DesktopHost;
      const fleet = yield* UpdateFleet;
      const everything = yield* UpdateEverything;
      return ({ locale, plan }) =>
        Effect.gen(function* () {
          const m = messagesFor(locale);
          const { release, switchesLocal } = plan;
          const title = m(msg`Could not switch to ${{ label: channelLabel(release.channel, m) }}`);
          // A build on another track re-checks the feed, older releases allowed down to the
          // checked one. The saved track is the user's intent and stays even when no such build
          // is ready yet.
          const local = yield* host
            .setUpdateChannel(release.channel, switchesLocal ? release.version : undefined)
            .pipe(Effect.result);
          if (local._tag === "Failure") {
            return { title, description: local.failure.message };
          }
          if (switchesLocal) {
            const state = local.success;
            const found = state.downloadedVersion ?? state.availableVersion;
            if (
              !(state.status === "available" || state.status === "downloaded") ||
              found === null ||
              !acceptsTrackSwitchRelease(found, release.channel, release.version)
            ) {
              return {
                title,
                description:
                  found !== null
                    ? m(
                        msg`This app found ${{ found }}, which is older than ${{ version: release.version }}. Try again in a few minutes.`,
                      )
                    : (state.message ??
                      m(
                        msg`This app found no build of ${{ version: release.version }} to install.`,
                      )),
              };
            }
          }
          const machines = yield* fleet.machines.pipe(
            Stream.runHead,
            Effect.map(Option.getOrElse((): ReadonlyArray<FleetMachine> => [])),
          );
          const appVersion = (yield* host.runningAppVersion) ?? release.version;
          const everythingPlan = planUpdateEverything({
            machines,
            localUpdateVersion: switchesLocal ? release.version : null,
            appVersion,
            channelSwitch: release,
            m,
          });
          const current = switchesLocal
            ? yield* host.updateState.pipe(Stream.runHead)
            : Option.none();
          yield* everything.start({
            m,
            appVersion,
            servers: everythingPlan.servers,
            providerMachines: [],
            stageable: [],
            trackSwitch: true,
            local: switchesLocal
              ? {
                  version: release.version,
                  download: Option.match(current, {
                    onNone: () => false,
                    onSome: (state) => state.status === "available",
                  }),
                  switchRelease: { channel: release.channel, version: release.version },
                }
              : null,
          });
          return null;
        });
    }),
  );
}

export class PostponeRestart extends Command.Service<PostponeRestart>()(
  "desktop-updates/PostponeRestart",
  { args: {}, success: Schema.Void },
) {
  static readonly layer = this.toLayer(
    Effect.map(Effect.service(UpdateEverything), (everything) => () => everything.postponeRestart),
  );
}

export class RetryFailedUpdates extends Command.Service<RetryFailedUpdates>()(
  "desktop-updates/RetryFailedUpdates",
  { args: { locale: Schema.String }, success: Schema.Void, mode: "queue" },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.service(UpdateEverything),
      (everything) =>
        ({ locale }) =>
          everything.retryFailed(messagesFor(locale)),
    ),
  );
}

export class DismissSettledUpdates extends Command.Service<DismissSettledUpdates>()(
  "desktop-updates/DismissSettledUpdates",
  { args: {}, success: Schema.Void },
) {
  static readonly layer = this.toLayer(
    Effect.map(Effect.service(UpdateEverything), (everything) => () => everything.dismissSettled),
  );
}

export class RestartToInstall extends Command.Service<RestartToInstall>()(
  "desktop-updates/RestartToInstall",
  { args: { locale: Schema.String }, success: Schema.Void, mode: "queue" },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.service(UpdateEverything),
      (everything) =>
        ({ locale }) =>
          everything.restartToInstall(messagesFor(locale)),
    ),
  );
}

export const everythingCommandLayers = [
  CountRunningThreads.layer,
  RefreshProviderUpdates.layer,
  StartUpdateEverything.layer,
  PlanTrackSwitch.layer,
  StartTrackSwitch.layer,
  PostponeRestart.layer,
  RetryFailedUpdates.layer,
  DismissSettledUpdates.layer,
  RestartToInstall.layer,
] as const;
