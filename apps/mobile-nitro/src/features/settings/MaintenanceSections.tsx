import { useAtomValue } from "@effect/atom-react";
import {
  BACKGROUND_ACTIVITY_PROFILE_DESCRIPTIONS,
  BACKGROUND_ACTIVITY_PROFILE_OPTION_LABELS,
  BACKGROUND_ACTIVITY_PROFILES,
  backgroundActivityProfileSettings,
  resolveBackgroundActivityProfileOption,
} from "@t3tools/client-runtime/background-activity";
import {
  AGENT_FEEDBACK_MODE_DESCRIPTIONS,
  AGENT_FEEDBACK_MODE_LABELS,
} from "@t3tools/client-runtime/contract-labels";
import { settingAvailability, settingInUse } from "@t3tools/client-runtime/setting-switch";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  hasStorageCleanupRules,
  parseStorageRetentionDays,
  storageCleanupConfirmation,
  storageCleanupProblem,
  storageCleanupRulesHold,
  storageCleanupRunDetails,
  storageCleanupRunLabel,
  storageRetentionAges,
  storageRetentionConfirmation,
  type StorageRetentionKey,
  STORAGE_RETENTION_TITLES,
  storageRetentionLabel,
} from "@t3tools/client-runtime/storage-cleanup";
import type { ExecutionEnvironmentCapabilities } from "@t3tools/contracts/environment";
import { AgentFeedbackMode } from "@t3tools/contracts/settings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { useEnvironmentSymbol } from "../../state/environmentSymbol.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { alert, confirm, dismissKeyboard } from "../../ui/uikit.ts";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";
import { ActionRow, ChoiceMenuRow, FieldRow, SettingsPage, ValueRow } from "./controls.tsx";
import type { SettingsTarget } from "./EnvironmentPicker.tsx";
import { useGuardedDraft } from "./useGuardedDraft.ts";
import {
  canWriteSettingsNow,
  type ScopedSettings,
  useScopedSettingsTargets,
} from "./useScopedSettingsTargets.ts";

const mixedLabel = msg({ context: "values differ across targets" })`Mixed`;

/** The page's targets whose environment has `capability`. */
const offering = (
  { targets }: ScopedSettings,
  capability: keyof ExecutionEnvironmentCapabilities,
) =>
  targets.filter(
    ({ environment }) => environment.serverConfig.environment.capabilities[capability] === true,
  );

export function BackgroundActivitySection({ page }: { readonly page: ScopedSettings }) {
  const m = useMessages();
  const { targets, disabled, note } = page.availability(["backgroundActivity"]);
  const { shared, setOn } = settingInUse(targets, resolveBackgroundActivityProfileOption);
  const advancedOn = setOn("advanced");
  return (
    <GroupedSection>
      <ChoiceMenuRow
        icon="timer"
        label={m(msg("Background activity"))}
        options={[
          ...BACKGROUND_ACTIVITY_PROFILES.map((id) => ({
            id,
            title: BACKGROUND_ACTIVITY_PROFILE_OPTION_LABELS[id],
            description: setOn(id) ?? BACKGROUND_ACTIVITY_PROFILE_DESCRIPTIONS[id],
          })),
          // Advanced is each environment's own intervals, so it can be seen here but not picked.
          ...(advancedOn === undefined
            ? []
            : [
                {
                  id: "advanced" as const,
                  title: BACKGROUND_ACTIVITY_PROFILE_OPTION_LABELS.advanced,
                  denied: m(advancedOn),
                },
              ]),
        ]}
        selected={shared ?? null}
        unselected={m(
          shared === undefined ? mixedLabel : BACKGROUND_ACTIVITY_PROFILE_OPTION_LABELS[shared],
        )}
        disabled={disabled}
        {...(note === undefined ? {} : { line: note })}
        onSelect={(id) => {
          if (id !== "advanced") void page.write(backgroundActivityProfileSettings(id));
        }}
      />
    </GroupedSection>
  );
}

const retentionAvailability = (
  page: ScopedSettings,
  setting: StorageRetentionKey,
  m: typeof mNow,
) =>
  settingAvailability(
    offering(page, "storageCleanup"),
    [`storageCleanup.${setting}`],
    page.access,
    m,
  );

