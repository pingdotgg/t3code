import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  StorageCleanupReport,
  StorageCleanupSettings,
  WorktreeCleanupRules,
} from "@t3tools/contracts/settings";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { resolvePastedPath } from "@t3tools/shared/path";
import { resolveWorktreeCleanup } from "@t3tools/shared/projectSettings";
import { useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  atomCommandFailureMessage,
} from "@t3tools/client-runtime/state/runtime";
import { visibleLinkedThreads } from "@t3tools/client-runtime/state/threads";
import { formatBytes } from "../../lib/formatBytes";
import { environmentAtomList, environmentIdsKey } from "../../state/environmentAtomList";
import { useAnyEnvironmentHiding, useEnvironmentThreadRefs } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";
import { useThreadTitle } from "../../state/threadTitles";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useDebouncedValue } from "../../state/queries";
import { AnimatedHeight } from "../AnimatedHeight";
import { UsageMeter } from "../chat/UsageMeter";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/skeleton";
import { toastManager } from "../ui/toast";
import { getMessages, mSource, msg, T, useGT, useMessages, Var, plural, part } from "gt-react";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import type { MessageResolver } from "../../i18n/messages";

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
import { BetaBadge } from "./SettingsFields";
import { ScopedSwitch } from "./ScopedSwitch";
import { DatabaseStorageNotice } from "./DatabaseStorageNotice";
import { SettingsScopeNotice } from "./SettingsScopeNotice";
import type { ScopedSettingsTarget } from "./scopedSettings";
import { SaveMark, useSaveFeedback } from "./SaveFeedback";
import { SETTINGS_TARGET_SUPPORT } from "./settingsTargetSupport";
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
  const setting = useSearchableSetting();
  const gt = useGT();
  const { connectedEnvironments, targets } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["worktreesDirectory"]);
  const edited = useRef(false);
  const draft = useRef("");
  const { status, track } = useSaveFeedback();
  if (
    connectedEnvironments.some(
      (environment) =>
        environment.serverConfig?.environment.capabilities.worktreesDirectory !== true,
    )
  )
    return null;
  const scopeKey = targets.map((target) => target.environmentId).join(",");
  const { id, title } = setting("storage-worktrees-location");

  return (
    <SettingsRow
      id={id}
      title={
        <>
          {title}
          <SaveMark status={status} />
        </>
      }
      description={gt`New worktrees go here, on any drive. Empty uses the T3 home folder. Existing worktrees stay where they are.`}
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
          size="sm"
          className="w-full sm:w-72"
          key={`${scopeKey}:${mixed}:${settings.worktreesDirectory}`}
          aria-label={gt`Worktree location`}
          autoCapitalize="none"
          spellCheck={false}
          placeholder={mixed ? gt`Mixed` : "~/worktrees"}
          dir="ltr"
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
              track(
                new Promise<boolean>((resolve) =>
                  updateSettings(
                    { worktreesDirectory: value },
                    { onSaved: () => resolve(true), onFailed: () => resolve(false) },
                  ),
                ),
              );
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
  // Saving an age can start a cleanup sweep, so turning a rule on only opens a draft, saved by
  // Apply or Enter and nothing else. While its first save is in flight this holds that submission.
  const [enabling, setEnabling] = useState<"draft" | { days: number } | null>(null);
  // NumberField keeps the last age while its text has no number in it, which must not be applied.
  const [unreadable, setUnreadable] = useState(false);
  // Holds an age edited before focus moved to the switch, so switching off never saves it first.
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
  const drafting = enabling === "draft";
  const applicable = drafting && draft !== null && !unreadable;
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

  const apply = () => {
    if (applicable) commit(draft);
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
      }}
      onKeyDown={(event) => {
        if (
          event.key !== "Escape" ||
          event.nativeEvent.isComposing ||
          event.keyCode === 229 ||
          (!held && !edited && !drafting)
        ) {
          return;
        }
        // An unhandled Escape closes the settings page.
        event.preventDefault();
        event.stopPropagation();
        setDraft(pending?.days ?? value);
        setHeld(false);
        setEdited(false);
        if (drafting) setEnabling(null);
        else if (edited) {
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
            setUnreadable(false);
            if (reason === "input-paste") setEdited(true);
          }}
          onValueCommitted={(next, { reason, event }) => {
            setEdited(false);
            if (next === null) setDraft(value);
            else if (drafting) setDraft(next);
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
              // and text it cannot parse yet must not leave that age to be saved.
              onChange={(event) => {
                setHeld(false);
                setUnreadable(!/\p{Nd}/u.test(event.target.value));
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
                // Blurring lets NumberField parse the visible text and commit it once.
                commitNumberFieldOnEnter(event);
                if (event.key === "Enter") apply();
              }}
            />
            <span aria-hidden="true" className="self-center pr-2 text-xs">
              {gt`${plural({ count: draft ?? 0 }, { one: "day", other: "days" })}`}
            </span>
            <NumberFieldIncrement aria-label={gt`Increase ${{ label }}`} />
          </NumberFieldGroup>
        </NumberField>
      ) : null}
      {drafting ? (
        <Button
          size="sm"
          disabled={!applicable}
          aria-label={gt`Apply ${{ label }}`}
          onClick={() => {
            row.current?.querySelector("input")?.focus();
            apply();
          }}
        >
          <T>Apply</T>
        </Button>
      ) : null}
      <Switch
        aria-label={label}
        checked={on}
        // Keeps focus in the age field, so switching off never commits an edited age first.
        onMouseDown={(event) => event.preventDefault()}
        onCheckedChange={(enabled) => {
          if (enabled) {
            setDraft(8);
            setUnreadable(false);
            setEnabling("draft");
          } else switchOff();
        }}
      />
    </div>
  );
}

