import { type AtomCommandResult, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthPreviewOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ClientSettings } from "@t3tools/contracts/settings";
import * as Equal from "effect/Equal";
import * as Atom from "effect/reactivity/Atom";

import { environmentCatalog } from "~/connection/catalog";
import {
  getClientSettings,
  getClientSettingsHydratedSnapshot,
  subscribeClientSettings,
  subscribeClientSettingsHydration,
} from "~/hooks/useSettings";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentPresentations } from "~/state/presentation";
import { previewEnvironment } from "~/state/preview";
import { environmentSession, sessionHasScope } from "~/state/session";

export interface ProfileReport {
  readonly profiles: ClientSettings["browserProfiles"];
  readonly defaultProfileId: ClientSettings["browserDefaultProfileId"];
  readonly recordingFrameRate: ClientSettings["browserRecordingFrameRate"];
  readonly defaultViewport?: ClientSettings["browserDefaultViewport"] | undefined;
}

export interface ReportTarget {
  readonly sessionGeneration: number;
  readonly supportsDefaultViewport: boolean;
}

/** Server-browser environments this client may operate, keyed by live RPC session generation. */
const reportTargetsAtom = Atom.make((get) => {
  const targets = new Map<EnvironmentId, ReportTarget>();
  for (const [environmentId, config] of get(environmentPresentations.serverConfigsAtom)) {
    if (!config.environment.capabilities.serverBrowser) continue;
    const session = get(environmentSession.sessionStateAtom(environmentId));
    if (!sessionHasScope(session, AuthPreviewOperateScope)) continue;
    const sessionGeneration = get(environmentCatalog.sessionGenerationAtom(environmentId));
    if (sessionGeneration === 0) continue;
    targets.set(environmentId, {
      sessionGeneration,
      supportsDefaultViewport: config.environment.capabilities.browserDefaultViewport === true,
    });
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
    const input: ProfileReport = {
      profiles: settings.browserProfiles,
      defaultProfileId: settings.browserDefaultProfileId,
      recordingFrameRate: settings.browserRecordingFrameRate,
      defaultViewport: settings.browserDefaultViewport,
    };
    const targets = appAtomRegistry.get(reportTargetsAtom);
    void dispatchDueProfileReports(reported, targets, input, (environmentId, reportInput) =>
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
 * Returns the targets that need `settings` reported and records them in `reported`. An
 * environment that dropped out of `targets` is forgotten, so it is reported again once it
 * becomes operable.
 */
export function takeDueProfileReports(
  reported: ReportedProfiles,
  targets: ReadonlyMap<EnvironmentId, ReportTarget>,
  settings: ProfileReport,
): DueProfileReport[] {
  for (const environmentId of reported.keys()) {
    if (!targets.has(environmentId)) reported.delete(environmentId);
  }
  const due: DueProfileReport[] = [];
  for (const [environmentId, { sessionGeneration, supportsDefaultViewport }] of targets) {
    const input = supportsDefaultViewport ? settings : { ...settings, defaultViewport: undefined };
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
  targets: ReadonlyMap<EnvironmentId, ReportTarget>,
  input: ProfileReport,
  send: (
    environmentId: EnvironmentId,
    input: ProfileReport,
  ) => Promise<AtomCommandResult<unknown, unknown>>,
): Promise<void>[] {
  return takeDueProfileReports(reported, targets, input).map(({ environmentId, entry }) =>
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
    sameBrowserProfiles(left.profiles, right.profiles) &&
    left.defaultProfileId === right.defaultProfileId &&
    left.recordingFrameRate === right.recordingFrameRate &&
    Equal.equals(left.defaultViewport, right.defaultViewport)
  );
}

function sameBrowserProfiles(
  left: ProfileReport["profiles"],
  right: ProfileReport["profiles"],
): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  return left.every((profile, index) => {
    const other = right[index];
    return (
      other !== undefined &&
      profile.id === other.id &&
      profile.name === other.name &&
      profile.kind === other.kind
    );
  });
}
