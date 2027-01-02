import { EnvironmentServers } from "@t3tools/client-runtime/state/server";
import { EnvironmentSessions } from "@t3tools/client-runtime/state/session";
import { AuthPreviewOperateScope } from "@t3tools/contracts/auth";
import { type ClientSettings } from "@t3tools/contracts/settings";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { isElectron } from "../lib/desktop.ts";
import * as Environments from "./Environments.ts";
import * as SettingsCoreApi from "./SettingsCoreApi.ts";

export interface ProfileReport {
  readonly profiles: ClientSettings["browserProfiles"];
  readonly defaultProfileId: ClientSettings["browserDefaultProfileId"];
  readonly recordingFrameRate: ClientSettings["browserRecordingFrameRate"];
  readonly defaultViewport: ClientSettings["browserDefaultViewport"] | undefined;
}

export interface ReportedProfileEntry {
  readonly sessionGeneration: number;
  readonly input: ProfileReport;
}

export type ReportedProfiles = Map<EnvironmentId, ReportedProfileEntry>;

export interface DueProfileReport {
  readonly environmentId: EnvironmentId;
  readonly entry: ReportedProfileEntry;
}

/** Settings decode to new arrays on every read, so equal profiles are compared field by field. */
const sameBrowserProfiles = (left: ProfileReport["profiles"], right: ProfileReport["profiles"]) =>
  left === right ||
  (left.length === right.length &&
    left.every((profile, index) => {
      const other = right[index];
      return (
        other !== undefined &&
        profile.id === other.id &&
        profile.name === other.name &&
        profile.kind === other.kind
      );
    }));

const sameReportInput = (left: ProfileReport, right: ProfileReport) =>
  sameBrowserProfiles(left.profiles, right.profiles) &&
  left.defaultProfileId === right.defaultProfileId &&
  left.recordingFrameRate === right.recordingFrameRate &&
  Equal.equals(left.defaultViewport, right.defaultViewport);

/**
 * apps/web's takeDueProfileReports: the targets, keyed by live session generation, that need
 * `input` reported, recorded in `reported`. A target leaving forgets what it was sent.
 */
export const takeDueProfileReports = (
  reported: ReportedProfiles,
  targets: ReadonlyMap<EnvironmentId, number>,
  input: ProfileReport,
): DueProfileReport[] => {
  for (const environmentId of reported.keys()) {
    if (!targets.has(environmentId)) reported.delete(environmentId);
  }
  const due: DueProfileReport[] = [];
  for (const [environmentId, sessionGeneration] of targets) {
    const last = reported.get(environmentId);
    if (last && last.sessionGeneration === sessionGeneration && sameReportInput(last.input, input))
      continue;
    const entry: ReportedProfileEntry = { sessionGeneration, input };
    reported.set(environmentId, entry);
    due.push({ environmentId, entry });
  }
  return due;
};

/**
 * Keeps every operable server browser on this client's profiles: each target is reported once
 * per session (a restarted server has forgotten them) and again when the profile settings
 * change. A failed report is sent again on the next change unless a newer one replaced it.
 */
export const runProfileReports = <E, R>(options: {
  readonly targets: Stream.Stream<ReadonlyMap<EnvironmentId, number>>;
  readonly input: Stream.Stream<ProfileReport>;
  readonly send: (environmentId: EnvironmentId, input: ProfileReport) => Effect.Effect<void, E, R>;
}) => {
  const reported: ReportedProfiles = new Map();
  return Stream.zipLatest(options.targets, options.input).pipe(
    Stream.runForEach(([targets, input]) =>
      Effect.forEach(
        takeDueProfileReports(reported, targets, input),
        ({ environmentId, entry }) =>
          options.send(environmentId, entry.input).pipe(
            Effect.catchCause(() =>
              Effect.sync(() => {
                if (reported.get(environmentId) === entry) reported.delete(environmentId);
              }),
            ),
            Effect.forkScoped,
          ),
        { discard: true },
      ),
    ),
  );
};

const sameIds = (left: ReadonlyArray<EnvironmentId>, right: ReadonlyArray<EnvironmentId>) =>
  left.length === right.length && left.every((id, index) => id === right[index]);

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const environments = yield* Environments.Environments;
    const sessions = yield* EnvironmentSessions.EnvironmentSessions;
    const servers = yield* EnvironmentServers.EnvironmentServers;
    const settings = yield* SettingsCoreApi.SettingsCoreApi;

    // 0 while the environment has no server browser, no session, or no preview access.
    const sessionGenerationOf = (environmentId: EnvironmentId) =>
      servers.config(environmentId).pipe(
        Stream.map((config) => config?.environment.capabilities.serverBrowser === true),
        Stream.changes,
        Stream.switchMap((serverBrowser) =>
          !serverBrowser
            ? Stream.succeed(0)
            : sessions.sessionGeneration(environmentId).pipe(
                Stream.changes,
                Stream.switchMap((generation) =>
                  generation === 0
                    ? Stream.succeed(0)
                    : Stream.fromEffect(
                        environments.sessionGrants(environmentId).pipe(
                          Effect.map((grants) =>
                            grants.authenticated && grants.scopes.includes(AuthPreviewOperateScope)
                              ? generation
                              : 0,
                          ),
                          Effect.orElseSucceed(() => 0),
                        ),
                      ),
                ),
              ),
        ),
        Stream.map((generation) => [environmentId, generation] as const),
      );

    // Kept across changes to the environment list, so the others are not reported again.
    const known = new Map<EnvironmentId, number>();
    const targets = environments.entries.pipe(
      Stream.map((entries) => entries.map((entry) => entry.environmentId)),
      Stream.changesWith(sameIds),
      Stream.switchMap((ids) => {
        for (const id of known.keys()) if (!ids.includes(id)) known.delete(id);
        return Stream.mergeAll(ids.map(sessionGenerationOf), { concurrency: "unbounded" }).pipe(
          Stream.map(([environmentId, generation]) => {
            known.set(environmentId, generation);
            const live = new Map<EnvironmentId, number>();
            for (const [id, count] of known) if (count > 0) live.set(id, count);
            return live;
          }),
        );
      }),
    );

    const input = settings.clientSettings.pipe(
      Stream.map((client): ProfileReport => ({
        profiles: client.browserProfiles,
        defaultProfileId: client.browserDefaultProfileId,
        recordingFrameRate: client.browserRecordingFrameRate,
        // Only the desktop app can set it, so a browser client's Fill must not replace its choice.
        defaultViewport: isElectron ? client.browserDefaultViewport : undefined,
      })),
      Stream.changesWith(sameReportInput),
    );

    yield* runProfileReports({
      targets,
      input,
      send: (environmentId, report) =>
        environments.rpc(environmentId).client.pipe(
          Effect.flatMap((client) => client[WS_METHODS.previewReportProfiles](report)),
          Effect.withSpan("BrowserProfileReporter.report"),
        ),
    }).pipe(Effect.forkScoped);
  }),
);