const CLEANUP_OUTCOME_ORDER = { failed: 0, removed: 1, kept: 2 } as const;

const KEEP_WHEN_LABELS = {
  "any-local-files": msg("Any local files"),
  "uncommitted-changes": msg("Uncommitted changes"),
  "tracked-changes": msg("Edited tracked files"),
} as const;

function lastRunSummary(
  entries: readonly { readonly label: string; readonly counts: string }[],
  machineCount: number,
  resolve: MessageResolver = mSource,
) {
  const first = entries[0];
  if (!first) return "";
  if (machineCount <= 1) return first.counts;
  if (entries.length === machineCount && entries.every((entry) => entry.counts === first.counts)) {
    return resolve(msg`${{ counts: first.counts }} on every machine`);
  }
  return entries.map((entry) => `${entry.label}: ${entry.counts}`).join(", ");
}

function CleanupThread({
  environmentId,
  threadId,
  title,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId | null;
  title: string;
}) {
  const ref = threadId === null ? null : scopeThreadRef(environmentId, threadId);
  // Null for a thread deleted since, which has no page to open.
  const known = useThreadTitle(ref, environmentId);
  if (ref === null || known === null) return title;
  return (
    <Link
      to="/$environmentId/$threadId"
      params={buildThreadRouteParams(ref)}
      className="underline underline-offset-2 hover:text-foreground"
    >
      {title}
    </Link>
  );
}

