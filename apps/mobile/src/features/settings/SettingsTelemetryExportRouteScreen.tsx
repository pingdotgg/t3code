import { useNavigation, usePreventRemove } from "@react-navigation/native";
import {
  editTelemetryDraft,
  sharedTelemetryUrl,
  TELEMETRY_SIGNALS,
  type TelemetryEndpointCheck,
  telemetryCheckKey,
  telemetryChecksToRun,
  telemetryDraftPatch,
  telemetryDraftProblem,
  type TelemetryExportDraft,
  type TelemetryExportMember,
  telemetryStatusRows,
} from "@t3tools/client-runtime/server-diagnostics";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useEffectEvent, useState } from "react";
import { Keyboard } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { DiagnosticsListRow, DiagnosticsNote } from "./components/DiagnosticsPage";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import { useScopedServerSettings } from "./useScopedServerSettings";

/** Where the selected environments send their traces, metrics and logs. */
export function SettingsTelemetryExportRouteScreen() {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { selectedTargets } = useSettingsEnvironmentFilter();
  const writable = useEnvironmentsWithScope(selectedTargets, AuthSettingsWriteScope);
  const { targets, pending, lockedReason, write } = useScopedServerSettings();
  const checkEndpoint = useAtomCommand(serverEnvironment.checkOtlpEndpoint, {
    reportFailure: false,
  });
  const [draft, setDraft] = useState<TelemetryExportDraft>({});
  const [checks, setChecks] = useState<ReadonlyMap<string, TelemetryEndpointCheck>>(new Map());
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const locked = lockedReason("observability");
  const changed = Object.keys(draft).length > 0;
  const members = targets
    .filter(
      ({ environment }, index) =>
        targets.findIndex(
          (other) => other.environment.environmentId === environment.environmentId,
        ) === index,
    )
    .map(({ environment, settings }): TelemetryExportMember => ({
      environmentId: environment.environmentId,
      label: environment.label,
      // While a save runs, `settings` holds only the endpoints it changes.
      settings: {
        observability: {
          ...environment.serverConfig.settings.observability,
          ...settings.observability,
        },
      },
      running: environment.serverConfig.observability,
      canCheck:
        environment.serverConfig.environment.capabilities.otlpEndpointCheck === true &&
        writable.has(environment.environmentId),
    }));

  const test = async (form: TelemetryExportDraft) => {
    await Promise.all(
      telemetryChecksToRun(members, form).map(async ({ environmentId, key, signal, url }) => {
        const attempt: TelemetryEndpointCheck = { url, result: null };
        const id = telemetryCheckKey(environmentId, key);
        setChecks((current) => new Map(current).set(id, attempt));
        const response = await checkEndpoint({ environmentId, input: { signal, url } });
        setChecks((current) => {
          if (current.get(id) !== attempt) return current;
          const next = new Map(current);
          if (response._tag === "Success") next.set(id, { url, result: response.value });
          else next.delete(id);
          return next;
        });
      }),
    );
  };
  const testSaved = useEffectEvent(() => void test({}));
  const checkable = members
    .filter(({ canCheck }) => canCheck)
    .map(({ environmentId }) => environmentId)
    .join();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks each environment whether its receiver answers, once it can be asked
  useEffect(() => {
    if (checkable !== "") queueMicrotask(testSaved);
  }, [checkable]);

  usePreventRemove(changed || saving, ({ data }) => {
    if (saving) return;
    Dialog.alert(gt`Discard changes?`, gt`Your unsaved changes will be lost.`, [
      { text: gt`Keep editing`, style: "cancel" },
      {
        text: gt`Discard changes`,
        style: "destructive",
        onPress: () => navigation.dispatch(data.action),
      },
    ]);
  });

  const save = async () => {
    Keyboard.dismiss();
    const wrong = telemetryDraftProblem(draft, m);
    setProblem(wrong);
    if (wrong !== null) return;
    setSaving(true);
    const done = await write(() => telemetryDraftPatch(draft));
    setSaving(false);
    if (!done) return;
    setDraft({});
    setSaved(true);
    void test(draft);
  };
  const testing = [...checks.values()].some(({ result }) => result === null);

  return (
    <SettingsScreen
      title={gt`OpenTelemetry export`}
      menus={[environmentMenu]}
      guardBack={changed || saving}
      confirm={
        locked === undefined && changed
          ? { label: gt`Save`, loading: saving, onPress: () => void save() }
          : undefined
      }
    >
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {members.length === 0 ? (
          <DiagnosticsNote>
            {pending ? gt`Loading…` : gt`Use the filter above to select a connected environment.`}
          </DiagnosticsNote>
        ) : (
          <>
            <SettingsSection
              separated
              problem={problem ?? undefined}
              footer={
                locked ??
                (saved && !changed
                  ? gt`Saved. Restart the server to apply.`
                  : gt`Sends to an OTLP HTTP receiver. Restart the server to apply.`)
              }
            >
              {TELEMETRY_SIGNALS.map(({ key, shortLabel, signal }) => {
                const shared = sharedTelemetryUrl(members, key);
                return (
                  <ListInputRow
                    key={key}
                    label={m(shortLabel)}
                    keyboard="url"
                    value={draft[key] ?? shared ?? ""}
                    placeholder={
                      shared === null && draft[key] === undefined
                        ? gt`Mixed`
                        : `http://localhost:4318/v1/${signal}`
                    }
                    disabled={locked !== undefined || saving}
                    onChangeText={(value) => {
                      setDraft((current) => editTelemetryDraft(members, current, key, value));
                      setSaved(false);
                      setProblem(null);
                    }}
                  />
                );
              })}
            </SettingsSection>
            <SettingsSection title={gt`Status`} separated>
              {telemetryStatusRows(members, draft, checks, m).map((row) => (
                <DiagnosticsListRow key={row.key} row={row} />
              ))}
              {checkable === "" ? null : (
                <ListActionRow
                  key="test"
                  icon="arrow.clockwise"
                  label={gt`Test endpoints`}
                  loading={testing}
                  disabled={saving || telemetryChecksToRun(members, draft).length === 0}
                  onPress={() => {
                    Keyboard.dismiss();
                    void test(draft);
                  }}
                />
              )}
            </SettingsSection>
          </>
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}
