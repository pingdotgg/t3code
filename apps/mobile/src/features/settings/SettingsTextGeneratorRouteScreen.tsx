import {
  environmentWriteFailure,
  matrixState,
  matrixStateLabel,
  sortMatrixEnvironments,
} from "@t3tools/client-runtime/environment-matrix";
import type { ProvidersEnvironment } from "@t3tools/client-runtime/providers-matrix";
import {
  buildTextGeneratorRows,
  removeTextGenerator,
  setTextGeneratorEnabled,
  testTextGenerator,
  textGeneratorFailure,
  textGeneratorLock,
  type TextGeneratorRow,
} from "@t3tools/client-runtime/text-generators";
import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { MatrixListRow } from "./components/EnvironmentMatrix";
import { useReasonAlert } from "./components/ProblemRow";
import { ScopedSettingSwitch } from "./components/ScopedSettingSwitch";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { useProviderAccounts } from "./providers";
import { TextGeneratorSheet } from "./TextGeneratorsSection";
import { textGeneratorCommands } from "./textGenerators";

/** One text generator: its settings, trying it, and removing it. */
export function SettingsTextGeneratorRouteScreen({
  route,
}: StaticScreenProps<{ readonly generatorKey: string }>) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const showReason = useReasonAlert();
  const { environments, online } = useProviderAccounts();
  const rows = buildTextGeneratorRows(environments, m);
  // An edit changes the key, so the page then follows the generator by its first place.
  const [page, setPage] = useState({ key: route.params.generatorKey, place: "", name: "" });
  const placeOf = (row: (typeof rows)[number]) =>
    `${row.cells[0]!.environment.environmentId}:${row.cells[0]!.id}`;
  const row =
    rows.find(({ key }) => key === page.key) ??
    rows.find(({ cells }) =>
      cells.some(({ environment, id }) => `${environment.environmentId}:${id}` === page.place),
    );
  // Keeps the title while the page slides away after Remove.
  if (
    row !== undefined &&
    (row.key !== page.key || row.name !== page.name || page.place !== placeOf(row))
  ) {
    setPage({ key: row.key, name: row.name, place: placeOf(row) });
  }
  // Held here, so a dropped connection keeps the open sheet and what was typed in it.
  const [editing, setEditing] = useState<TextGeneratorRow | null>(null);
  const [busy, setBusy] = useState<"test" | "remove" | null>(null);
  const [tested, setTested] = useState<{ readonly problem: string | null } | null>(null);
  const cells = row?.cells ?? [];
  const lockOf = (environment: ProvidersEnvironment) => {
    const cell = cells.find((entry) => entry.environment === environment);
    return cell === undefined ? null : textGeneratorLock(environment, cell.id);
  };
  const editable = cells.filter(({ environment }) => lockOf(environment) === null);
  const testable = editable.filter(
    ({ environment, config }) => environment.online && config.enabled,
  );
  const single = environments.length === 1;
  const onlyLock = single && environments[0] !== undefined ? lockOf(environments[0]) : null;
  const test = async () => {
    setBusy("test");
    setTested(null);
    const outcome = await testTextGenerator(testable, textGeneratorCommands.listModels);
    setBusy(null);
    setTested({ problem: textGeneratorFailure(outcome, single, m) });
  };
  const remove = () => {
    const last = editable.length === cells.length;
    const places = editable.map(({ environment }) => environment.label).join(", ");
    void Dialog.confirm({
      title: gt("Remove {label}?", { label: page.name }),
      message: gt(
        "This deletes its API key on {environments}. What it writes goes back to the text generation model.",
        { environments: places },
      ),
      confirmText: gt("Remove"),
      destructive: true,
      onConfirm: () => {
        setBusy("remove");
        void removeTextGenerator(editable, textGeneratorCommands.update).then((outcome) => {
          setBusy(null);
          const failure = environmentWriteFailure(outcome, m);
          if (failure !== null) Dialog.alert(failure.title, failure.message);
          else if (last && navigation.isFocused()) navigation.goBack();
        });
      },
    });
  };
  const testProblem = tested?.problem ?? null;
  return (
    <SettingsScreen title={page.name || gt("Text generator")}>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {row === undefined ? (
          <Text className="px-2 text-base text-foreground-muted">
            {online.length === 0
              ? gt("Connect an environment to change its settings.")
              : gt("This text generator no longer exists.")}
          </Text>
        ) : (
          <>
            <SettingsSection separated footer={onlyLock === null ? undefined : m(onlyLock)}>
              <ScopedSettingSwitch
                label={gt("Enabled")}
                targets={cells
                  .filter(({ environment }) => environment.online)
                  .map(({ environment, config, id }) => {
                    const lock = textGeneratorLock(environment, id);
                    return { environment, on: config.enabled, blocked: { on: lock, off: lock } };
                  })}
                write={(environment, on) =>
                  setTextGeneratorEnabled(
                    cells.find((cell) => cell.environment === environment)!,
                    on,
                    textGeneratorCommands.update,
                  )
                }
              />
              <ListRow
                label={gt("Connection")}
                description={row.config.baseUrl}
                oneLine
                onPress={() =>
                  editable.length > 0
                    ? setEditing(row)
                    : showReason(gt("Connection"), row.config.baseUrl)
                }
              />
              {testable.length === 0 ? null : (
                <ListRow
                  label={gt("Models")}
                  onPress={() =>
                    navigation.navigate("SettingsTextGeneratorModels", { generatorKey: row.key })
                  }
                />
              )}
            </SettingsSection>
            {testable.length === 0 ? null : (
              <SettingsSection>
                <ListActionRow
                  icon="checkmark.circle"
                  label={busy === "test" ? gt("Testing…") : gt("Test", { $context: "verb" })}
                  loading={busy === "test"}
                  disabled={busy !== null}
                  {...(testProblem === null
                    ? {
                        description:
                          tested === null ? gt("Asks a model for a few words") : gt("Works"),
                      }
                    : { problem: gt("Test failed") })}
                  onPress={() =>
                    testProblem === null
                      ? void test()
                      : showReason(gt("Test failed"), testProblem, () => void test())
                  }
                />
              </SettingsSection>
            )}
            {single ? null : (
              <SettingsSection separated title={gt("Environments")}>
                {sortMatrixEnvironments(row, environments).map((environment) => {
                  const lock = lockOf(environment);
                  return (
                    <MatrixListRow
                      key={environment.environmentId}
                      leading={
                        <EnvironmentMachineSymbol
                          kind={environment.machine}
                          size={22}
                          tintColorClassName="accent-icon-muted"
                        />
                      }
                      title={environment.label}
                      note={lock === null ? null : { tone: "muted", text: m(lock) }}
                      oneLine
                      value={m(matrixStateLabel(matrixState(row, environment)))}
                      dimmed={!environment.online}
                    />
                  );
                })}
              </SettingsSection>
            )}
            {editable.length === 0 ? null : (
              <SettingsSection>
                <ListActionRow
                  icon="trash"
                  tone="danger"
                  label={gt("Remove text generator")}
                  loading={busy === "remove"}
                  disabled={busy !== null}
                  onPress={remove}
                />
              </SettingsSection>
            )}
          </>
        )}
      </ScreenScrollView>
      {editing !== null ? (
        <TextGeneratorSheet
          environments={environments}
          editing={editing}
          onClose={() => {
            setEditing(null);
            setTested(null);
          }}
        />
      ) : null}
    </SettingsScreen>
  );
}
