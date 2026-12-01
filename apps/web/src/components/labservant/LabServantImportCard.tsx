import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  LabServantEnabledSnapshot,
  LabServantImportCandidate,
  LabServantImportReport,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { useAtomCommand } from "../../state/use-atom-command";
import { useServerConfigs } from "../../state/entities";
import { SettingsScopeProvider } from "../settings/SettingsScopeContext";
import { useUpdateScopedSettings } from "../settings/useScopedSettings";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
import { labservantAct, labservantRead } from "./labservantState";
import { LabServantRelativeTime, reportLabServantFailure } from "./labservantUi";

const NO_SCOPE_CHANGE = () => {};

/** Brings LS Manager's environments over: pick its state file, check with a dry run, then import. */
export function LabServantImportCard({
  environmentId,
  snapshot,
}: {
  readonly environmentId: EnvironmentId;
  readonly snapshot: LabServantEnabledSnapshot;
}) {
  return (
    <SettingsScopeProvider
      search={{ machine: environmentId }}
      singleEnvironment
      onChange={NO_SCOPE_CHANGE}
    >
      <ImportCard environmentId={environmentId} snapshot={snapshot} />
    </SettingsScopeProvider>
  );
}

function ImportCard({
  environmentId,
  snapshot,
}: {
  readonly environmentId: EnvironmentId;
  readonly snapshot: LabServantEnabledSnapshot;
}) {
  const gt = useGT();
  const read = useAtomCommand(labservantRead, { reportFailure: false });
  const act = useAtomCommand(labservantAct, { reportFailure: false });
  const canAct = useAtomValue(labservantAct.permissionAtom(environmentId));
  const settings = useServerConfigs().get(environmentId)?.settings.labservant;
  const updateSettings = useUpdateScopedSettings();
  const [candidates, setCandidates] = useState<ReadonlyArray<LabServantImportCandidate> | null>(
    null,
  );
  const [picked, setPicked] = useState<string | null>(null);
  const [report, setReport] = useState<LabServantImportReport | null>(null);
  const [busy, setBusy] = useState(false);
  // State files outside LS Manager's usual folders, typed by the person.
  const [typedPaths, setTypedPaths] = useState<ReadonlyArray<string>>([]);
  const [typed, setTyped] = useState("");
  const [typedMissing, setTypedMissing] = useState(false);
  // Only the newest lookup applies: an older one landing last would drop a typed file.
  const lookups = useRef(0);
  const lookupCandidates = (target: EnvironmentId, paths: ReadonlyArray<string>) => {
    const lookup = ++lookups.current;
    return read({
      environmentId: target,
      input: { _tag: "importCandidates", paths: [...paths] },
    }).then((result) => {
      if (lookup !== lookups.current) return "stale" as const;
      if (result._tag === "Success" && result.value._tag === "importCandidates")
        return result.value;
      reportLabServantFailure(gt("Could not look for LS Manager's state"), result);
      return null;
    });
  };
  const load = useEffectEvent((target: EnvironmentId) => {
    void lookupCandidates(target, typedPaths).then((found) => {
      if (found === "stale") return;
      setCandidates((current) => found?.candidates ?? current ?? []);
      if (found !== null) setPicked((current) => current ?? found.defaultPath);
    });
  });
  const lookAt = async () => {
    const stateFile = typed.trim();
    if (stateFile === "") return;
    const paths = typedPaths.includes(stateFile) ? typedPaths : [...typedPaths, stateFile];
    setTypedPaths(paths);
    const found = await lookupCandidates(environmentId, paths);
    if (found === null || found === "stale") return;
    setCandidates(found.candidates);
    const offered = found.candidates.some((entry) => entry.path === stateFile);
    setTypedMissing(!offered);
    if (!offered) return;
    setPicked(stateFile);
    setReport(null);
    setTyped("");
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- lists LS Manager's state files on the server when the card shows
  useEffect(() => load(environmentId), [environmentId]);

  const candidate = candidates?.find((entry) => entry.path === picked) ?? null;
  const missingFolders =
    settings !== undefined && (settings.sourcePath === "" || settings.environmentsRoot === "");
  const canPrefill =
    candidate !== null &&
    missingFolders &&
    (candidate.inferredRoot !== null || candidate.inferredSource !== null);
  const reportFits = report !== null && report.stateFile === candidate?.path;
  const ready =
    candidate !== null &&
    !candidate.lockHeld &&
    snapshot.configured.ok &&
    reportFits &&
    report.mismatches.length === 0;

  const run = async (dryRun: boolean) => {
    if (candidate === null || busy) return;
    setBusy(true);
    const result = await act({
      environmentId,
      input: { _tag: "import", stateFile: candidate.path, dryRun },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      return reportLabServantFailure(
        dryRun ? gt("The dry run failed") : gt("Could not import"),
        result,
      );
    }
    if (result.value._tag !== "import") return;
    setReport(result.value.report);
    if (!dryRun && result.value.report.imported) {
      toastManager.add({
        type: "success",
        title: gt("{count, plural, one {Imported # environment} other {Imported # environments}}", {
          count: result.value.report.environments,
        }),
      });
    }
  };
  const prefill = () => {
    if (candidate === null || settings === undefined) return;
    updateSettings({
      labservant: {
        ...(settings.sourcePath === "" && candidate.inferredSource !== null
          ? { sourcePath: candidate.inferredSource }
          : {}),
        ...(settings.environmentsRoot === "" && candidate.inferredRoot !== null
          ? { environmentsRoot: candidate.inferredRoot }
          : {}),
      },
    });
  };

  return (
    <div className="scrollbar-gutter-both flex min-h-0 flex-1 items-start justify-center overflow-y-auto p-6">
      <section
        aria-label={gt("Import from LS Manager")}
        className="w-full max-w-xl rounded-xl border bg-card p-5 text-sm shadow-xs/5"
      >
        <h2 className="text-base font-semibold">
          <T>Import from LS Manager</T>
        </h2>
        <p className="mt-1 text-muted-foreground">
          <T>
            Bring LS Manager's environments, their databases and recent jobs here. LS Manager's own
            file is only read, never changed.
          </T>
        </p>

        {candidates === null ? (
          <p className="mt-4 text-xs text-muted-foreground" role="status">
            <T>Looking for LS Manager's state…</T>
          </p>
        ) : candidates.length === 0 ? (
          <p className="mt-4 text-xs text-muted-foreground">
            <T>No LS Manager state was found on this server. Create a new environment instead.</T>
          </p>
        ) : (
          <div className="mt-4 flex flex-col gap-3">
            <Select
              value={picked}
              onValueChange={(value) => {
                setPicked(value);
                setReport(null);
              }}
            >
              <SelectTrigger size="sm" aria-label={gt("LS Manager state file")}>
                <SelectValue>
                  <span className="truncate font-mono text-xs">{picked ?? gt("Pick a file")}</span>
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {candidates.map((entry) => (
                  <SelectItem key={entry.path} value={entry.path}>
                    <span className="flex min-w-0 flex-col">
                      <span className="truncate font-mono text-xs">{entry.path}</span>
                      <span className="text-muted-foreground text-xs">
                        {gt(
                          "{count, plural, one {# environment} other {# environments}} · version {version}",
                          { count: entry.environments, version: entry.version },
                        )}
                      </span>
                    </span>
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>

            {candidate === null ? null : (
              <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
                <dt className="text-muted-foreground">
                  <T>Environments</T>
                </dt>
                <dd>{candidate.environments}</dd>
                <dt className="text-muted-foreground">
                  <T>Changed</T>
                </dt>
                <dd>
                  <LabServantRelativeTime value={candidate.modifiedAt} />
                </dd>
                <dt className="text-muted-foreground">
                  <T>Environments folder</T>
                </dt>
                <dd className="truncate font-mono">{candidate.inferredRoot ?? gt("Not found")}</dd>
                <dt className="text-muted-foreground">
                  <T>Source checkout</T>
                </dt>
                <dd className="truncate font-mono">
                  {candidate.inferredSource ?? gt("Not found")}
                </dd>
              </dl>
            )}

            {candidate?.lockHeld ? (
              <p role="alert" className="text-xs text-warning-foreground">
                <T>LS Manager is still running. Quit it, then import.</T>
              </p>
            ) : null}

            {canPrefill ? (
              <div className="flex items-center gap-3 rounded-lg bg-muted/48 px-3 py-2 text-xs">
                <span className="min-w-0 flex-1 text-muted-foreground">
                  <T>LabServant's folders aren't set. Use the ones LS Manager recorded?</T>
                </span>
                <Button size="xs" variant="outline" disabled={busy} onClick={prefill}>
                  <T>Use these folders</T>
                </Button>
              </div>
            ) : !snapshot.configured.ok && snapshot.configured.problem !== undefined ? (
              <p role="alert" className="text-xs text-destructive-foreground">
                {snapshot.configured.problem}
              </p>
            ) : null}

            {reportFits ? <ImportReport report={report} /> : null}

            <div className="flex justify-end gap-2 pt-1">
              <Button
                size="sm"
                variant="outline"
                disabled={candidate === null || candidate.lockHeld || busy || !canAct}
                onClick={() => void run(true)}
              >
                <T>Dry run</T>
              </Button>
              <Button
                size="sm"
                disabled={!ready || busy || !canAct || report?.imported === true}
                onClick={() => void run(false)}
              >
                <T>Import</T>
              </Button>
            </div>
          </div>
        )}
        <form
          className="mt-4 flex flex-col gap-1.5 border-t pt-4"
          onSubmit={(event) => {
            event.preventDefault();
            void lookAt();
          }}
        >
          <div className="flex gap-2">
            <Input
              size="sm"
              className="min-w-0 flex-1"
              value={typed}
              onChange={(event) => {
                setTyped(event.target.value);
                setTypedMissing(false);
              }}
              placeholder="/path/to/state.json"
              aria-label={gt("Another LS Manager state file")}
            />
            <Button size="sm" variant="outline" type="submit" disabled={typed.trim() === ""}>
              <T context="verb, button, look for a file at the typed path">Look</T>
            </Button>
          </div>
          {typedMissing ? (
            <p role="alert" className="text-xs text-destructive-foreground">
              <T>No readable LS Manager state file at that absolute path.</T>
            </p>
          ) : (
            <p className="text-xs text-muted-foreground">
              <T>Is LS Manager's state somewhere else? Enter the full path of its state.json.</T>
            </p>
          )}
        </form>
      </section>
    </div>
  );
}

function ImportReport({ report }: { readonly report: LabServantImportReport }) {
  const gt = useGT();
  // The same names the Preferences view shows.
  const settingLabels: Record<string, string> = {
    defaultClient: gt("Default client"),
    cloneProfile: gt("Database copy"),
    phpVersion: gt("PHP version"),
    adminUser: gt("Admin user"),
    startAfterCreate: gt("Start the dev stack after create"),
    notifyOnJobEnd: gt("Notify when a job ends"),
  };
  const settings = report.settings.map((name) => settingLabels[name] ?? name).join(", ");
  return (
    <div className="flex flex-col gap-1.5 rounded-lg border px-3 py-2 text-xs" role="status">
      <p>
        {report.imported
          ? gt(
              "{environments, plural, one {Imported # environment} other {Imported # environments}} and {jobs, plural, one {# job} other {# jobs}}.",
              { environments: report.environments, jobs: report.jobs },
            )
          : gt(
              "{environments, plural, one {# environment} other {# environments}} and {jobs, plural, one {# job} other {# jobs}} would be imported.",
              { environments: report.environments, jobs: report.jobs },
            )}
      </p>
      {report.settings.length === 0 ? null : (
        <p className="text-muted-foreground">
          {report.imported ? (
            <T>
              Preferences copied: <Var>{settings}</Var>
            </T>
          ) : (
            <T>
              Preferences to copy: <Var>{settings}</Var>
            </T>
          )}
        </p>
      )}
      {report.mismatches.length === 0 ? null : (
        <div className="text-destructive-foreground">
          <p>
            <T>These aren't in the environments folder, so nothing can be imported yet:</T>
          </p>
          <ul className="mt-1 list-disc ps-4 font-mono">
            {report.mismatches.map((mismatch) => (
              <li key={mismatch.name} className="break-all">
                {gt("{path} (expected {expected})", {
                  path: mismatch.path,
                  expected: mismatch.expected,
                })}
              </li>
            ))}
          </ul>
        </div>
      )}
      {report.failedMarkers.length === 0 ? null : (
        <p className="text-warning-foreground">
          <T>
            Imported as needing attention, their ownership marker is missing:{" "}
            <Var>{report.failedMarkers.join(", ")}</Var>
          </T>
        </p>
      )}
    </div>
  );
}
