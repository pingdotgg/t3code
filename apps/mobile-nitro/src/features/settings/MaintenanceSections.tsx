import { useAtomValue } from "@effect/atom-react";
import { minuteTick } from "@t3tools/client-runtime/clock";
import {
  BACKGROUND_ACTIVITY_PROFILE_DESCRIPTIONS,
  BACKGROUND_ACTIVITY_PROFILE_LABELS,
  BACKGROUND_ACTIVITY_PROFILE_OPTION_LABELS,
  BACKGROUND_ACTIVITY_PROFILES,
  backgroundActivityProfileSettings,
  resolveBackgroundActivityProfileOption,
} from "@t3tools/client-runtime/background-activity";
import {
  hasStorageCleanupRules,
  parseStorageRetentionDays,
  STORAGE_RETENTION_DAYS,
  storageCleanupConfirmation,
  storageCleanupProblem,
  storageCleanupRunDetails,
  storageCleanupRunLine,
  storageRetentionConfirmation,
  storageRetentionDeletesMore,
  storageRetentionLabel,
} from "@t3tools/client-runtime/storage-cleanup";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { ServerSettingsPatch, StorageCleanupSettings } from "@t3tools/contracts/settings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useState, useSyncExternalStore } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { readEnvironmentScope, serverEnvironment } from "../../state/server.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, confirm, prompt } from "../../ui/uikit.ts";
import { ValueRow } from "./controls.tsx";
import type { SettingsTarget } from "./EnvironmentPicker.tsx";
import { managedSettingReason, type ScopedMobileSettingsTarget } from "./scopedServerSettings.ts";

interface SectionProps {
  readonly targets: readonly ScopedMobileSettingsTarget[];
  readonly disabled: boolean;
  readonly write: (patch: ServerSettingsPatch) => void;
}

/** The value every target shares, or undefined when they differ. */
function shared<T>(
  targets: SectionProps["targets"],
  read: (target: ScopedMobileSettingsTarget) => T,
): T | undefined {
  const first = targets[0];
  if (first === undefined) return undefined;
  const value = read(first);
  return targets.every((target) => read(target) === value) ? value : undefined;
}

export function BackgroundActivitySection({ targets, disabled, write }: SectionProps) {
  const m = useMessages();
  const option = shared(targets, (target) =>
    resolveBackgroundActivityProfileOption(target.settings),
  );
  const managed = managedSettingReason(targets, ["backgroundActivity"], m);
  const description =
    option === undefined || option === "advanced"
      ? undefined
      : m(BACKGROUND_ACTIVITY_PROFILE_DESCRIPTIONS[option]);
  const footer = managed ?? description;
  const title = m(msg("Background activity"));
  return (
    <GroupedSection {...(footer === undefined ? {} : { footer })}>
      <ValueRow
        label={title}
        value={
          option === undefined
            ? m(msg("Mixed"))
            : m(BACKGROUND_ACTIVITY_PROFILE_OPTION_LABELS[option])
        }
        chevron="down"
        disabled={disabled || managed !== undefined}
        menu={
          <MenuOverlay
            accessibilityTitle={title}
            items={BACKGROUND_ACTIVITY_PROFILES.map((profile) => ({
              id: profile,
              title: m(BACKGROUND_ACTIVITY_PROFILE_LABELS[profile]),
              group: "profile",
              on: profile === option,
            }))}
            onSelect={(id) => {
              const profile = BACKGROUND_ACTIVITY_PROFILES.find((entry) => entry === id);
              if (profile !== undefined) write(backgroundActivityProfileSettings(profile));
            }}
          />
        }
      />
    </GroupedSection>
  );
}

type RetentionKey = "browserArtifactsAfterDays" | "logsAfterDays";

function RetentionRow({
  label,
  setting,
  targets,
  disabled,
  write,
}: SectionProps & {
  readonly label: string;
  readonly setting: RetentionKey;
}) {
  const m = useMessages();
  const days = shared(targets, (target) => target.settings.storageCleanup[setting]);
  const locked =
    disabled || managedSettingReason(targets, [`storageCleanup.${setting}`], m) !== undefined;
  const save = async (next: number | null) => {
    if (next === days) return;
    if (
      next !== null &&
      storageRetentionDeletesMore(
        targets.map(
          (target) =>
            (
              appAtomRegistry.get(
                serverEnvironment.settingsValueAtom(target.environment.environmentId),
              ) ?? target.settings
            ).storageCleanup[setting],
        ),
        next,
      ) &&
      !(await confirm({
        ...storageRetentionConfirmation(
          next,
          targets.map((target) => target.environment.label),
          m,
        ),
        destructive: true,
      }))
    )
      return;
    const storageCleanup: Partial<StorageCleanupSettings> = { [setting]: next };
    write({ storageCleanup });
  };
  const choices = [
    ...new Set([...STORAGE_RETENTION_DAYS, ...(typeof days === "number" ? [days] : [])]),
  ].sort((left, right) => left - right);
  const enterDays = async () => {
    const text = await prompt({
      title: label,
      message: mNow(msg("Delete after this many days.")),
      initialValue: typeof days === "number" ? String(days) : "",
      confirmText: mNow(msg("Save")),
    });
    const typed = text === undefined ? null : parseStorageRetentionDays(text);
    if (typed !== null) await save(typed);
  };
  return (
    <ValueRow
      label={label}
      value={days === undefined ? m(msg("Mixed")) : storageRetentionLabel(days, m)}
      chevron="down"
      disabled={locked}
      menu={
        <MenuOverlay
          accessibilityTitle={label}
          items={[
            { id: "off", title: storageRetentionLabel(null, m), group: "days", on: days === null },
            ...choices.map((choice) => ({
              id: String(choice),
              title: storageRetentionLabel(choice, m),
              group: "days",
              on: days === choice,
            })),
            { id: "other", title: m(msg("Other…")), group: "other", on: false },
          ]}
          onSelect={(id) => {
            if (id === "off") void save(null);
            else if (id === "other") void enterDays();
            else void save(Number(id));
          }}
        />
      }
    />
  );
}

