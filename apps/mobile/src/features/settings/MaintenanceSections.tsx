import { useEnvironmentSymbol } from "../../components/EnvironmentMachineSymbol";
import { useAtomValue } from "@effect/atom-react";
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
import { AgentFeedbackMode, type StorageCleanupSettings } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { useNowMinuteMs } from "../../lib/clock";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSelectRow } from "./components/SettingsSelectRow";
import type { SettingsTarget } from "./settings-environment-filter";
import { settingAvailability } from "@t3tools/client-runtime/state/scoped-server-settings";
import type { ScopedSettings } from "./useScopedSettingsTargets";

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
  const gt = useGT();
  const m = useMessages();
  const { targets, disabled, note } = page.availability(["backgroundActivity"]);
  const option = shared(targets, (target) =>
    resolveBackgroundActivityProfileOption(target.settings),
  );
  return (
    <SettingsSection footer={note}>
      <SettingsSelectRow
        icon="timer"
        label={gt`Background activity`}
        value={
          option === undefined ? gt`Mixed` : m(BACKGROUND_ACTIVITY_PROFILE_OPTION_LABELS[option])
        }
        actions={
          disabled
            ? []
            : BACKGROUND_ACTIVITY_PROFILES.map((profile) => ({
                id: profile,
                title: m(BACKGROUND_ACTIVITY_PROFILE_LABELS[profile]),
                subtitle: m(BACKGROUND_ACTIVITY_PROFILE_DESCRIPTIONS[profile]),
                state: profile === option ? "on" : "off",
              }))
        }
        onSelect={(id) => {
          const profile = BACKGROUND_ACTIVITY_PROFILES.find((entry) => entry === id);
          if (profile !== undefined) void page.write(backgroundActivityProfileSettings(profile));
        }}
      />
    </SettingsSection>
  );
}

type RetentionKey = "browserArtifactsAfterDays" | "logsAfterDays";

function RetentionRow({
  icon,
  label,
  setting,
  borderTop,
  page,
}: SectionProps & {
  readonly icon: "globe" | "doc.text";
  readonly label: string;
  readonly setting: RetentionKey;
  readonly borderTop?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const { targets, disabled } = page.availability([`storageCleanup.${setting}`]);
  const days = shared(targets, (target) => target.settings.storageCleanup[setting]);
  const save = (next: number | null) => {
    if (next === days) return;
    const storageCleanup: Partial<StorageCleanupSettings> = { [setting]: next };
    if (
      next === null ||
      !storageRetentionDeletesMore(
        targets.map(
          (target) =>
            (
              appAtomRegistry.get(
                serverEnvironment.settingsValueAtom(target.environment.environmentId),
              ) ?? target.settings
            ).storageCleanup[setting],
        ),
        next,
      )
    )
      return void page.write({ storageCleanup });
    void Dialog.confirm({
      ...storageRetentionConfirmation(
        next,
        targets.map((target) => target.environment.label),
        m,
      ),
      destructive: true,
      onConfirm: () => void page.write({ storageCleanup }),
    });
  };
  const choices = [
    ...new Set([...STORAGE_RETENTION_DAYS, ...(typeof days === "number" ? [days] : [])]),
  ].sort((left, right) => left - right);
  return (
    <SettingsSelectRow
      icon={icon}
      label={label}
      value={days === undefined ? gt`Mixed` : storageRetentionLabel(days, m)}
      borderTop={borderTop === true}
      actions={
        disabled
          ? []
          : [
              {
                id: "off",
                title: storageRetentionLabel(null, m),
                state: days === null ? "on" : "off",
              },
              ...choices.map((choice) => ({
                id: String(choice),
                title: storageRetentionLabel(choice, m),
                state: days === choice ? ("on" as const) : ("off" as const),
              })),
              { id: "other", title: gt`Other…` },
            ]
      }
      onSelect={(id) => {
        if (id === "off") return save(null);
        if (id !== "other") return save(Number(id));
        void Dialog.prompt({
          title: label,
          message: gt`Delete after this many days.`,
          initialValue: typeof days === "number" ? String(days) : "",
          confirmText: gt`Save`,
          onConfirm: (text) => {
            const typed = parseStorageRetentionDays(text);
            if (typed !== null) save(typed);
          },
        });
      }}
    />
  );
}

export function StorageCleanupSections({ page }: SectionProps) {
  const gt = useGT();
  const m = useMessages();
  const run = useAtomCommand(serverEnvironment.runStorageCleanup, { reportFailure: false });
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
    setRunning(true);
    const failures = await Promise.all(
      runnable.map(async (environment) => {
        const result = await run({ environmentId: environment.environmentId, input: {} });
        const problem = storageCleanupProblem(result, m);
        return problem === null ? null : `${environment.label}: ${problem}`;
      }),
    );
    setRunning(false);
    const reasons = failures.filter((failure) => failure !== null);
    if (reasons.length > 0) Dialog.alert(gt`Cleanup failed`, reasons.join("\n\n"));
  };
  const { note } = page.availability([
    "storageCleanup.browserArtifactsAfterDays",
    "storageCleanup.logsAfterDays",
  ]);
  return (
    <>
      <SettingsSection
        title={gt`Storage cleanup`}
        footer={note ?? gt`Browser captures and old logs past this age are deleted.`}
      >
        <RetentionRow
          page={page}
          icon="globe"
          label={gt`Browser artifacts`}
          setting="browserArtifactsAfterDays"
        />
        <RetentionRow
          page={page}
          icon="doc.text"
          label={gt`Rotated logs`}
          setting="logsAfterDays"
          borderTop
        />
      </SettingsSection>
      {reporting.length > 0 ? (
        <SettingsSection
          title={gt`Last cleanup`}
          footer={
            reporting.some((entry) => hasStorageCleanupRules(entry.serverConfig.settings))
              ? undefined
              : gt`Turn on a cleanup rule to use this.`
          }
        >
          {reporting.map((environment) => (
            <LastCleanupRow key={environment.environmentId} environment={environment} />
          ))}
          <ListActionRow
            icon="trash"
            tone="danger"
            label={running ? gt`Deleting…` : gt`Delete now`}
            loading={running}
            // A run started now would use the rules from before the save.
            disabled={pending || runnable.length === 0}
            onPress={() =>
              void Dialog.confirm({
                ...storageCleanupConfirmation(
                  runnable.map((environment) => environment.label),
                  m,
                ),
                destructive: true,
                onConfirm: () => void deleteNow(),
              })
            }
          />
        </SettingsSection>
      ) : null}
    </>
  );
}