function CleanupResults({
  report,
  environmentId,
  environmentLabel,
}: {
  report: StorageCleanupReport;
  environmentId: EnvironmentId;
  environmentLabel: string;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const entries = [...report.entries].sort(
    (left, right) => CLEANUP_OUTCOME_ORDER[left.outcome] - CLEANUP_OUTCOME_ORDER[right.outcome],
  );
  const archived = useEnvironmentQuery(
    orchestrationEnvironment.archivedShellSnapshot({ environmentId, input: {} }),
  ).data?.threads;
  const loadedThreadRefs = useEnvironmentThreadRefs(environmentId);
  const hiddenKeys = useAtomValue(environmentThreadShells.hiddenThreadKeysAtom);
  const hidingAnywhere = useAnyEnvironmentHiding();
  const loadedIds = new Set(loadedThreadRefs.map((ref) => ref.threadId));
  const archivedIds = archived && new Set(archived.map((thread) => thread.id));
  // The page of an archived or tag-hidden thread only redirects home, so its name is not a link.
  const opens = (id: ThreadId) =>
    (loadedIds.has(id) || archivedIds?.has(id) === false) &&
    visibleLinkedThreads([{ id }], environmentId, loadedThreadRefs, hiddenKeys, hidingAnywhere)
      .length > 0;
  return (
    <>
      {entries.map((entry, index) => {
        const name =
          entry.kind === "worktree"
            ? ((entry.threadId === null
                ? entry.path
                : entry.path?.split(/[\\/]/).findLast(Boolean)) ?? gt`Worktrees`)
            : entry.kind === "logs"
              ? gt`Rotated logs`
              : gt`Browser artifacts`;
        return (
          <SettingsRow
            key={`${entry.path ?? entry.kind}:${entry.threadId ?? index}`}
            title={<span className="wrap-anywhere select-text">{name}</span>}
            description={
              <span className="block space-y-2 wrap-anywhere select-text">
                <span className={`block ${entry.outcome === "failed" ? "text-destructive" : ""}`}>
                  {entry.reason}
                </span>
                <span className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
                  <span>
                    <T>Machine</T>
                  </span>
                  <span className="text-foreground">{environmentLabel}</span>
                  {entry.projectPath && (
                    <>
                      <span>
                        <T>Project</T>
                      </span>
                      <code className="text-foreground">{entry.projectPath}</code>
                    </>
                  )}
                  {entry.path && (
                    <>
                      <span>
                        <T>Folder</T>
                      </span>
                      <code className="text-foreground">{entry.path}</code>
                    </>
                  )}
                  {entry.threadTitle && (
                    <>
                      <span>
                        <T>Thread</T>
                      </span>
                      <span>
                        <CleanupThread
                          environmentId={environmentId}
                          threadId={
                            entry.threadId !== null && opens(entry.threadId) ? entry.threadId : null
                          }
                          title={entry.threadTitle}
                        />
                      </span>
                    </>
                  )}
                </span>
              </span>
            }
            control={
              (entry.outcome === "removed" ||
                (entry.outcome === "kept" &&
                  (entry.bytes !== null || entry.bytesFreed !== undefined))) && (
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
                    entry.bytesFreed !== undefined
                      ? gt`${{ size: formatBytes(entry.bytesFreed) }} freed`
                      : null,
                  ]
                    .filter(Boolean)
                    .join(", ")}
                </span>
              )
            }
          />
        );
      })}
      {report.omittedCount > 0 && (
        <p className="py-3 text-xs text-muted-foreground">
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
        <p className="py-3 text-xs text-muted-foreground">
          <T>
            <Var>{environmentLabel}</Var>: Nothing needed cleanup.
          </T>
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

const databaseStorageAtom = environmentAtomList("web-database-storage", (environmentId) =>
  serverEnvironment.databaseStorage({ environmentId, input: {} }),
);

type ConnectedEnvironments = ReturnType<typeof useSettingsScope>["connectedEnvironments"];

const supportsCleanupRun = (environment: ConnectedEnvironments[number]) =>
  environment.serverConfig?.environment.capabilities.storageCleanupRun === true;

/** Each machine's last cleanup, and the sentence that sums it up. */
function useLastCleanups(environments: ConnectedEnvironments) {
  const { connectedEnvironments } = useSettingsScope();
  const messages = useMessages();
  const gt = useGT();
  const nowMinute = useNowMinute();
  const nowMs = Date.parse(`${nowMinute}:00.000Z`);
  const reports = useAtomValue(
    storageCleanupReportsAtom(
      environmentIdsKey(environments.map(({ environmentId }) => environmentId)),
    ),
  );
  return environments.map((environment, index) => {
    const query = reports[index]!;
    const report = query._tag === "Success" ? query.value : null;
    const { removed = 0, kept = 0, failed = 0 } = report?.counts ?? {};
    return {
      environment,
      report,
      label: settingsScopeEnvironmentLabel(environment, connectedEnvironments),
      counts: report
        ? failed > 0
          ? gt`${plural({ removed }, { one: part`${{ removed }} removed`, other: part`${{ removed }} removed` })}, ${plural({ kept }, { one: part`${{ kept }} kept`, other: part`${{ kept }} kept` })}, ${plural({ failed }, { one: part`${{ failed }} failed`, other: part`${{ failed }} failed` })}`
          : gt`${plural({ removed }, { one: part`${{ removed }} removed`, other: part`${{ removed }} removed` })}, ${plural({ kept }, { one: part`${{ kept }} kept`, other: part`${{ kept }} kept` })}`
        : "",
      description: report
        ? report.counts.failed > 0
          ? gt`${plural(
              { count: report.counts.failed },
              {
                one: part`Last run ${{ when: formatRelativeTimeLabel(report.finishedAt, messages, nowMs) }}. ${{ bytes: formatBytes(report.bytesFreed) }} recovered. ${{ count: report.counts.failed }} item couldn't be removed.`,
                other: part`Last run ${{ when: formatRelativeTimeLabel(report.finishedAt, messages, nowMs) }}. ${{ bytes: formatBytes(report.bytesFreed) }} recovered. ${{ count: report.counts.failed }} items couldn't be removed.`,
              },
            )}`
          : gt`Last run ${{ when: formatRelativeTimeLabel(report.finishedAt, messages, nowMs) }}. ${{ bytes: formatBytes(report.bytesFreed) }} recovered.`
        : query._tag === "Failure"
          ? gt`Could not load the last run.`
          : query.waiting
            ? gt`Loading last run…`
            : gt`Cleanup hasn't run yet.`,
    };
  });
}

