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
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { AgentFeedbackMode } from "@t3tools/contracts/settings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { type M, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Keyboard } from "react-native";

import { ENVIRONMENT_MACHINE_SYMBOLS } from "../../components/EnvironmentMachineSymbol";
import type { AppSymbolName } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import { Sheet } from "../../components/ui/Sheet";
import { SheetFormScrollView } from "../../components/ui/SheetFormScrollView";
import { useNowMinuteMs } from "../../lib/clock";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSelectRow } from "./components/SettingsSelectRow";
import type { SettingsTarget } from "./settings-environment-filter";
import { canWriteSettingsNow, type ScopedSettings } from "./useScopedSettingsTargets";

/** The page's targets whose environment has `capability`. */
const offering = (
  { targets }: ScopedSettings,
  capability: keyof ExecutionEnvironmentCapabilities,
) =>
  targets.filter(
    ({ environment }) => environment.serverConfig.environment.capabilities[capability] === true,
  );

export function BackgroundActivitySection({ page }: { readonly page: ScopedSettings }) {
  const gt = useGT();
  const m = useMessages();
  const { targets, disabled, note } = page.availability(["backgroundActivity"]);
  const { shared, setOn } = settingInUse(targets, resolveBackgroundActivityProfileOption);
  const advancedOn = setOn("advanced");
  return (
    <SettingsSection>
      <SettingsSelectRow
        icon="timer"
        label={gt`Background activity`}
        value={
          shared === undefined
            ? gt({ context: "values differ across targets" })`Mixed`
            : m(BACKGROUND_ACTIVITY_PROFILE_OPTION_LABELS[shared])
        }
        description={note}
        disabled={disabled}
        actions={[
          ...BACKGROUND_ACTIVITY_PROFILES.map((id) => ({
            id,
            title: m(BACKGROUND_ACTIVITY_PROFILE_OPTION_LABELS[id]),
            subtitle: m(setOn(id) ?? BACKGROUND_ACTIVITY_PROFILE_DESCRIPTIONS[id]),
            state: id === shared ? ("on" as const) : ("off" as const),
          })),
          // Advanced is each environment's own intervals, so it can be seen here but not picked.
          ...(advancedOn === undefined
            ? []
            : [
                {
                  id: "advanced",
                  title: m(BACKGROUND_ACTIVITY_PROFILE_OPTION_LABELS.advanced),
                  subtitle: m(advancedOn),
                  attributes: { disabled: true },
                },
              ]),
        ]}
        onSelect={(id) => {
          const profile = BACKGROUND_ACTIVITY_PROFILES.find((entry) => entry === id);
          if (profile !== undefined) void page.write(backgroundActivityProfileSettings(profile));
        }}
      />
    </SettingsSection>
  );
}

const retentionAvailability = (page: ScopedSettings, setting: StorageRetentionKey, m: M) =>
  settingAvailability(
    offering(page, "storageCleanup"),
    [`storageCleanup.${setting}`],
    page.access,
    m,
  );

/** Saves an age, after asking where it deletes more. `onSave` gets whether it was saved. */
function saveRetention(
  page: ScopedSettings,
  setting: StorageRetentionKey,
  days: number | null,
  m: M,
  onSave?: (saved: Promise<boolean>) => void,
) {
  const { targets } = retentionAvailability(page, setting, m);
  const question = storageRetentionConfirmation(targets, setting, days, m);
  const save = () => {
    const saved = page.write({ storageCleanup: { [setting]: days } }, targets);
    onSave?.(saved);
  };
  if (question === null) save();
  else Dialog.confirm({ ...question, destructive: true, onConfirm: save });
}