/** Saves an age, after asking where it deletes more. Resolves whether it was saved. */
async function saveRetention(
  page: ScopedSettings,
  setting: StorageRetentionKey,
  days: number | null,
): Promise<boolean> {
  const { targets } = retentionAvailability(page, setting, mNow);
  const question = storageRetentionConfirmation(targets, setting, days, mNow);
  if (question !== null && !(await confirm({ ...question, destructive: true }))) return false;
  return page.write({ storageCleanup: { [setting]: days } }, targets);
}

function RetentionRow(props: {
  readonly page: ScopedSettings;
  readonly icon: string;
  readonly setting: StorageRetentionKey;
}) {
  const { page, setting } = props;
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { targets, disabled, note } = retentionAvailability(page, setting, m);
  const { values, shared, setOn } = settingInUse(
    targets,
    (settings) => settings.storageCleanup[setting],
  );
  return (
    <ChoiceMenuRow
      icon={props.icon}
      label={m(STORAGE_RETENTION_TITLES[setting])}
      options={[
        ...storageRetentionAges(values).map((days) => {
          const where = setOn(days);
          return {
            id: String(days),
            title: storageRetentionLabel(days, m),
            ...(where === undefined ? {} : { description: where }),
          };
        }),
        { id: "other", title: msg({ context: "enter another number of days" })`Other…` },
      ]}
      selected={shared === undefined ? null : String(shared)}
      unselected={m(mixedLabel)}
      disabled={disabled}
      {...(note === undefined ? {} : { line: note })}
      onSelect={(id) => {
        if (id === "other") navigation.push("StorageAge", { setting });
        else void saveRetention(page, setting, id === "null" ? null : Number(id));
      }}
    />
  );
}

/** Any other number of days before one kind of file is deleted. */
export function StorageAgeScreen() {
  const { setting } = useRoute().params as SettingsRoutes["StorageAge"];
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const page = useScopedSettingsTargets();
  const { targets, disabled, note } = retentionAvailability(page, setting, m);
  const [opened] = useState(() => {
    const { shared } = settingInUse(targets, (settings) => settings.storageCleanup[setting]);
    return shared == null ? "" : String(shared);
  });
  const { draft, setDraft, leave, restore } = useGuardedDraft({
    key: `storage-age:${setting}`,
    initial: opened,
    changed: (text) => text.trim() !== opened,
    reopen: () => navigation.push("StorageAge", { setting }),
  });
  const [problem, setProblem] = useState<string | undefined>();
  const [saving, setSaving] = useState(false);
  const save = async () => {
    if (saving) return;
    dismissKeyboard();
    const days = parseStorageRetentionDays(draft);
    if (days === null) setProblem(m(msg("Enter a number of days")));
    else if (disabled) {
      setProblem(note ?? m(msg("The environment is not connected. Reconnect it and try again.")));
    } else {
      setSaving(true);
      const saved = await saveRetention(page, setting, days);
      setSaving(false);
      if (saved) leave();
      else restore();
    }
  };
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        itemStyle="standard"
        title={{ text: m(STORAGE_RETENTION_TITLES[setting]) }}
        confirm={{
          label: m(msg("Save")),
          busyLabel: saving ? m(msg("Saving…")) : undefined,
          onPress: () => void save(),
        }}
      />
      <SettingsPage lazy>
        <GroupedSection problem={problem} footer={m(msg("Older files are deleted."))}>
          <FieldRow
            label={m(msg("Days"))}
            placeholder="30"
            defaultValue={draft}
            verbatim
            autoFocus
            disabled={saving}
            onChange={(text) => {
              setDraft(text);
              setProblem(undefined);
            }}
          />
        </GroupedSection>
      </SettingsPage>
    </View>
  );
}

