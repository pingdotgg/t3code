import { useEnvironmentSymbol } from "../../state/environmentSymbol.ts";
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
  AGENT_FEEDBACK_MODE_DESCRIPTIONS,
  AGENT_FEEDBACK_MODE_LABELS,
} from "@t3tools/client-runtime/contract-labels";
import {
  hasStorageCleanupRules,
  parseStorageRetentionDays,
  STORAGE_RETENTION_DAYS,
  storageCleanupConfirmation,
  storageCleanupProblem,
  storageCleanupRunDetails,
  storageCleanupRunLabel,
  storageRetentionConfirmation,
  storageRetentionDeletesMore,
  storageRetentionLabel,
} from "@t3tools/client-runtime/storage-cleanup";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AgentFeedbackMode, type StorageCleanupSettings } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useState, useSyncExternalStore } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, confirm, prompt } from "../../ui/uikit.ts";
import { ValueRow } from "./controls.tsx";
import type { SettingsTarget } from "./EnvironmentPicker.tsx";
import { settingAvailability } from "@t3tools/client-runtime/state/scoped-server-settings";
import type { ScopedSettings } from "./useScopedSettingsTargets.ts";

const isAgentFeedbackMode = Schema.is(AgentFeedbackMode);

interface SectionProps {
  readonly page: ScopedSettings;
}

/** The value every target shares, or undefined when they differ. */
function shared<T>(
  targets: ScopedSettings["targets"],
  read: (target: ScopedSettings["targets"][number]) => T,
): T | undefined {
  const first = targets[0];
  if (first === undefined) return undefined;
  const value = read(first);
  return targets.every((target) => read(target) === value) ? value : undefined;
}

export function BackgroundActivitySection({ page }: SectionProps) {
  const m = useMessages();
  const { targets, disabled, note } = page.availability(["backgroundActivity"]);
  const option = shared(targets, (target) =>
    resolveBackgroundActivityProfileOption(target.settings),
  );
  const title = m(msg("Background activity"));
  return (
    <GroupedSection {...(note === undefined ? {} : { footer: note })}>
      <ValueRow
        label={title}
        value={
          option === undefined
            ? m(msg("Mixed"))
            : m(BACKGROUND_ACTIVITY_PROFILE_OPTION_LABELS[option])
        }
        chevron="down"
        disabled={disabled}
        menu={
          <MenuOverlay
            accessibilityTitle={title}
            items={BACKGROUND_ACTIVITY_PROFILES.map((profile) => ({
              id: profile,
              title: m(BACKGROUND_ACTIVITY_PROFILE_LABELS[profile]),
              subtitle: m(BACKGROUND_ACTIVITY_PROFILE_DESCRIPTIONS[profile]),
              group: "profile",
              on: profile === option,
            }))}
            onSelect={(id) => {
              const profile = BACKGROUND_ACTIVITY_PROFILES.find((entry) => entry === id);
              if (profile !== undefined)
                void page.write(backgroundActivityProfileSettings(profile));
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
  page,
}: SectionProps & {
  readonly label: string;
  readonly setting: RetentionKey;
}) {
  const m = useMessages();
  const { targets, disabled } = page.availability([`storageCleanup.${setting}`]);
  const days = shared(targets, (target) => target.settings.storageCleanup[setting]);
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
    void page.write({ storageCleanup });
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
      disabled={disabled}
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

export function StorageCleanupSections({ page }: SectionProps) {
  const m = useMessages();
  const theme = useTheme();
  const [running, setRunning] = useState(false);
  const { selectedTargets: environments, targets } = page;
  const pending = targets.some(({ environment }) => !environments.includes(environment));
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
      page.canWrite(environment.environmentId) &&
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
  const { note } = page.availability([
    "storageCleanup.browserArtifactsAfterDays",
    "storageCleanup.logsAfterDays",
  ]);
  return (
    <>
      <GroupedSection
        title={m(msg("Storage cleanup"))}
        footer={note ?? m(msg("Browser captures and old logs past this age are deleted."))}
      >
        <RetentionRow
          page={page}
          label={m(msg("Browser artifacts"))}
          setting="browserArtifactsAfterDays"
        />
        <RetentionRow page={page} label={m(msg("Rotated logs"))} setting="logsAfterDays" />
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
  const symbolOf = useEnvironmentSymbol();
  return (
    <GroupedRow
      icon={symbolOf(environment.environmentId)}
      title={environment.label}
      detail={
        AsyncResult.isFailure(query)
          ? m(msg("Unavailable"))
          : AsyncResult.isSuccess(query)
            ? storageCleanupRunLabel(report, nowMs, m)
            : m(msg("Loading…"))
      }
      {...(report === null
        ? {}
        : {
            chevron: true,
            onPress: () => alert(environment.label, storageCleanupRunDetails(report, nowMs, m)),
          })}
    />
  );
}

/** Which feedback agents send about T3 Code, on every selected environment that offers it. */
export function AgentFeedbackSection({ page }: SectionProps) {
  const m = useMessages();
  const supported = page.targets.filter(
    (target) => target.environment.serverConfig.environment.capabilities.agentFeedback === true,
  );
  if (supported.length === 0) return null;
  const { targets, disabled, note } = settingAvailability(
    supported,
    ["agentFeedback"],
    page.canWrite,
    m,
  );
  const mode = shared(targets, (target) => target.settings.agentFeedback.mode);
  const title = m(msg("Agent feedback"));
  return (
    <GroupedSection
      footer={
        note ??
        m(msg("Reports go to the T3 team. Ones you ask for include an outline of recent turns."))
      }
    >
      <ValueRow
        label={title}
        value={mode === undefined ? m(msg("Mixed")) : m(AGENT_FEEDBACK_MODE_LABELS[mode])}
        chevron="down"
        disabled={disabled}
        menu={
          <MenuOverlay
            accessibilityTitle={title}
            items={AgentFeedbackMode.literals.map((id) => ({
              id,
              title: m(AGENT_FEEDBACK_MODE_LABELS[id]),
              subtitle: m(AGENT_FEEDBACK_MODE_DESCRIPTIONS[id]),
              group: "mode",
              on: id === mode,
            }))}
            onSelect={(id) => {
              if (!isAgentFeedbackMode(id)) return;
              void page.write({ agentFeedback: { mode: id } }, ({ environmentId }) =>
                supported.some((target) => target.environmentId === environmentId)
                  ? null
                  : m(msg("Needs an update")),
              );
            }}
          />
        }
      />
    </GroupedSection>
  );
}