function RetentionRow(props: {
  readonly page: ScopedSettings;
  readonly icon: AppSymbolName;
  readonly setting: StorageRetentionKey;
  readonly onOtherAge: (setting: StorageRetentionKey) => void;
}) {
  const { page, setting } = props;
  const gt = useGT();
  const m = useMessages();
  const { targets, disabled, note } = retentionAvailability(page, setting, m);
  const { values, shared, setOn } = settingInUse(
    targets,
    (settings) => settings.storageCleanup[setting],
  );
  return (
    <SettingsSelectRow
      icon={props.icon}
      label={m(STORAGE_RETENTION_TITLES[setting])}
      value={
        shared === undefined
          ? gt({ context: "values differ across targets" })`Mixed`
          : storageRetentionLabel(shared, m)
      }
      description={note}
      disabled={disabled}
      actions={[
        ...storageRetentionAges(values).map((days) => {
          const where = setOn(days);
          return {
            id: String(days),
            title: storageRetentionLabel(days, m),
            ...(where === undefined ? {} : { subtitle: m(where) }),
            state: days === shared ? ("on" as const) : ("off" as const),
          };
        }),
        { id: "other", title: gt({ context: "enter another number of days" })`Other…` },
      ]}
      onSelect={(id) => {
        if (id === "other") props.onOtherAge(setting);
        else saveRetention(page, setting, id === "null" ? null : Number(id), m);
      }}
    />
  );
}

/** Any other number of days before one kind of file is deleted. */
export function StorageAgeSheet(props: {
  readonly setting: StorageRetentionKey;
  readonly page: ScopedSettings;
  readonly onClose: () => void;
}) {
  const { page, setting } = props;
  const gt = useGT();
  const m = useMessages();
  const { targets, disabled, note } = retentionAvailability(page, setting, m);
  const [opened] = useState(() => {
    const { shared } = settingInUse(targets, (settings) => settings.storageCleanup[setting]);
    return shared == null ? "" : String(shared);
  });
  const [text, setText] = useState(opened);
  const [problem, setProblem] = useState<string>();
  const [open, setOpen] = useState(true);
  const [saving, setSaving] = useState(false);
  const save = () => {
    Keyboard.dismiss();
    const days = parseStorageRetentionDays(text);
    if (days === null) setProblem(gt`Enter a number of days`);
    else if (disabled) {
      setProblem(note ?? gt`The environment is not connected. Reconnect it and try again.`);
    } else {
      saveRetention(page, setting, days, m, (saved) => {
        setSaving(true);
        void saved.then((done) => {
          setSaving(false);
          if (done) setOpen(false);
        });
      });
    }
  };
  return (
    <Sheet
      title={m(STORAGE_RETENTION_TITLES[setting])}
      open={open}
      dismissDisabled={saving}
      onCloseRequest={
        text.trim() === opened
          ? undefined
          : () =>
              Dialog.alert(gt`Discard changes?`, gt`Your unsaved changes will be lost.`, [
                { text: gt`Keep editing`, style: "cancel" },
                {
                  text: gt`Discard changes`,
                  style: "destructive",
                  onPress: () => setOpen(false),
                },
              ])
      }
      confirm={{ label: gt`Save`, loading: saving, onPress: save }}
      onClose={props.onClose}
    >
      <SheetFormScrollView>
        <ListSection problem={problem} footer={gt`Older files are deleted.`}>
          <ListInputRow
            label={gt`Days`}
            keyboard="verbatim"
            autoFocus
            disabled={saving}
            value={text}
            placeholder="30"
            onChangeText={(next) => {
              setText(next);
              setProblem(undefined);
            }}
          />
        </ListSection>
      </SheetFormScrollView>
    </Sheet>
  );
}