/** Runs every rule now, and lists what the last run did. */
export function CleanupSection() {
  const messages = useMessages();
  const setting = useSearchableSetting();
  const gt = useGT();
  const { scope, connectedEnvironments } = useSettingsScope();
  const [pending, setPending] = useState(false);
  const run = useAtomCommand(serverEnvironment.runStorageCleanup);
  const supported = connectedEnvironments.filter(supportsCleanupRun);
  const summaries = useLastCleanups(supported);
  const supportedIds = supported.map(({ environmentId }) => environmentId);
  const permissions = useAtomValue(storageCleanupPermissionsAtom(environmentIdsKey(supportedIds)));
  const runnable = supported.filter((_, index) => permissions[index]);
  const hasRules = supported.some((environment) => {
    const settings = environment.serverConfig?.settings;
    if (!settings) return false;
    const enabled = (rules: WorktreeCleanupRules) =>
      rules.worktreeAfterDays !== null ||
      rules.worktreeSettledAfterDays !== null ||
      rules.worktreeOnMerge ||
      rules.worktreeOnDelete ||
      rules.worktreeUnchanged;
    return (
      settings.storageCleanup.browserArtifactsAfterDays !== null ||
      settings.storageCleanup.logsAfterDays !== null ||
      enabled(resolveWorktreeCleanup(settings, null)) ||
      Object.values(settings.projectSettingsOverrides).some(
        (override) =>
          override.worktreeCleanup?.mode === "custom" && enabled(override.worktreeCleanup.rules),
      )
    );
  });
  if (supported.length === 0 || scope.kind === "project" || scope.kind === "checkout") return null;
  const deleteNow = async () => {
    if (pending) return;
    setPending(true);
    await Promise.all(
      runnable.map(async (environment) => {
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
            description: atomCommandFailureMessage(result, await getMessages()),
          });
        }
      }),
    ).finally(() => setPending(false));
  };
  return (
    <>
      <SettingsSection id="storage-cleanup" title={gt`Run cleanup`} hideTitle>
        <SettingsRow
          {...setting("storage-delete-now")}
          title={gt`Run cleanup now`}
          description={
            !hasRules ? (
              gt`Turn on a cleanup rule to use this.`
            ) : (
              <>
                <span className="block">
                  <T>Also clears the old captures and logs that Maintenance deletes.</T>
                </span>
                {summaries.map(({ environment, label, description }) => (
                  <span key={environment.environmentId} className="block">
                    {supported.length > 1 ? gt`${{ label }}: ${{ description }}` : description}
                  </span>
                ))}
              </>
            )
          }
          control={
            <Button
              variant="outline"
              size="sm"
              disabled={pending || !hasRules || runnable.length === 0}
              onClick={() => void deleteNow()}
            >
              {pending ? gt`Deleting…` : gt`Delete now`}
            </Button>
          }
        />
      </SettingsSection>
      {summaries.some(({ report }) => report !== null) && (
        <SettingsSection
          id="storage-cleanup-last-run"
          title={gt`Last cleanup`}
          collapsible
          summary={lastRunSummary(
            summaries.filter(({ report }) => report !== null),
            connectedEnvironments.length,
            messages,
          )}
        >
          {summaries.map(
            ({ environment, label, report }) =>
              report && (
                <CleanupResults
                  key={environment.environmentId}
                  report={report}
                  environmentId={environment.environmentId}
                  environmentLabel={label}
                />
              ),
          )}
        </SettingsSection>
      )}
    </>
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
  const gt = useGT();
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
      {gt`Update the selected environments to use storage cleanup, or choose a machine that supports it.`}
    </SettingsScopeNotice>
  );
}