function LastCleanupRow({ environment }: { readonly environment: SettingsTarget }) {
  const gt = useGT();
  const m = useMessages();
  const nowMs = useNowMinuteMs();
  const query = useAtomValue(
    serverEnvironment.storageCleanupReport({
      environmentId: environment.environmentId,
      input: {},
    }),
  );
  const report = AsyncResult.isSuccess(query) ? query.value : null;
  const symbolOf = useEnvironmentSymbol();
  return (
    <ListRow
      icon={symbolOf(environment.environmentId)}
      label={environment.label}
      detail={
        AsyncResult.isFailure(query)
          ? gt`Unavailable`
          : AsyncResult.isSuccess(query)
            ? storageCleanupRunLabel(report, nowMs, m)
            : gt`Loading…`
      }
      disabled={report === null}
      onPress={() => {
        if (report !== null)
          Dialog.alert(environment.label, storageCleanupRunDetails(report, nowMs, m));
      }}
    />
  );
}

/** Which feedback agents send about T3 Code, on every selected environment that offers it. */
export function AgentFeedbackSection({ page }: SectionProps) {
  const gt = useGT();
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
  return (
    <SettingsSection
      footer={
        note ?? gt`Reports go to the T3 team. Ones you ask for include an outline of recent turns.`
      }
    >
      <SettingsSelectRow
        icon="bubble.left"
        label={gt`Agent feedback`}
        value={mode === undefined ? gt`Mixed` : m(AGENT_FEEDBACK_MODE_LABELS[mode])}
        actions={
          disabled
            ? []
            : AgentFeedbackMode.literals.map((choice) => ({
                id: choice,
                title: m(AGENT_FEEDBACK_MODE_LABELS[choice]),
                subtitle: m(AGENT_FEEDBACK_MODE_DESCRIPTIONS[choice]),
                state: choice === mode ? "on" : "off",
              }))
        }
        onSelect={(id) => {
          if (!isAgentFeedbackMode(id)) return;
          void page.write({ agentFeedback: { mode: id } }, ({ environmentId }) =>
            supported.some((target) => target.environmentId === environmentId)
              ? null
              : gt`Needs an update`,
          );
        }}
      />
    </SettingsSection>
  );
}