export function StorageCleanupSections(props: {
  readonly page: ScopedSettings;
  readonly onOtherAge: (setting: StorageRetentionKey) => void;
}) {
  const { page } = props;
  const gt = useGT();
  const m = useMessages();
  const run = useAtomCommand(serverEnvironment.runStorageCleanup, { reportFailure: false });
  const [running, setRunning] = useState(false);
  if (offering(page, "storageCleanup").length === 0) return null;
  const reporting = offering(page, "storageCleanupRun").map(({ environment }) => environment);
  const runnable = reporting.filter(
    ({ environmentId, serverConfig }) =>
      page.access.canWrite(environmentId) && hasStorageCleanupRules(serverConfig.settings),
  );
  /** Resolves why it left something behind, or null once it removed all it should. */
  const runCleanup = async (environment: SettingsTarget): Promise<string | null> => {
    const { environmentId } = environment;
    const holds = await storageCleanupRulesHold(appAtomRegistry, environment, (id) =>
      appAtomRegistry.get(serverEnvironment.settingsValueAtom(id)),
    );
    if (!holds) return gt`The cleanup rules changed. Check them and try again.`;
    if (!canWriteSettingsNow(environmentId)) return gt`You don't have permission`;
    return storageCleanupProblem(await run({ environmentId, input: {} }), m);
  };
  const deleteNow = async () => {
    setRunning(true);
    const problems = await Promise.all(
      runnable.map(async (environment) => {
        const problem = await runCleanup(environment);
        return problem === null ? [] : [`${environment.label}: ${problem}`];
      }),
    );
    setRunning(false);
    const reasons = problems.flat();
    if (reasons.length > 0) Dialog.alert(gt`Cleanup failed`, reasons.join("\n\n"));
  };
  return (
    <>
      <SettingsSection
        separated
        title={gt`Storage cleanup`}
        footer={gt`Browser captures and old logs past this age are deleted.`}
      >
        <RetentionRow
          page={page}
          icon="globe"
          setting="browserArtifactsAfterDays"
          onOtherAge={props.onOtherAge}
        />
        <RetentionRow
          page={page}
          icon="doc.text"
          setting="logsAfterDays"
          onOtherAge={props.onOtherAge}
        />
      </SettingsSection>
      {reporting.length === 0 ? null : (
        <SettingsSection
          separated
          title={gt`Last cleanup`}
          footer={gt`Delete now runs every cleanup rule that is on, worktrees too.`}
        >
          {reporting.map((environment) => (
            <LastCleanupRow key={environment.environmentId} environment={environment} />
          ))}
          <ListActionRow
            icon="trash"
            tone="danger"
            label={running ? gt`Deleting…` : gt`Delete now`}
            loading={running}
            disabled={runnable.length === 0}
            onPress={() =>
              Dialog.confirm({
                ...storageCleanupConfirmation(
                  runnable.map(({ label }) => label),
                  m,
                ),
                destructive: true,
                onConfirm: () => void deleteNow(),
              })
            }
          />
        </SettingsSection>
      )}
    </>
  );
}

function LastCleanupRow({ environment }: { readonly environment: SettingsTarget }) {
  const { environmentId, label } = environment;
  const gt = useGT();
  const m = useMessages();
  const nowMs = useNowMinuteMs();
  const query = useAtomValue(serverEnvironment.storageCleanupReport({ environmentId, input: {} }));
  const report = AsyncResult.isSuccess(query) ? query.value : null;
  return (
    <ListRow
      icon={ENVIRONMENT_MACHINE_SYMBOLS[resolveEnvironmentMachineKind(environment.serverConfig)]}
      label={label}
      detail={
        AsyncResult.isFailure(query)
          ? gt`Unavailable`
          : AsyncResult.isSuccess(query)
            ? storageCleanupRunLabel(report, nowMs, m)
            : gt`Loading…`
      }
      disabled={report === null}
      onPress={() => {
        if (report !== null) Dialog.alert(label, storageCleanupRunDetails(report, nowMs, m));
      }}
    />
  );
}

/** Which feedback agents send about T3 Code, on every selected environment that offers it. */
export function AgentFeedbackSection({ page }: { readonly page: ScopedSettings }) {
  const gt = useGT();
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
    <SettingsSection
      footer={gt`Reports go to the T3 team. Ones you ask for include an outline of recent turns.`}
    >
      <SettingsSelectRow
        icon="bubble.left"
        label={gt`Agent feedback`}
        value={
          shared === undefined
            ? gt({ context: "values differ across targets" })`Mixed`
            : m(AGENT_FEEDBACK_MODE_LABELS[shared])
        }
        description={note}
        disabled={disabled}
        actions={AgentFeedbackMode.literals.map((mode) => ({
          id: mode,
          title: m(AGENT_FEEDBACK_MODE_LABELS[mode]),
          subtitle: m(setOn(mode) ?? AGENT_FEEDBACK_MODE_DESCRIPTIONS[mode]),
          state: mode === shared ? ("on" as const) : ("off" as const),
        }))}
        onSelect={(id) => {
          const mode = AgentFeedbackMode.literals.find((entry) => entry === id);
          if (mode !== undefined) void page.write({ agentFeedback: { mode } }, targets);
        }}
      />
    </SettingsSection>
  );
}
