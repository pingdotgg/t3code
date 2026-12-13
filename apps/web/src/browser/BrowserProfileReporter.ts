import { type AtomCommandResult, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthPreviewOperateScope, type EnvironmentId, type ProjectId } from "@t3tools/contracts";
import type { ClientSettings } from "@t3tools/contracts/settings";
import { Atom } from "effect/reactivity";

import { environmentCatalog } from "~/connection/catalog";
import { isElectron } from "~/env";
import {
  getClientSettings,
  getClientSettingsHydratedSnapshot,
  subscribeClientSettings,
  subscribeClientSettingsHydration,
} from "~/hooks/useSettings";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readProjects } from "~/state/entities";
import { environmentPresentations } from "~/state/presentation";
import { previewEnvironment } from "~/state/preview";
import { environmentProjects } from "~/state/projects";
import { environmentSnapshotAtom } from "~/state/shell";
import { environmentSession, sessionHasScope } from "~/state/session";

import { projectProfileIdsForEnvironment } from "./projectBrowserProfiles";

export interface ProfileReport {
  readonly profiles: ClientSettings["browserProfiles"];
  readonly defaultProfileId: ClientSettings["browserDefaultProfileId"];
  readonly recordingFrameRate: ClientSettings["browserRecordingFrameRate"];
  /** Left out until this client knows the environment's projects, so it erases no choice. */
  readonly projectProfileIds?: Readonly<Record<ProjectId, string>>;
}

/** Server-browser environments this client may operate, keyed by live RPC session generation. */
const reportTargetsAtom = Atom.make((get) => {
  const targets = new Map<EnvironmentId, number>();
  for (const [environmentId, config] of get(environmentPresentations.serverConfigsAtom)) {
    if (!config.environment.capabilities.serverBrowser) continue;
    const session = get(environmentSession.sessionStateAtom(environmentId));
    if (!sessionHasScope(session, AuthPreviewOperateScope)) continue;
    const sessionGeneration = get(environmentCatalog.sessionGenerationAtom(environmentId));
    if (sessionGeneration === 0) continue;
    targets.set(environmentId, sessionGeneration);
  }
  return targets;
}).pipe(Atom.withLabel("browser-profile-report-targets"));

/**
 * Keeps every operable server browser on this client's profiles. An environment is reported
 * again when a new session connects (a restarted server has forgotten them), when it becomes
 * operable, and when the profile settings change.
 */
export function startBrowserProfileReporting(): () => void {
  const reported: ReportedProfiles = new Map();
  let disposed = false;
  const report = () => {
    if (disposed || !getClientSettingsHydratedSnapshot()) return;
    const settings = getClientSettings();
    const projects = readProjects();
    // Project choices are made on desktop. Until an environment's projects load, an empty
    // map would read as "no project has a profile" and reset every choice made elsewhere.
    const inputFor = (environmentId: EnvironmentId): ProfileReport => ({
      profiles: settings.browserProfiles,
      defaultProfileId: settings.browserDefaultProfileId,
      recordingFrameRate: settings.browserRecordingFrameRate,
      ...(isElectron && appAtomRegistry.get(environmentSnapshotAtom(environmentId)) !== null
        ? { projectProfileIds: projectProfileIdsForEnvironment(settings, environmentId, projects) }
        : {}),
    });
    const targets = appAtomRegistry.get(reportTargetsAtom);
    void dispatchDueProfileReports(reported, targets, inputFor, (environmentId, reportInput) =>
      runAtomCommand(
        appAtomRegistry,
        previewEnvironment.reportProfiles,
        { environmentId, input: reportInput },
        { reportFailure: false },
      ),
    );
  };
  const unsubscribes = [
    appAtomRegistry.subscribe(reportTargetsAtom, report),
    appAtomRegistry.subscribe(environmentProjects.projectsAtom, report),
    subscribeClientSettings(report),
    subscribeClientSettingsHydration(report),
  ];
  report();
  return () => {
    disposed = true;
    for (const unsubscribe of unsubscribes) unsubscribe();
  };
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

/**
 * Returns the targets that need a report, with the input each needs, and records them in
 * `reported`. An environment that dropped out of `targets` is forgotten, so it is reported
 * again once it becomes operable.
 */
export function takeDueProfileReports(
  reported: ReportedProfiles,
  targets: ReadonlyMap<EnvironmentId, number>,
  inputFor: (environmentId: EnvironmentId) => ProfileReport,
): DueProfileReport[] {
  for (const environmentId of reported.keys()) {
    if (!targets.has(environmentId)) reported.delete(environmentId);
  }
  const due: DueProfileReport[] = [];
  for (const [environmentId, sessionGeneration] of targets) {
    const input = inputFor(environmentId);
    const last = reported.get(environmentId);
    if (last && last.sessionGeneration === sessionGeneration && sameReportInput(last.input, input))
      continue;
    const entry: ReportedProfileEntry = { sessionGeneration, input };
    reported.set(environmentId, entry);
    due.push({ environmentId, entry });
  }
  return due;
}

/** Dispatches due profile reports and clears failed entries only if no newer report superseded them. */
export function dispatchDueProfileReports(
  reported: ReportedProfiles,
  targets: ReadonlyMap<EnvironmentId, number>,
  inputFor: (environmentId: EnvironmentId) => ProfileReport,
  send: (
    environmentId: EnvironmentId,
    input: ProfileReport,
  ) => Promise<AtomCommandResult<unknown, unknown>>,
): Promise<void>[] {
  return takeDueProfileReports(reported, targets, inputFor).map(({ environmentId, entry }) =>
    send(environmentId, entry.input).then(
      (result) => {
        if (result._tag !== "Success" && reported.get(environmentId) === entry) {
          reported.delete(environmentId);
        }
      },
      () => {
        if (reported.get(environmentId) === entry) {
          reported.delete(environmentId);
        }
      },
    ),
  );
}

function sameReportInput(left: ProfileReport, right: ProfileReport): boolean {
  return (
    left.profiles === right.profiles &&
    left.defaultProfileId === right.defaultProfileId &&
    left.recordingFrameRate === right.recordingFrameRate &&
    sameProjectProfileIds(left.projectProfileIds, right.projectProfileIds)
  );
}

function sameProjectProfileIds(
  left: ProfileReport["projectProfileIds"],
  right: ProfileReport["projectProfileIds"],
): boolean {
  if (left === undefined || right === undefined) return left === right;
  const leftProjects = Object.entries(left);
  return (
    leftProjects.length === Object.keys(right).length &&
    leftProjects.every(([projectId, profileId]) => right[projectId as ProjectId] === profileId)
  );
}
