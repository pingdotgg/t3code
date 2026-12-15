import type {
  StorageCleanupReport,
  StorageCleanupSettings,
  WorktreeCleanupRules,
} from "@t3tools/contracts";
import { resolvePastedPath } from "@t3tools/shared/path";
import type { UiTranslator } from "@t3tools/shared/uiLocale";
import {
  mergedWorktreeCleanupState,
  resolveWorktreeCleanup,
} from "@t3tools/shared/projectSettings";
import { useRef, useState } from "react";
import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { formatBytes } from "../../lib/formatBytes";
import { useUiTranslation } from "../../hooks/useUiTranslation";
import { environmentAtomList, environmentIdsKey } from "../../state/environmentAtomList";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatRelativeElapsed, relativeTimeElapsedMs } from "../../timestampFormat";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useDebouncedValue } from "../../state/queries";
import { AnimatedHeight } from "../AnimatedHeight";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { T, useGT, plural, part } from "gt-react";
import { useFormattingLocale } from "../../i18n/I18nProvider";

import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import {
  NumberField,
  NumberFieldDecrement,
  NumberFieldGroup,
  NumberFieldIncrement,
  NumberFieldInput,
} from "../ui/number-field";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { DatabaseStorageNotice } from "./DatabaseStorageNotice";
import { AdvancedSettings } from "./AdvancedSettings";
import { FoldedSettingsSection } from "./FoldedSettingsSection";
import { SettingsScopeNotice } from "./SettingsScopeNotice";
import { SettingsGroup } from "./SettingsGroup";
import type { ScopedSettingsTarget } from "./scopedSettings";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import {
  useClearScopedSettings,
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";
import { settingsScopeEnvironmentLabel } from "./settingsScopeAxis";
import { commitNumberFieldOnEnter } from "./commitNumberFieldOnEnter";

export function WorktreesDirectoryRow() {
  const t = useUiTranslation();
  const setting = useSearchableSetting();
  const gt = useGT();
  const { connectedEnvironments, targets } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["worktreesDirectory"]);
  const edited = useRef(false);
  const draft = useRef("");
  if (
    connectedEnvironments.some(
      (environment) =>
        environment.serverConfig?.environment.capabilities.worktreesDirectory !== true,
    )
  )
    return null;
  const scopeKey = targets.map((target) => target.environmentId).join(",");

  return (
    <SettingsRow
      {...setting("storage-worktrees-location")}
      description={gt`Folder where new worktrees are created, on any drive, such as D:\\worktrees or ~/worktrees. Existing worktrees stay where they are. Leave empty to use the T3 home folder.`}
      serverScoped
      settingKeys={["worktreesDirectory"]}
      resetAction={
        mixed || settings.worktreesDirectory !== "" ? (
          <SettingResetButton
            ariaLabel={gt`Reset worktree location to default`}
            onClick={() => updateSettings({ worktreesDirectory: "" })}
          />
        ) : null
      }
      control={
        <Input
          key={`${scopeKey}:${mixed}:${settings.worktreesDirectory}`}
          aria-label={t("Worktree location")}
          autoCapitalize="none"
          spellCheck={false}
          placeholder={t(mixed ? "Mixed" : "Default")}
          defaultValue={mixed ? "" : settings.worktreesDirectory}
          onFocus={(event) => {
            draft.current = event.target.value;
          }}
          onChange={(event) => {
            edited.current = true;
            draft.current = resolvePastedPath(draft.current, event.target.value);
            event.target.value = draft.current;
          }}
          onBlur={(event) => {
            const value = event.target.value.trim();
            if (edited.current && (mixed || value !== settings.worktreesDirectory))
              updateSettings({ worktreesDirectory: value });
            edited.current = false;
          }}
        />
      }
    />
  );
}

type SaveOptions = Parameters<ReturnType<typeof useUpdateScopedSettings>>[1];