export function WorktreeCleanupSection() {
  const messages = useMessages();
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
  const ruleStatus = (key: keyof StorageCleanupSettings) =>
    targets.some(
      (target) =>
        ({ ...target.settings.storageCleanup, ...resolveWorktreeCleanup(target.settings, null) })[
          key
        ] !== settings[key],
    )
      ? gt`Mixed across selected machines`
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
      <SettingsSection id="storage-worktrees" title={gt`Cleanup`} variant="plain">
        <SettingsScopeNotice inline target="all">
          {gt`Update the selected machines to configure project worktree cleanup.`}
        </SettingsScopeNotice>
      </SettingsSection>
    );
  }
  if (!supportsStorageCleanup(connectedEnvironments)) {
    return (
      <SettingsSection id="storage-worktrees" title={gt`Cleanup`} variant="plain">
        <StorageCleanupScopeNotice />
      </SettingsSection>
    );
  }

  return (
    <SettingsSection id="storage-worktrees" title={gt`Cleanup`}>
      <>
        {isProjectScope && (
          <SettingsRow
            title={gt`Automatic worktree cleanup`}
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
                  if (next === "inherit") clearSettings(["worktreeCleanup"]);
                  else if (next === "off") updateSettings({ worktreeCleanup: { mode: "off" } });
                  else if (next === "custom")
                    updateSettings({ worktreeCleanup: { mode: "custom", rules: {} } });
                }}
              >
                <SelectTrigger size="sm" aria-label={gt`Automatic worktree cleanup`}>
                  <SelectValue>
                    {mixedModes
                      ? gt`Mixed`
                      : mode === "inherit"
                        ? gt`Inherit`
                        : mode === "off"
                          ? gt`Off`
                          : gt`Custom`}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  <SelectItem value="inherit">
                    <T>Inherit</T>
                  </SelectItem>
                  <SelectItem value="off">
                    <T>Off</T>
                  </SelectItem>
                  <SelectItem value="custom">
                    <T>Custom</T>
                  </SelectItem>
                </SelectPopup>
              </Select>
            }
          />
        )}
        {(!isProjectScope || (!mixedModes && mode === "custom")) && (
          <>
            {connectedEnvironments.every(supportsCleanupRun) && (
              <SettingsRow
                {...setting("storage-worktree-keep-when")}
                status={ruleStatus("worktreeKeepWhen")}
                managedPaths={lockablePath("worktreeKeepWhen")}
                description={
                  settings.worktreeKeepWhen === "any-local-files"
                    ? gt`Includes ignored files, except node_modules. Kept worktrees lose only node_modules.`
                    : settings.worktreeKeepWhen === "tracked-changes"
                      ? gt`Deletes untracked and ignored files, including .env. Kept worktrees lose only installed packages and build caches.`
                      : gt`Keeps edits and untracked files. Deletes ignored files, including .env. Kept worktrees lose only installed packages and build caches.`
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
                    <SelectTrigger size="sm" aria-label={gt`Keep worktrees with local changes`}>
                      <SelectValue>
                        {ruleStatus("worktreeKeepWhen")
                          ? gt`Mixed`
                          : messages(KEEP_WHEN_LABELS[settings.worktreeKeepWhen])}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup align="end" alignItemWithTrigger={false}>
                      <SelectItem value="any-local-files">
                        <T>Any local files</T>
                      </SelectItem>
                      <SelectItem value="uncommitted-changes">
                        <T>Uncommitted changes</T>
                      </SelectItem>
                      <SelectItem value="tracked-changes">
                        <T>Edited tracked files</T>
                      </SelectItem>
                    </SelectPopup>
                  </Select>
                }
              />
            )}
            <SettingsRow
              title={gt`Delete worktrees with deleted threads`}
              status={ruleStatus("worktreeOnDelete")}
              managedPaths={lockablePath("worktreeOnDelete")}
              description={gt`Worktrees with local changes stay.`}
              serverScoped={!isProjectScope}
              control={
                <Switch
                  aria-label={gt`Delete worktrees with deleted threads`}
                  checked={settings.worktreeOnDelete}
                  onCheckedChange={(worktreeOnDelete) => updateWorktree({ worktreeOnDelete })}
                />
              }
            />
            <SettingsRow
              title={gt`Delete merged worktrees`}
              status={ruleStatus("worktreeOnMerge")}
              managedPaths={lockablePath("worktreeOnMerge")}
              description={gt`When the pull request is merged and the default branch has every commit.`}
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
              title={gt`Delete inactive worktrees`}
              status={ruleStatus("worktreeAfterDays")}
              managedPaths={lockablePath("worktreeAfterDays")}
              description={gt`When their threads saw no activity for this long. Branches and history stay.`}
              serverScoped={!isProjectScope}
              control={
                <RetentionControl
                  label={gt`Delete inactive worktrees`}
                  value={settings.worktreeAfterDays}
                  onChange={(worktreeAfterDays, onFailed) =>
                    updateWorktree({ worktreeAfterDays }, { onFailed })
                  }
                />
              }
            />
            {connectedEnvironments.length > 0 &&
              connectedEnvironments.every(
                (environment) =>
                  environment.serverConfig?.environment.capabilities.settledWorktreeCleanup ===
                  true,
              ) && (
                <SettingsRow
                  title={gt`Delete settled worktrees`}
                  managedPaths={lockablePath("worktreeSettledAfterDays")}
                  status={[
                    ruleStatus("worktreeSettledAfterDays"),
                    environments.length > connectedEnvironments.length
                      ? gt`Offline machines will not get this setting`
                      : undefined,
                  ]
                    .filter(Boolean)
                    .join(". ")}
                  description={gt`This long after their thread settles. 0 deletes them at the next cleanup. Branches and history stay.`}
                  serverScoped={!isProjectScope}
                  control={
                    <RetentionControl
                      label={gt`Delete settled worktrees`}
                      value={settings.worktreeSettledAfterDays}
                      minimum={0}
                      onChange={(worktreeSettledAfterDays, onFailed) =>
                        updateWorktree({ worktreeSettledAfterDays }, { onFailed })
                      }
                    />
                  }
                />
              )}
            <SettingsRow
              title={gt`Delete unchanged worktrees`}
              status={ruleStatus("worktreeUnchanged")}
              managedPaths={lockablePath("worktreeUnchanged")}
              description={gt`When they have no commits beyond the default branch.`}
              serverScoped={!isProjectScope}
              control={
                <Switch
                  aria-label={gt`Delete unchanged worktrees`}
                  checked={settings.worktreeUnchanged}
                  onCheckedChange={(worktreeUnchanged) => updateWorktree({ worktreeUnchanged })}
                />
              }
            />
          </>
        )}
      </>
    </SettingsSection>
  );
}

function DeleteOldToolCallsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("delete-old-tool-calls")}
      badge={<BetaBadge />}
      settingKeys={["deleteOldToolCalls"]}
      description={gt`Tool calls and reasoning go for good after 30 idle days (2 for subagents and compacted output), once the database is over 1 GiB. Messages stay.`}
      control={
        <ScopedSwitch
          settingKeys={["deleteOldToolCalls"]}
          checked={settings.deleteOldToolCalls}
          onCheckedChange={(checked) => updateSettings({ deleteOldToolCalls: Boolean(checked) })}
          aria-label={gt`Delete old tool calls`}
        />
      }
    />
  );
}

function StorageLegend({
  label,
  bytes,
  muted = false,
}: {
  label: string;
  bytes: number;
  muted?: boolean;
}) {
  return (
    <span className="flex items-center gap-1.5">
      <span
        aria-hidden
        className={`size-2 rounded-xs ${muted ? "bg-foreground/15" : "bg-foreground/60"}`}
      />
      {label}
      <span className="tabular-nums text-foreground">{formatBytes(bytes)}</span>
    </span>
  );
}

/** How big each machine's database is, and how much of the file is already free inside. */
function DatabaseUsageRows({ environments }: { environments: ConnectedEnvironments }) {
  const gt = useGT();
  const results = useAtomValue(
    databaseStorageAtom(environmentIdsKey(environments.map(({ environmentId }) => environmentId))),
  );
  return environments.map((environment, index) => {
    const result = results[index]!;
    const status = result._tag === "Success" ? result.value : null;
    const loading = result._tag === "Initial";
    const usedBytes = status ? Math.max(0, status.databaseBytes - status.reclaimableBytes) : 0;
    return (
      <SettingsRow
        key={environment.environmentId}
        title={
          environments.length > 1
            ? settingsScopeEnvironmentLabel(environment, environments)
            : gt`Size on disk`
        }
        description={
          result._tag === "Failure"
            ? gt`Could not load the database size.`
            : status || loading
              ? undefined
              : gt`This machine doesn't report its database size.`
        }
        control={
          status ? (
            <span className="text-base font-semibold tabular-nums text-foreground">
              {formatBytes(status.databaseBytes)}
            </span>
          ) : loading ? (
            <Skeleton className="h-5 w-16" />
          ) : undefined
        }
      >
        {status || loading ? (
          <div className="space-y-2 pt-3 text-xs text-muted-foreground">
            {status ? (
              <div aria-hidden dir="ltr" className="relative h-2 rounded-full text-foreground">
                <UsageMeter
                  fill={status.databaseBytes > 0 ? (usedBytes / status.databaseBytes) * 100 : 0}
                  track
                />
              </div>
            ) : (
              <Skeleton className="h-2 w-full" />
            )}
            <div className="flex min-h-4 flex-wrap items-center gap-x-4 gap-y-1">
              {status ? (
                <>
                  <StorageLegend label={gt`In use`} bytes={usedBytes} />
                  <StorageLegend
                    label={gt`Free inside the file`}
                    bytes={status.reclaimableBytes}
                    muted
                  />
                </>
              ) : null}
            </div>
          </div>
        ) : null}
      </SettingsRow>
    );
  });
}