export function StorageCleanupSections({ page }: { readonly page: ScopedSettings }) {
  const m = useMessages();
  const symbolOf = useEnvironmentSymbol();
  const [running, setRunning] = useState(false);
  if (offering(page, "storageCleanup").length === 0) return null;
  const reporting = offering(page, "storageCleanupRun").map(({ environment }) => environment);
  const runnable = reporting.filter(
    ({ environmentId, serverConfig }) =>
      page.access.canWrite(environmentId) && hasStorageCleanupRules(serverConfig.settings),
  );
  const deleteNow = async () => {
    const question = storageCleanupConfirmation(
      runnable.map(({ label }) => label),
      m,
    );
    if (!(await confirm({ ...question, destructive: true }))) return;
    setRunning(true);
    const problems = await Promise.all(
      runnable.map(async (environment) => {
        const problem = await runCleanup(environment);
        return problem === null ? [] : [`${environment.label}: ${problem}`];
      }),
    );
    setRunning(false);
    const reasons = problems.flat();
    if (reasons.length > 0) alert(mNow(msg("Cleanup failed")), reasons.join("\n\n"));
  };
  return (
    <>
      <GroupedSection
        separated
        title={m(msg("Storage cleanup"))}
        footer={m(msg("Browser captures and old logs past this age are deleted."))}
      >
        <RetentionRow page={page} icon="globe" setting="browserArtifactsAfterDays" />
        <RetentionRow page={page} icon="doc.text" setting="logsAfterDays" />
      </GroupedSection>
      {reporting.length === 0 ? null : (
        <GroupedSection
          separated
          title={m(msg("Last cleanup"))}
          footer={m(msg("Delete now runs every cleanup rule that is on, worktrees too."))}
        >
          {reporting.map((environment) => (
            <LastCleanupRow
              key={environment.environmentId}
              environment={environment}
              icon={symbolOf(environment.environmentId)}
            />
          ))}
          <ActionRow
            icon="trash"
            title={m(msg("Delete now"))}
            busyTitle={m(msg("Deleting…"))}
            busy={running}
            spinner
            destructive
            disabled={runnable.length === 0}
            onPress={() => void deleteNow()}
          />
        </GroupedSection>
      )}
    </>
  );
}

/** Resolves why it left something behind, or null once it removed all it should. */
async function runCleanup(environment: SettingsTarget): Promise<string | null> {
  const { environmentId } = environment;
  const holds = await storageCleanupRulesHold(appAtomRegistry, environment, (id) =>
    appAtomRegistry.get(serverEnvironment.settingsValueAtom(id)),
  );
  if (!holds) return mNow(msg("The cleanup rules changed. Check them and try again."));
  if (!canWriteSettingsNow(environmentId)) return mNow(msg("You don't have permission"));
  const result = await runAtomCommand(
    appAtomRegistry,
    serverEnvironment.runStorageCleanup,
    { environmentId, input: {} },
    { reportFailure: false },
  );
  return storageCleanupProblem(result, mNow);
}

function LastCleanupRow(props: { readonly environment: SettingsTarget; readonly icon: string }) {
  const { environmentId, label } = props.environment;
  const m = useMessages();
  const nowMs = useNowMinuteMs();
  const query = useAtomValue(serverEnvironment.storageCleanupReport({ environmentId, input: {} }));
  const report = AsyncResult.isSuccess(query) ? query.value : null;
  return (
    <ValueRow
      icon={props.icon}
      label={label}
      value={
        AsyncResult.isFailure(query)
          ? m(msg("Unavailable"))
          : AsyncResult.isSuccess(query)
            ? storageCleanupRunLabel(report, nowMs, m)
            : m(msg("Loading…"))
      }
      {...(report === null
        ? {}
        : {
            chevron: "right",
            onPress: () => alert(label, storageCleanupRunDetails(report, nowMs, m)),
          })}
    />
  );
}

/** Which feedback agents send about T3 Code, on every selected environment that offers it. */
export function AgentFeedbackSection({ page }: { readonly page: ScopedSettings }) {
  const m = useMessages();
  const supported = offering(page, "agentFeedback");
  if (supported.length === 0) return null;
  const { targets, disabled, note } = settingAvailability(
    supported,
    ["agentFeedback"],
    page.access,
    m,
  );
  const { shared, setOn } = settingInUse(targets, (settings) => settings.agentFeedback.mode);
  return (
    <GroupedSection
      footer={m(
        msg("Reports go to the T3 team. Ones you ask for include an outline of recent turns."),
      )}
    >
      <ChoiceMenuRow
        icon="bubble.left"
        label={m(msg("Agent feedback"))}
        options={AgentFeedbackMode.literals.map((id) => ({
          id,
          title: AGENT_FEEDBACK_MODE_LABELS[id],
          description: setOn(id) ?? AGENT_FEEDBACK_MODE_DESCRIPTIONS[id],
        }))}
        selected={shared ?? null}
        unselected={m(mixedLabel)}
        disabled={disabled}
        {...(note === undefined ? {} : { line: note })}
        onSelect={(mode) => void page.write({ agentFeedback: { mode } }, targets)}
      />
    </GroupedSection>
  );
}