function RetentionControl({
  label,
  value,
  onChange,
  minimum = 1,
}: {
  label: string;
  value: number | null;
  onChange: (value: number | null, onFailed: () => void) => void;
  minimum?: number;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState(value);
  const [savedValue, setSavedValue] = useState(value);
  // Saving an age can start a cleanup sweep, so turning a rule on only opens a draft.
  // While its first save is in flight this holds that submission.
  const [enabling, setEnabling] = useState<"draft" | "edited" | { days: number } | null>(null);
  // Holds an age until Enter or focus leaves the row: one edited before focus moved to the
  // switch, so switching off never saves it first, or one stepped toward a rule's first age,
  // so raising it from 8 never saves a shorter age on the way.
  const [held, setHeld] = useState(false);
  // Hides a saved rule's age once it is switched off, so no blur can save it after null.
  const [switchedOff, setSwitchedOff] = useState(false);
  const [edited, setEdited] = useState(false);
  // Base UI NumberField keeps unparseable text (""/"+") internally, so Escape remounts it.
  const [resetKey, setResetKey] = useState(0);
  if (savedValue !== value) {
    setSavedValue(value);
    setDraft(value);
    setEnabling(null);
    setHeld(false);
    setSwitchedOff(false);
  }
  const pending = typeof enabling === "object" ? enabling : null;
  const on = (value !== null && !switchedOff) || enabling !== null;
  if (!on && edited) setEdited(false);
  const row = useRef<HTMLDivElement>(null);
  const refocusInput = useRef(false);

  const commit = (next: number) => {
    const days = Math.min(3650, Math.max(minimum, Math.round(next)));
    setDraft(days);
    setHeld(false);
    if (days === pending?.days) return;
    if (value !== null) {
      onChange(days, () => {});
      return;
    }
    const submission = { days };
    setEnabling(submission);
    onChange(days, () => setEnabling((current) => (current === submission ? null : current)));
  };

  const switchOff = () => {
    setDraft(value);
    setHeld(false);
    setEnabling(null);
    if (value === null && pending === null) return;
    setSwitchedOff(true);
    onChange(null, () => setSwitchedOff(false));
  };

  return (
    <div
      ref={row}
      className="flex items-center gap-3"
      onBlur={(event) => {
        if (event.currentTarget.contains(event.relatedTarget)) return;
        if (held && draft !== null) commit(draft);
        else setEnabling((current) => (typeof current === "string" ? null : current));
      }}
      onKeyDown={(event) => {
        if (
          event.key !== "Escape" ||
          event.nativeEvent.isComposing ||
          event.keyCode === 229 ||
          (!held && !edited && typeof enabling !== "string")
        ) {
          return;
        }
        // An unhandled Escape closes the settings page.
        event.preventDefault();
        event.stopPropagation();
        setDraft(pending?.days ?? value);
        setHeld(false);
        setEdited(false);
        setEnabling((current) => (typeof current === "string" ? null : current));
        if (edited && typeof enabling !== "string") {
          refocusInput.current = event.target instanceof HTMLInputElement;
          setResetKey((current) => current + 1);
        }
      }}
    >
      {on ? (
        <NumberField
          key={resetKey}
          value={draft}
          min={minimum}
          max={3650}
          step={1}
          size="sm"
          className="w-auto"
          onValueChange={(next, { reason }) => {
            setDraft(next);
            if (reason === "input-paste") setEdited(true);
            setEnabling((current) => (current === "draft" ? "edited" : current));
          }}
          onValueCommitted={(next, { reason, event }) => {
            setEdited(false);
            if (next === null) setDraft(value);
            else if (
              reason === "input-blur"
                ? event instanceof FocusEvent &&
                  event.relatedTarget instanceof Node &&
                  row.current?.contains(event.relatedTarget)
                : value === null
            ) {
              setDraft(next);
              setHeld(true);
            } else commit(next);
          }}
        >
          <NumberFieldGroup>
            <NumberFieldDecrement aria-label={gt`Decrease ${{ label }}`} />
            <NumberFieldInput
              ref={(node) => {
                if (!node || !refocusInput.current) return;
                refocusInput.current = false;
                node.focus();
                node.select();
              }}
              aria-label={gt`${{ label }} in days`}
              autoFocus={value === null}
              size={5}
              className="w-auto grow-0 text-right"
              // Any typed or pasted edit replaces a held age: NumberField commits it on blur itself,
              // and text it cannot parse yet must not leave the held age to be saved.
              onChange={() => {
                setHeld(false);
                setEdited(true);
              }}
              onPaste={() => setHeld(false)}
              onBlur={() => setEdited(false)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) {
                  // Base UI's Escape dismiss skips isComposing, not a bare keyCode 229 from an IME.
                  if (event.key === "Escape") event.stopPropagation();
                  return;
                }
                if (event.key === "Enter") {
                  // Blurring lets NumberField parse the visible text and commit it once. It
                  // skips an unedited value, so an untouched draft is committed here.
                  const input = event.currentTarget;
                  const shown =
                    draft !== null && input.value === new Intl.NumberFormat().format(draft);
                  if (enabling === "draft" && shown) commit(draft);
                  commitNumberFieldOnEnter(event);
                }
              }}
            />
            <span aria-hidden="true" className="self-center pr-2 text-xs">
              {gt`${plural({ count: draft ?? 0 }, { one: "day", other: "days" })}`}
            </span>
            <NumberFieldIncrement aria-label={gt`Increase ${{ label }}`} />
          </NumberFieldGroup>
        </NumberField>
      ) : (
        <span className="text-xs text-muted-foreground">
          <T>Off</T>
        </span>
      )}
      <Switch
        aria-label={label}
        checked={on}
        // Keeps focus in the age field, so switching off never commits an edited age first.
        onMouseDown={(event) => event.preventDefault()}
        onCheckedChange={(enabled) => {
          if (enabled) {
            setDraft(8);
            setEnabling("draft");
          } else switchOff();
        }}
      />
    </div>
  );
}