export function StorageCleanupSections({
  environments,
  pending,
  ...section
}: SectionProps & {
  readonly environments: readonly SettingsTarget[];
  readonly pending: boolean;
}) {
  const m = useMessages();
  const theme = useTheme();
  const [running, setRunning] = useState(false);
  if (
    !environments.every(
      (environment) => environment.serverConfig.environment.capabilities.storageCleanup === true,
    )
  )
    return null;
  const reporting = environments.filter(
    (environment) => environment.serverConfig.environment.capabilities.storageCleanupRun === true,
  );
  const runnable = reporting.filter(
    (environment) =>
      readEnvironmentScope(environment.environmentId, AuthSettingsWriteScope) &&
      hasStorageCleanupRules(environment.serverConfig.settings),
  );
  const deleteNow = async () => {
    const confirmed = await confirm({
      ...storageCleanupConfirmation(
        runnable.map((environment) => environment.label),
        m,
      ),
      destructive: true,
    });
    if (!confirmed) return;
    setRunning(true);
    const failures = await Promise.all(
      runnable.map(async (environment) => {
        const result = await runAtomCommand(
          appAtomRegistry,
          serverEnvironment.runStorageCleanup,
          { environmentId: environment.environmentId, input: {} },
          { reportFailure: false },
        );
        const problem = storageCleanupProblem(result, mNow);
        return problem === null ? null : `${environment.label}: ${problem}`;
      }),
    );
    setRunning(false);
    const reasons = failures.filter((failure) => failure !== null);
    if (reasons.length > 0) alert(mNow(msg("Cleanup failed")), reasons.join("\n\n"));
  };
  const managed = managedSettingReason(
    section.targets,
    ["storageCleanup.browserArtifactsAfterDays", "storageCleanup.logsAfterDays"],
    m,
  );
  return (
    <>
      <GroupedSection
        title={m(msg("Storage cleanup"))}
        footer={managed ?? m(msg("Browser captures and old logs past this age are deleted."))}
      >
        <RetentionRow
          {...section}
          label={m(msg("Browser artifacts"))}
          setting="browserArtifactsAfterDays"
        />
        <RetentionRow {...section} label={m(msg("Rotated logs"))} setting="logsAfterDays" />
      </GroupedSection>
      {reporting.length > 0 ? (
        <GroupedSection title={m(msg("Last cleanup"))}>
          {reporting.map((environment) => (
            <LastCleanupRow key={environment.environmentId} environment={environment} />
          ))}
          <GroupedRow
            icon="trash"
            title={running ? m(msg("Deleting…")) : m(msg("Delete now"))}
            tint={theme.danger}
            // A run started now would use the rules from before the save.
            disabled={running || pending || runnable.length === 0}
            accessory={running ? <ActivityIndicator /> : null}
            onPress={() => void deleteNow()}
          />
        </GroupedSection>
      ) : null}
    </>
  );
}

function LastCleanupRow({ environment }: { readonly environment: SettingsTarget }) {
  const m = useMessages();
  const nowMs = Date.parse(
    `${useSyncExternalStore(minuteTick.subscribe, minuteTick.getSnapshot, minuteTick.getSnapshot)}:00Z`,
  );
  const query = useAtomValue(
    serverEnvironment.storageCleanupReport({
      environmentId: environment.environmentId,
      input: {},
    }),
  );
  const report = AsyncResult.isSuccess(query) ? query.value : null;
  if (report === null) {
    return (
      <GroupedRow
        icon="server.rack"
        title={environment.label}
        subtitle={
          AsyncResult.isFailure(query)
            ? m(msg("Could not load the last run."))
            : AsyncResult.isSuccess(query)
              ? m(msg("Cleanup hasn't run yet."))
              : m(msg("Loading last run…"))
        }
      />
    );
  }
  return (
    <GroupedRow
      icon="server.rack"
      title={environment.label}
      chevron
      subtitle={storageCleanupRunLine(report, nowMs, m)}
      onPress={() => alert(environment.label, storageCleanupRunDetails(report, m))}
    />
  );
}
