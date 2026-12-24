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
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { useEffect, useEffectEvent, useLayoutEffect, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { readEnvironmentScope, serverEnvironment } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { dismissKeyboard, showAlert } from "../../ui/uikit.ts";
import { ActionRow, FieldRow, Note, SettingsPage } from "./controls.tsx";
import { DiagnosticsListRow } from "./DiagnosticsPage.tsx";
import { useSettingsEnvironmentMenu } from "./EnvironmentPicker.tsx";
import { useScopedServerSettings } from "./useScopedServerSettings.ts";

// A page that Back closed before "Keep editing" was chosen opens again with what it held.
let held: TelemetryExportDraft | null = null;

/** Where the selected environments send their traces, metrics and logs. */
export function TelemetryExportScreen() {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { targets, pending, lockedReason, write } = useScopedServerSettings();
  const [draft, setDraft] = useState<TelemetryExportDraft>(() => {
    const kept = held;
    held = null;
    return kept ?? {};
  });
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
        readEnvironmentScope(environment.environmentId, AuthSettingsWriteScope),
    }));

  const test = async (form: TelemetryExportDraft) => {
    await Promise.all(
      telemetryChecksToRun(members, form).map(async ({ environmentId, key, signal, url }) => {
        const attempt: TelemetryEndpointCheck = { url, result: null };
        const id = telemetryCheckKey(environmentId, key);
        setChecks((current) => new Map(current).set(id, attempt));
        const response = await runAtomCommand(
          appAtomRegistry,
          serverEnvironment.checkOtlpEndpoint,
          { environmentId, input: { signal, url } },
          { reportFailure: false },
        );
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
  // As the page opens, each environment says whether its receiver answers.
  const testSaved = useEffectEvent(() => void test({}));
  const checkable = members
    .filter(({ canCheck }) => canCheck)
    .map(({ environmentId }) => environmentId)
    .join();
  useEffect(() => {
    if (checkable !== "") queueMicrotask(testSaved);
  }, [checkable]);

  useLayoutEffect(() => {
    if (!changed) return;
    return navigation.addListener("beforeRemove", (event) => {
      const { action } = event.data;
      // UIKit reports Back only once the page is gone, so it closes and "Keep editing" opens it
      // again, as on a provider's page.
      const closed = Platform.OS === "ios" && action.type === "POP";
      if (!closed) event.preventDefault();
      void showAlert(m(msg("Discard changes?")), m(msg("Your unsaved changes will be lost.")), [
        { title: m(msg("Keep editing")), style: "cancel" },
        { title: m(msg("Discard changes")), style: "destructive" },
      ]).then((choice) => {
        if (choice === 1) {
          if (!closed) navigation.dispatch(action);
        } else if (closed) {
          held = draft;
          navigation.push("TelemetryExport");
        }
      });
    });
  }, [changed, draft, navigation, m]);

  const save = async () => {
    if (saving) return;
    dismissKeyboard();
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
    <View layout={{ flex: 1 }}>
      <NavigationBar
        itemStyle="standard"
        title={{ text: m(msg("OpenTelemetry export")) }}
        {...(environmentMenu.filters === null ? {} : { filters: environmentMenu.filters })}
        {...(locked === undefined && changed
          ? {
              confirm: {
                label: m(msg("Save")),
                busyLabel: saving ? m(msg("Saving…")) : undefined,
                onPress: () => void save(),
              },
            }
          : {})}
      />
      <SettingsPage lazy>
        {members.length === 0 ? (
          <Note key="empty">
            {pending
              ? m(msg("Loading…"))
              : m(msg("Use the filter above to select a connected environment."))}
          </Note>
        ) : (
          <>
            <GroupedSection
              key="endpoints"
              separated
              problem={problem ?? undefined}
              footer={
                locked ??
                (saved && !changed
                  ? m(msg("Saved. Restart the server to apply."))
                  : m(msg("Sends to an OTLP HTTP receiver. Restart the server to apply.")))
              }
            >
              {TELEMETRY_SIGNALS.map(({ key, shortLabel, signal }) => {
                const shared = sharedTelemetryUrl(members, key);
                return (
                  <FieldRow
                    // The input is uncontrolled: a value saved elsewhere replaces it by its key.
                    key={`${key}:${shared ?? "mixed"}`}
                    label={m(shortLabel)}
                    verbatim
                    defaultValue={draft[key] ?? shared ?? ""}
                    placeholder={
                      shared === null ? m(msg("Mixed")) : `http://localhost:4318/v1/${signal}`
                    }
                    disabled={locked !== undefined || saving}
                    onChange={(value) => {
                      setDraft((current) => editTelemetryDraft(members, current, key, value));
                      setSaved(false);
                      setProblem(null);
                    }}
                  />
                );
              })}
            </GroupedSection>
            <GroupedSection key="status" title={m(msg("Status"))} separated>
              {telemetryStatusRows(members, draft, checks, m).map((row) => (
                <DiagnosticsListRow key={row.key} row={row} />
              ))}
              {checkable === "" ? null : (
                <ActionRow
                  key="test"
                  icon="arrow.clockwise"
                  title={m(msg("Test endpoints"))}
                  busy={testing}
                  spinner
                  disabled={saving || telemetryChecksToRun(members, draft).length === 0}
                  onPress={() => {
                    dismissKeyboard();
                    void test(draft);
                  }}
                />
              )}
            </GroupedSection>
          </>
        )}
      </SettingsPage>
    </View>
  );
}