const KEEP_WHEN_LABELS = {
  "any-local-files": "Any local files",
  "uncommitted-changes": "Uncommitted changes",
  "tracked-changes": "Edited tracked files",
} as const;

function lastRunSummary(
  entries: readonly { readonly label: string; readonly counts: string }[],
  machineCount: number,
  t: UiTranslator,
) {
  const first = entries[0];
  if (!first) return "";
  if (machineCount <= 1) return first.counts;
  if (entries.length === machineCount && entries.every((entry) => entry.counts === first.counts)) {
    return t("{counts} on every machine", { counts: first.counts });
  }
  return entries.map((entry) => `${entry.label}: ${entry.counts}`).join(" · ");
}

export function CleanupResults({
  report,
  environmentLabel,
}: {
  report: StorageCleanupReport;
  environmentLabel: string;
}) {
  const t = useUiTranslation();
  const gt = useGT();
  const locale = useFormattingLocale();
  return (
    <>
      {report.entries.map((entry, index) => {
        const name =
          entry.kind === "worktree"
            ? ((entry.threadId === null
                ? entry.path
                : entry.path?.split(/[\\/]/).findLast(Boolean)) ?? t("Worktrees"))
            : entry.kind === "branch"
              ? (entry.path ?? t("Local branch"))
              : entry.kind === "logs"
                ? t("Rotated logs")
                : t("Browser artifacts");
        return (
          <SettingsRow
            key={`${entry.path ?? entry.kind}:${entry.threadId ?? index}`}
            title={<span className="wrap-anywhere select-text">{name}</span>}
            description={
              <span className="block space-y-2 wrap-anywhere select-text">
                <span className={`block ${entry.outcome === "failed" ? "text-destructive" : ""}`}>
                  {t(entry.reason)}
                </span>
                <span className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 border-l border-border/60 pl-3">
                  <span>{t("Machine")}</span>
                  <span className="text-foreground/80">{environmentLabel}</span>
                  {entry.projectPath && (
                    <>
                      <span>{t("Project")}</span>
                      <code className="text-foreground/80">{entry.projectPath}</code>
                    </>
                  )}
                  {entry.path && (
                    <>
                      <span>{t("Folder")}</span>
                      <code className="text-foreground/80">{entry.path}</code>
                    </>
                  )}
                  {entry.threadTitle && (
                    <>
                      <span>{t("Thread")}</span>
                      <span>{entry.threadTitle}</span>
                    </>
                  )}
                </span>
              </span>
            }
            control={
              (entry.outcome === "removed" ||
                (entry.outcome === "kept" && entry.bytes !== null)) && (
                <span className="text-xs text-muted-foreground">
                  {[
                    entry.kind !== "worktree" && entry.files !== null
                      ? gt`${plural(
                          { count: entry.files },
                          {
                            one: part`${{ formatted: entry.files.toLocaleString(locale) }} file`,
                            other: part`${{ formatted: entry.files.toLocaleString(locale) }} files`,
                          },
                        )}`
                      : null,
                    entry.bytes !== null ? formatBytes(entry.bytes) : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
              )
            }
          />
        );
      })}
      {report.omittedCount > 0 && (
        <p className="px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
          {gt`${plural(
            { omitted: report.omittedCount },
            {
              one: part`${{ environment: environmentLabel }}: ${{ count: report.omittedCount.toLocaleString(locale) }} more result.`,
              other: part`${{ environment: environmentLabel }}: ${{ count: report.omittedCount.toLocaleString(locale) }} more results.`,
            },
          )}`}
        </p>
      )}
      {report.entries.length === 0 && report.omittedCount === 0 && (
        <p className="px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
          {environmentLabel}: {t("Nothing needed cleanup.")}
        </p>
      )}
    </>
  );
}

const storageCleanupReportsAtom = environmentAtomList(
  "web-storage-cleanup-reports",
  (environmentId) => serverEnvironment.storageCleanupReport({ environmentId, input: {} }),
);
const storageCleanupPermissionsAtom = environmentAtomList(
  "web-storage-cleanup-permissions",
  serverEnvironment.runStorageCleanup.permissionAtom,
);

function CleanupSection() {
  const t = useUiTranslation();
  const setting = useSearchableSetting();
  const gt = useGT();
  const nowMinute = useNowMinute();
  const nowMs = Date.parse(`${nowMinute}:00.000Z`);
  const { connectedEnvironments } = useSettingsScope();
  const [pending, setPending] = useState(false);
  const run = useAtomCommand(serverEnvironment.runStorageCleanup);
  const supported = connectedEnvironments.filter(
    (environment) => environment.serverConfig?.environment.capabilities.storageCleanupRun === true,
  );
  const supportedIds = supported.map(({ environmentId }) => environmentId);
  const reports = useAtomValue(storageCleanupReportsAtom(environmentIdsKey(supportedIds)));
  const permissions = useAtomValue(storageCleanupPermissionsAtom(environmentIdsKey(supportedIds)));
  const state = supportedIds.map((environmentId, index) => {
    const query = reports[index]!;
    return {
      environmentId,
      allowed: permissions[index]!,
      report: query._tag === "Success" ? query.value : null,
      loading: query.waiting,
      failed: query._tag === "Failure",
    };
  });
  const hasRules = supported.some((environment) => {
    const settings = environment.serverConfig?.settings;
    if (!settings) return false;
    const enabled = (rules: WorktreeCleanupRules) =>
      rules.worktreeAfterDays !== null ||
      rules.worktreeSettledAfterDays !== null ||
      rules.worktreeSubagentSettledAfterDays !== null ||
      rules.worktreeOnMerge ||
      rules.worktreeOnDelete ||
      rules.worktreeUnchanged;
    return (
      settings.autoDeleteMergedBranches ||
      settings.storageCleanup.browserArtifactsAfterDays !== null ||
      settings.storageCleanup.logsAfterDays !== null ||
      enabled(resolveWorktreeCleanup(settings, null)) ||
      Object.values(settings.projectSettingsOverrides).some(
        (override) =>
          override.autoDeleteMergedBranches === true ||
          (override.worktreeCleanup?.mode === "custom" && enabled(override.worktreeCleanup.rules)),
      )
    );
  });
  if (supported.length === 0) return null;
  const summaries = supported.map((environment) => {
    const query = state.find((entry) => entry.environmentId === environment.environmentId);
    const report = query?.report ?? null;
    const elapsed = report ? relativeTimeElapsedMs(report.finishedAt, nowMs) : null;
    const relative = elapsed === null ? null : formatRelativeElapsed(elapsed, t);
    const time = relative
      ? relative.suffix
        ? `${relative.value} ${relative.suffix}`
        : relative.value
      : "";
    return {
      environment,
      report,
      label: settingsScopeEnvironmentLabel(environment, connectedEnvironments),
      counts: report
        ? `${t("{removed} removed, {kept} kept", { removed: report.counts.removed, kept: report.counts.kept })}${report.counts.failed > 0 ? t(", {count} failed", { count: report.counts.failed }) : ""}`
        : "",
      description: report
        ? `${t("Last run {time}. {size} recovered.", { time, size: formatBytes(report.bytesFreed) })}${report.counts.failed > 0 ? t(report.counts.failed === 1 ? " {count} item couldn't be removed." : " {count} items couldn't be removed.", { count: report.counts.failed }) : ""}`
        : query?.failed
          ? gt`Could not load the last run.`
          : query?.loading
            ? gt`Loading last run…`
            : gt`Cleanup hasn't run yet.`,
    };
  });
  const deleteNow = async () => {
    if (pending) return;
    setPending(true);
    await Promise.all(
      supported
        .filter((environment) =>
          state.some((entry) => entry.environmentId === environment.environmentId && entry.allowed),
        )
        .map(async (environment) => {
          const result = await run({ environmentId: environment.environmentId, input: {} });
          if (result._tag === "Success") {
            const failures = result.value.entries.filter((entry) => entry.outcome === "failed");
            if (failures.length > 0)
              toastManager.add({
                type: "error",
                title: gt`Cleanup failed on ${{ label: environment.label }}`,
                description: failures[0]!.reason,
              });
          } else if (!isAtomCommandInterrupted(result)) {
            toastManager.add({
              type: "error",
              title: gt`Could not run cleanup on ${{ label: environment.label }}`,
              description: String(squashAtomCommandFailure(result)),
            });
          }
        }),
    ).finally(() => setPending(false));
  };
  return (
    <SettingsSection id="storage-cleanup" title={t("Cleanup")} variant="plain">
      <SettingsGroup>
        <SettingsRow
          {...setting("storage-delete-now")}
          description={
            <span>
              {!hasRules
                ? gt`Turn on a cleanup rule to use this.`
                : summaries.map(({ environment, label, description }) => (
                    <span key={environment.environmentId} className="block">
                      {supported.length > 1 ? `${label}: ` : ""}
                      {description}
                    </span>
                  ))}
            </span>
          }
          control={
            <Button
              variant="outline"
              size="sm"
              disabled={pending || !hasRules || !state.some((entry) => entry.allowed)}
              onClick={() => void deleteNow()}
            >
              {pending ? gt`Deleting…` : gt`Delete now`}
            </Button>
          }
        />
      </SettingsGroup>
      {summaries.some(({ report }) => report !== null) && (
        <FoldedSettingsSection
          id="storage-cleanup-last-run"
          title={t("Last run")}
          headerPlacement="inside"
          summary={lastRunSummary(
            summaries.filter(({ report }) => report !== null),
            connectedEnvironments.length,
            t,
          )}
        >
          {summaries.map(
            ({ environment, label, report }) =>
              report && (
                <CleanupResults
                  key={environment.environmentId}
                  report={report}
                  environmentLabel={label}
                />
              ),
          )}
        </FoldedSettingsSection>
      )}
    </SettingsSection>
  );
}

function supportsStorageCleanup(
  environments: ReadonlyArray<{
    readonly serverConfig: {
      readonly environment: { readonly capabilities: { readonly storageCleanup?: boolean } };
    } | null;
  }>,
) {
  return environments.every(
    (environment) => environment.serverConfig?.environment.capabilities.storageCleanup === true,
  );
}

/** Narrows a mixed selection to the machines that support cleanup. */
function StorageCleanupScopeNotice() {
  const t = useUiTranslation();
  const { connectedEnvironments } = useSettingsScope();
  return (
    <SettingsScopeNotice
      inline
      target="environment"
      eligibleEnvironmentIds={connectedEnvironments
        .filter(
          (environment) =>
            environment.serverConfig?.environment.capabilities.storageCleanup === true,
        )
        .map((environment) => environment.environmentId)}
    >
      {t(
        "Update the selected environments to use storage cleanup, or choose a machine that supports it.",
      )}
    </SettingsScopeNotice>
  );
}

export function WorktreeCleanupSection() {
  const t = useUiTranslation();
  const setting = useSearchableSetting();
  const gt = useGT();
  const { scope, environments, connectedEnvironments, targets, target } = useSettingsScope();
  const scopedSettings = useScopedSettings();
  const isProjectScope = scope.kind === "project" || scope.kind === "checkout";
  const settings = {
    ...scopedSettings.storageCleanup,
    ...resolveWorktreeCleanup(scopedSettings, null),
  };
  const projectMode = (entry: ScopedSettingsTarget | null) =>
    entry?.sources.worktreeCleanup === "project"
      ? (entry.settings.worktreeCleanup?.mode ?? "inherit")
      : "inherit";
  const mode = projectMode(target);
  const mixedModes = targets.some((entry) => projectMode(entry) !== mode);
  const updateSettings = useUpdateScopedSettings();
  const clearSettings = useClearScopedSettings();
  const mergedCleanup = mergedWorktreeCleanupState(scopedSettings);
  const mergedCleanupMixed =
    mergedCleanup.mixed ||
    targets.some((entry) => {
      const state = mergedWorktreeCleanupState(entry.settings);
      return state.mixed || state.checked !== mergedCleanup.checked;
    });
  const ruleStatus = (key: keyof StorageCleanupSettings) =>
    targets.some(
      (target) =>
        ({ ...target.settings.storageCleanup, ...resolveWorktreeCleanup(target.settings, null) })[
          key
        ] !== settings[key],
    )
      ? t("Mixed across selected machines")
      : undefined;
  // A policy locks these through worktreeCleanup, which also reaches each project's own rules.
  const lockablePath = (key: keyof WorktreeCleanupRules) =>
    isProjectScope ? ["worktreeCleanup"] : ["worktreeCleanup", `storageCleanup.${key}`];
  const update = (patch: Partial<StorageCleanupSettings>, options?: SaveOptions) =>
    updateSettings({ storageCleanup: patch }, options);
  const updateWorktree = (patch: Partial<WorktreeCleanupRules>, options?: SaveOptions) =>
    isProjectScope
      ? updateSettings({ worktreeCleanup: { mode: "custom", rules: patch } }, options)
      : update(patch, options);

  if (
    isProjectScope &&
    connectedEnvironments.some(
      (environment) =>
        environment.serverConfig?.environment.capabilities.projectWorktreeCleanup !== true,
    )
  ) {
    return (
      <SettingsSection id="storage-worktrees" title={t("Cleanup")} variant="plain">
        <SettingsScopeNotice inline target="all">
          {t("Update the selected machines to configure project worktree cleanup.")}
        </SettingsScopeNotice>
      </SettingsSection>
    );
  }
  if (!supportsStorageCleanup(connectedEnvironments)) {
    return (
      <SettingsSection id="storage-worktrees" title={t("Cleanup")} variant="plain">
        <StorageCleanupScopeNotice />
      </SettingsSection>
    );
  }

  return (
    <SettingsSection id="storage-worktrees" title={t("Cleanup")}>
      <>
        <SettingsRow
          {...setting("auto-delete-merged-branches")}
          description={t(
            "Automatically remove merged local branches and managed worktrees after they stop being used. Keeps external worktrees, project checkouts, uncommitted changes, locked worktrees, active provider sessions, and remote branches.",
          )}
          serverScoped={!isProjectScope}
          settingKeys={isProjectScope ? [] : ["autoDeleteMergedBranches", "worktreeCleanup"]}
          mixed={mergedCleanupMixed}
          resetAction={
            mergedCleanup.checked || mergedCleanupMixed ? (
              <SettingResetButton
                ariaLabel={t("Reset {label} to default", {
                  label: t("Automatically delete merged branches and worktrees"),
                })}
                onClick={() => updateSettings({ autoDeleteMergedBranches: false })}
              />
            ) : null
          }
          control={
            <Switch
              aria-label={t("Automatically delete merged branches and worktrees")}
              mixed={mergedCleanupMixed}
              checked={mergedCleanup.checked}
              onCheckedChange={(autoDeleteMergedBranches) =>
                updateSettings({ autoDeleteMergedBranches })
              }
            />
          }
        />
        {isProjectScope && (
          <SettingsRow
            title={t("Automatic worktree cleanup")}
            description={
              mode === "off"
                ? gt`Keep this project's worktrees until you delete them manually.`
                : mode === "custom"
                  ? gt`Use these rules for this project.`
                  : gt`Use each machine's worktree cleanup settings.`
            }
            serverScoped
            settingKeys={["worktreeCleanup"]}
            mixed={mixedModes}
            control={
              <Select
                value={mixedModes ? null : mode}
                onValueChange={(next) => {
                  if (next === "inherit")
                    clearSettings(["worktreeCleanup", "autoDeleteMergedBranches"]);
                  else if (next === "off") updateSettings({ worktreeCleanup: { mode: "off" } });
                  else if (next === "custom")
                    updateSettings({ worktreeCleanup: { mode: "custom", rules: {} } });
                }}
              >
                <SelectTrigger size="sm" aria-label={t("Automatic worktree cleanup")}>
                  <SelectValue>
                    {t(
                      mixedModes
                        ? "Mixed"
                        : mode === "inherit"
                          ? "Inherit"
                          : mode === "off"
                            ? "Off"
                            : "Custom",
                    )}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  <SelectItem value="inherit">{t("Inherit")}</SelectItem>
                  <SelectItem value="off">{t("Off")}</SelectItem>
                  <SelectItem value="custom">{t("Custom")}</SelectItem>
                </SelectPopup>
              </Select>
            }
          />
        )}
        {(!isProjectScope || (!mixedModes && mode === "custom")) && (
          <>
            <SettingsRow
              title={t("Delete worktrees with deleted threads")}
              status={ruleStatus("worktreeOnDelete")}
              managedPaths={lockablePath("worktreeOnDelete")}
              description={t(
                "Remove unused managed worktrees, local branches, and cleanup metadata when active or archived threads are deleted.",
              )}
              serverScoped={!isProjectScope}
              control={
                <Switch
                  aria-label={t("Delete worktrees with deleted threads")}
                  checked={settings.worktreeOnDelete}
                  onCheckedChange={(worktreeOnDelete) => updateWorktree({ worktreeOnDelete })}
                />
              }
            />
            <SettingsRow
              title={gt`Delete merged worktrees`}
              status={ruleStatus("worktreeOnMerge")}
              managedPaths={lockablePath("worktreeOnMerge")}
              description={gt`Remove worktrees whose pull request is merged and whose commits are included in the default branch.`}
              serverScoped={!isProjectScope}
              control={
                <Switch
                  aria-label={gt`Delete merged worktrees`}
                  checked={settings.worktreeOnMerge}
                  onCheckedChange={(worktreeOnMerge) => updateWorktree({ worktreeOnMerge })}
                />
              }
            />
            <SettingsRow
              title={t("Delete inactive worktrees")}
              status={ruleStatus("worktreeAfterDays")}
              managedPaths={lockablePath("worktreeAfterDays")}
              description={t(
                "Remove worktrees after their threads have been inactive for this many days. Branches and thread history are kept.",
              )}
              serverScoped={!isProjectScope}
              control={
                <RetentionControl
                  label={t("Delete inactive worktrees")}
                  value={settings.worktreeAfterDays}
                  onChange={(worktreeAfterDays, onFailed) =>
                    updateWorktree({ worktreeAfterDays }, { onFailed })
                  }
                />
              }
            />
            <AdvancedSettings
              // The keep-when search result lands on this section, not its row.
              targetIds={["storage-worktrees", setting("storage-worktree-keep-when").id]}
            >
              {connectedEnvironments.length > 0 &&
                connectedEnvironments.every(
                  (environment) =>
                    environment.serverConfig?.environment.capabilities.settledWorktreeCleanup ===
                    true,
                ) && (
                  <SettingsRow
                    title={t("Delete settled worktrees")}
                    managedPaths={lockablePath("worktreeSettledAfterDays")}
                    status={[
                      ruleStatus("worktreeSettledAfterDays"),
                      environments.length > connectedEnvironments.length
                        ? t("Offline machines will not get this setting")
                        : undefined,
                    ]
                      .filter(Boolean)
                      .join(". ")}
                    description={t(
                      "Remove worktrees this many days after their thread settles. Set 0 days to remove them at the next cleanup. Branches and thread history are kept.",
                    )}
                    serverScoped={!isProjectScope}
                    control={
                      <RetentionControl
                        label={t("Delete settled worktrees")}
                        value={settings.worktreeSettledAfterDays}
                        minimum={0}
                        onChange={(worktreeSettledAfterDays, onFailed) =>
                          updateWorktree({ worktreeSettledAfterDays }, { onFailed })
                        }
                      />
                    }
                  />
                )}
              {connectedEnvironments.length > 0 &&
                connectedEnvironments.every(
                  (environment) =>
                    environment.serverConfig?.environment.capabilities
                      .subagentSettledWorktreeCleanup === true,
                ) && (
                  <SettingsRow
                    title={gt`Delete settled subagent worktrees`}
                    managedPaths={lockablePath("worktreeSubagentSettledAfterDays")}
                    status={[
                      ruleStatus("worktreeSubagentSettledAfterDays"),
                      environments.length > connectedEnvironments.length
                        ? t("Offline machines will not get this setting")
                        : undefined,
                    ]
                      .filter(Boolean)
                      .join(". ")}
                    description={gt`Remove isolated subagent worktrees this many days after both the subagent and its parent task settle. Branches and thread history are kept.`}
                    serverScoped={!isProjectScope}
                    control={
                      <RetentionControl
                        label={gt`Delete settled subagent worktrees`}
                        value={settings.worktreeSubagentSettledAfterDays}
                        minimum={0}
                        onChange={(worktreeSubagentSettledAfterDays, onFailed) =>
                          updateWorktree({ worktreeSubagentSettledAfterDays }, { onFailed })
                        }
                      />
                    }
                  />
                )}
              <SettingsRow
                title={t("Delete unchanged worktrees")}
                status={ruleStatus("worktreeUnchanged")}
                managedPaths={lockablePath("worktreeUnchanged")}
                description={t("Remove worktrees with no commits beyond the default branch.")}
                serverScoped={!isProjectScope}
                control={
                  <Switch
                    aria-label={t("Delete unchanged worktrees")}
                    checked={settings.worktreeUnchanged}
                    onCheckedChange={(worktreeUnchanged) => updateWorktree({ worktreeUnchanged })}
                  />
                }
              />
              {connectedEnvironments.every(
                (environment) =>
                  environment.serverConfig?.environment.capabilities.storageCleanupRun === true,
              ) && (
                <SettingsRow
                  {...setting("storage-worktree-keep-when")}
                  status={ruleStatus("worktreeKeepWhen")}
                  managedPaths={lockablePath("worktreeKeepWhen")}
                  description={
                    settings.worktreeKeepWhen === "any-local-files"
                      ? gt`Includes ignored files, except node_modules.`
                      : settings.worktreeKeepWhen === "tracked-changes"
                        ? gt`Deletes untracked and ignored files, including .env.`
                        : gt`Keeps edits and untracked files. Deletes ignored files, including .env.`
                  }
                  serverScoped={!isProjectScope}
                  control={
                    <Select
                      value={ruleStatus("worktreeKeepWhen") ? null : settings.worktreeKeepWhen}
                      onValueChange={(next) => {
                        if (
                          next === "any-local-files" ||
                          next === "uncommitted-changes" ||
                          next === "tracked-changes"
                        )
                          updateWorktree({ worktreeKeepWhen: next });
                      }}
                    >
                      <SelectTrigger size="sm" aria-label={t("Keep worktrees with local changes")}>
                        <SelectValue>
                          {ruleStatus("worktreeKeepWhen")
                            ? t("Mixed")
                            : t(KEEP_WHEN_LABELS[settings.worktreeKeepWhen])}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup align="end" alignItemWithTrigger={false}>
                        <SelectItem value="any-local-files">{t("Any local files")}</SelectItem>
                        <SelectItem value="uncommitted-changes">
                          {t("Uncommitted changes")}
                        </SelectItem>
                        <SelectItem value="tracked-changes">{t("Edited tracked files")}</SelectItem>
                      </SelectPopup>
                    </Select>
                  }
                />
              )}
            </AdvancedSettings>
          </>
        )}
      </>
    </SettingsSection>
  );
}

/** Retention for logs and captures, and the manual cleanup run, which covers worktrees too. */
export function StorageCleanupSections() {
  const t = useUiTranslation();
  const gt = useGT();
  const { scope, connectedEnvironments, targets } = useSettingsScope();
  const scopedSettings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const settings = scopedSettings.storageCleanup;
  const targetIdsKey = environmentIdsKey(targets.map((target) => target.environmentId).sort());
  const artifactsMixed =
    targets.length > 1 &&
    targets.some(
      (target) =>
        target.settings.storageCleanup.browserArtifactsAfterDays !==
        settings.browserArtifactsAfterDays,
    );
  const logsMixed =
    targets.length > 1 &&
    targets.some(
      (target) => target.settings.storageCleanup.logsAfterDays !== settings.logsAfterDays,
    );
  const settledArtifactsStatus = useDebouncedValue(`${targetIdsKey}:${artifactsMixed}`, 300);
  const settledLogsStatus = useDebouncedValue(`${targetIdsKey}:${logsMixed}`, 300);
  const artifactsStatus =
    targets.length > 1 && settledArtifactsStatus === `${targetIdsKey}:true`
      ? gt`Mixed across selected machines`
      : undefined;
  const logsStatus =
    targets.length > 1 && settledLogsStatus === `${targetIdsKey}:true`
      ? gt`Mixed across selected machines`
      : undefined;
  if (scope.kind === "project" || scope.kind === "checkout") return null;
  const update = (patch: Partial<StorageCleanupSettings>, options: SaveOptions) =>
    updateSettings({ storageCleanup: patch }, options);
  const databaseStorageNotice = (
    <DatabaseStorageNotice
      environments={connectedEnvironments.filter(
        (environment) =>
          environment.serverConfig?.environment.capabilities.databaseStorage === true,
      )}
    />
  );
  if (!supportsStorageCleanup(connectedEnvironments)) {
    return (
      <>
        <SettingsSection id="storage-artifacts" title={t("Artifacts and logs")} variant="plain">
          <StorageCleanupScopeNotice />
        </SettingsSection>
        {databaseStorageNotice}
      </>
    );
  }

  // Machines report their databases after the page renders, so the notice goes last to push nothing down.
  return (
    <>
      <SettingsSection id="storage-artifacts" title={t("Artifacts and logs")}>
        <AnimatedHeight>
          <SettingsRow
            title={t("Delete old browser artifacts")}
            status={artifactsStatus}
            managedPaths={["storageCleanup.browserArtifactsAfterDays"]}
            description={t(
              "Delete saved browser captures after this many days. Older capture links will no longer open.",
            )}
            serverScoped
            control={
              <RetentionControl
                label={t("Delete old browser artifacts")}
                value={settings.browserArtifactsAfterDays}
                onChange={(browserArtifactsAfterDays, onFailed) =>
                  update({ browserArtifactsAfterDays }, { onFailed })
                }
              />
            }
          />
        </AnimatedHeight>
        <AnimatedHeight>
          <SettingsRow
            title={t("Delete old rotated logs")}
            status={logsStatus}
            managedPaths={["storageCleanup.logsAfterDays"]}
            description={t(
              "Delete inactive rotated log files after this many days. Current logs are kept.",
            )}
            serverScoped
            control={
              <RetentionControl
                label={t("Delete old rotated logs")}
                value={settings.logsAfterDays}
                onChange={(logsAfterDays, onFailed) => update({ logsAfterDays }, { onFailed })}
              />
            }
          />
        </AnimatedHeight>
      </SettingsSection>
      <CleanupSection />
      {databaseStorageNotice}
    </>
  );
}