/** What cleanup last did, with the way to its results and to running it again. */
function LastCleanupRow({ environments }: { environments: ConnectedEnvironments }) {
  const gt = useGT();
  const { search } = useSettingsScope();
  const summaries = useLastCleanups(environments);
  return (
    <SettingsRow
      title={gt`Last cleanup`}
      description={summaries.map(({ environment: machine, label, description }) => (
        <span key={machine.environmentId} className="block">
          {summaries.length > 1 ? gt`${{ label }}: ${{ description }}` : description}
        </span>
      ))}
      control={
        <Button
          render={
            <Link
              to="/settings/worktrees"
              hash="storage-delete-now"
              search={{ machine: search.machine }}
            />
          }
          size="sm"
          variant="outline"
        >
          <T>Open cleanup</T>
        </Button>
      }
    />
  );
}

/** Files that expire, then the database: its size, what trims it, and what it can give back. */
export function StorageCleanupSections() {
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
  const databases = connectedEnvironments.filter(
    (environment) => environment.serverConfig?.environment.capabilities.databaseStorage === true,
  );
  const cleanupMachines = connectedEnvironments.filter(supportsCleanupRun);
  const canDeleteToolCalls =
    connectedEnvironments.length > 0 &&
    connectedEnvironments.every(SETTINGS_TARGET_SUPPORT["delete-old-tool-calls"].on);
  // Machines report reclaimable space after the page renders, so that notice goes last to push nothing down.
  const databaseSections = (
    <>
      {databases.length > 0 || canDeleteToolCalls ? (
        <SettingsSection
          id="storage-database-usage"
          title={gt`Database`}
          description={gt`Every thread, with its messages, tool calls and reasoning.`}
        >
          {databases.length > 0 ? <DatabaseUsageRows environments={databases} /> : null}
          {canDeleteToolCalls ? <DeleteOldToolCallsRow /> : null}
        </SettingsSection>
      ) : null}
      <DatabaseStorageNotice environments={databases} />
    </>
  );
  if (!supportsStorageCleanup(connectedEnvironments)) {
    return (
      <>
        <SettingsSection id="storage-artifacts" title={gt`Artifacts and logs`} variant="plain">
          <StorageCleanupScopeNotice />
        </SettingsSection>
        {databaseSections}
      </>
    );
  }

  return (
    <>
      <SettingsSection id="storage-artifacts" title={gt`Artifacts and logs`}>
        <AnimatedHeight>
          <SettingsRow
            title={gt`Delete old browser artifacts`}
            status={artifactsStatus}
            managedPaths={["storageCleanup.browserArtifactsAfterDays"]}
            description={gt`Links to older captures stop working.`}
            serverScoped
            control={
              <RetentionControl
                label={gt`Delete old browser artifacts`}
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
            title={gt`Delete old rotated logs`}
            status={logsStatus}
            managedPaths={["storageCleanup.logsAfterDays"]}
            description={gt`Current logs stay.`}
            serverScoped
            control={
              <RetentionControl
                label={gt`Delete old rotated logs`}
                value={settings.logsAfterDays}
                onChange={(logsAfterDays, onFailed) => update({ logsAfterDays }, { onFailed })}
              />
            }
          />
        </AnimatedHeight>
        {cleanupMachines.length > 0 ? <LastCleanupRow environments={cleanupMachines} /> : null}
      </SettingsSection>
      {databaseSections}
    </>
  );
}
