import { useAtomValue } from "@effect/atom-react";
import { environmentFormProblem } from "@t3tools/client-runtime/environment-form";
import { environmentWriteFailure } from "@t3tools/client-runtime/environment-matrix";
import type { ProvidersEnvironment } from "@t3tools/client-runtime/providers-matrix";
import {
  hasSecretProviderInput,
  removeSecretProvider,
  saveSecretProvider,
  type SecretProviderDraft,
  secretProviderEnvironmentNote,
  secretProviderEnvironments,
  secretProviderForm,
  secretProviderLock,
  secretProviderNote,
  secretProviderRemoval,
  secretProviderRemovalText,
  type SecretProviderRow,
  secretProviderRows,
  secretProviderView,
  toggleSecretProviderEnvironment,
  withPendingSecretProviders,
} from "@t3tools/client-runtime/secret-providers";
import { pendingScopedWritesAtom } from "@t3tools/client-runtime/state/scoped-settings-writer";
import * as Result from "effect/Result";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Keyboard, Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { ListSection } from "../../components/ui/ListSection";
import { Menu } from "../../components/ui/Menu";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { Sheet } from "../../components/ui/Sheet";
import { SheetFormScrollView } from "../../components/ui/SheetFormScrollView";
import { SourceControlIcon } from "../projects/SourceControlIcon";
import { EnvironmentMatrix } from "./components/EnvironmentMatrix";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { FormEnvironments } from "./FormEnvironments";
import { useProvidersEnvironments } from "./providers";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import { saveEnvironmentSettings } from "./useSettingsWriter";

const ONE_PASSWORD_ICON = {
  viewBox: "0 0 24 24",
  paths: [
    {
      d: "M12 0c6.627 0 12 5.373 12 12 0 6.628-5.373 12-12 12S0 18.628 0 12C0 5.373 5.373 0 12 0m-.893 4.86c-.485 0-.727.001-.913.095a.87.87 0 0 0-.378.379c-.094.185-.095.428-.095.912v2.747c0 .12 0 .182.016.238q.02.075.065.138a1 1 0 0 0 .175.162l.695.564c.113.092.17.139.19.194a.22.22 0 0 1 0 .15c-.02.056-.077.102-.19.194l-.695.564a1 1 0 0 0-.175.162.4.4 0 0 0-.065.138 1 1 0 0 0-.016.238v6.019c0 .485 0 .728.095.913a.87.87 0 0 0 .378.378c.186.094.428.094.913.094h1.786c.485 0 .727 0 .913-.094a.87.87 0 0 0 .378-.378c.095-.185.095-.428.095-.913v-2.747c0-.12 0-.182-.016-.238a.4.4 0 0 0-.065-.138 1 1 0 0 0-.175-.162l-.695-.564c-.113-.092-.17-.138-.191-.193a.22.22 0 0 1 0-.152c.02-.055.078-.1.19-.193l.696-.564a1 1 0 0 0 .175-.162.4.4 0 0 0 .065-.138 1 1 0 0 0 .016-.238V6.246c0-.484 0-.727-.095-.912a.87.87 0 0 0-.378-.379c-.186-.094-.428-.094-.913-.094Z",
      fill: "currentColor",
    },
  ],
};

/** Settings → Secrets: every 1Password account that settings can read from, once. */
export function SettingsSecretsRouteScreen() {
  const gt = useGT();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { scopeConfigPending } = useSettingsEnvironmentFilter();
  const { environments: selected, projectSelected } = useProvidersEnvironments();
  const environments = secretProviderEnvironments(selected);
  const online = withPendingSecretProviders(
    environments,
    useAtomValue(pendingScopedWritesAtom),
  ).filter((environment) => environment.online);
  const rows = secretProviderRows(online);
  const canAdd =
    !projectSelected && online.some((environment) => secretProviderLock(environment) === null);
  const [form, setForm] = useState<{ readonly row: SecretProviderRow | null } | null>(null);
  const insets = useSafeAreaInsets();
  return (
    <SettingsScreen title={gt`Secrets`} menus={[environmentMenu]}>
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {online.length === 0 ? (
          <Text className="text-foreground-muted">
            {scopeConfigPending ? gt`Loading…` : gt`Select a connected environment.`}
          </Text>
        ) : (
          <EnvironmentMatrix
            rows={rows}
            environments={online}
            renderIcon={() => (
              <SourceControlIcon
                icon={ONE_PASSWORD_ICON}
                size={22}
                colorClassName="accent-foreground"
              />
            )}
            note={(row) => {
              const text = secretProviderNote(row);
              return text === null ? null : { tone: "warning", text };
            }}
            onOpen={(row) => setForm({ row })}
            footer={
              projectSelected
                ? gt`Environment-wide setting. Select All projects to change it.`
                : gt`Tokens and provider variables can read their values from these accounts.`
            }
          >
            {rows.length > 0 ? null : (
              <Text textRole="body" className="px-4 py-3 text-foreground-muted">
                {gt`No secret providers configured.`}
              </Text>
            )}
            {canAdd ? (
              <ListActionRow
                icon="plus"
                label={gt({ context: "verb, adds a provider" })`Add provider`}
                onPress={() => setForm({ row: null })}
              />
            ) : null}
          </EnvironmentMatrix>
        )}
      </ScreenScrollView>
      {form === null ? null : (
        <SecretProviderSheet
          key={form.row?.id ?? "add"}
          row={form.row}
          environments={environments}
          readOnly={projectSelected}
          onClose={() => setForm(null)}
        />
      )}
    </SettingsScreen>
  );
}

/** Adds a 1Password account, or edits or removes the one the row opened. */
function SecretProviderSheet(props: {
  readonly row: SecretProviderRow | null;
  readonly environments: ReadonlyArray<ProvidersEnvironment>;
  readonly readOnly: boolean;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environments } = props;
  const [form, setForm] = useState(() => secretProviderForm(environments, props.row));
  const [open, setOpen] = useState(true);
  const [removing, setRemoving] = useState(false);
  const { row, draft } = form;
  const { targets, result } = secretProviderView(form, environments, m);
  const editable = !props.readOnly && row?.unsupported == null;
  const saving = form.choice.saving.size > 0;
  const busy = saving || removing;
  const several = targets.listed.length > 1;
  const locked = !editable || (targets.fixed && !saving);
  const issues = form.attempted && Result.isFailure(result) ? result.failure : {};
  const problem =
    [issues.name, issues.account].filter(Boolean).join("\n") ||
    (several ? undefined : environmentFormProblem(targets, form.attempted && !saving, m));
  const change = (patch: Partial<SecretProviderDraft>) =>
    setForm((now) => ({ ...now, draft: { ...now.draft, ...patch } }));

  const save = async () => {
    Keyboard.dismiss();
    if (busy) return;
    const { done } = await saveSecretProvider({
      form,
      environments,
      update: setForm,
      save: saveEnvironmentSettings,
    });
    if (done) setOpen(false);
  };

  const removal = row === null ? null : secretProviderRemoval(row, environments);
  const remove = (from: ReadonlyArray<ProvidersEnvironment>) => {
    if (row === null || busy) return;
    Dialog.confirm({
      title:
        from.length === 1
          ? gt`Remove ${{ provider: row.name }} from ${{ environment: from[0]!.label }}?`
          : gt`Remove ${{ provider: row.name }} from ${{ count: from.length }} environments?`,
      message: secretProviderRemovalText(row, from, m),
      confirmText: gt`Remove provider`,
      destructive: true,
      onConfirm: () => {
        setRemoving(true);
        void removeSecretProvider(row, from, saveEnvironmentSettings).then((outcome) => {
          setRemoving(false);
          const failure = environmentWriteFailure(outcome, m);
          if (failure === null) setOpen(false);
          else Dialog.alert(failure.title, failure.message);
        });
      },
    });
  };
  const removeRow = (onPress: () => void) => (
    <ListActionRow
      icon="trash"
      tone="danger"
      label={gt`Remove provider`}
      {...(removal === null || removal.note === null ? {} : { description: m(removal.note) })}
      oneLine
      loading={removing}
      onPress={onPress}
    />
  );
  return (
    <Sheet
      title={row === null ? gt`Add 1Password` : row.name}
      fullHeight
      open={open}
      dismissDisabled={busy}
      onCloseRequest={
        editable && hasSecretProviderInput(form) && !targets.complete
          ? () =>
              Dialog.alert(gt`Discard changes?`, gt`Your unsaved changes will be lost.`, [
                { text: gt`Keep editing`, style: "cancel" },
                {
                  text: gt`Discard changes`,
                  style: "destructive",
                  onPress: () => setOpen(false),
                },
              ])
          : undefined
      }
      {...(editable
        ? {
            confirm: {
              label:
                row === null ? gt({ context: "verb, adds a provider" })`Add provider` : gt`Save`,
              loading: saving,
              disabled: !busy && targets.chosen.length === 0 && targets.waiting.length > 0,
              onPress: () => void save(),
            },
          }
        : {})}
      onClose={props.onClose}
    >
      <SheetFormScrollView saving={busy}>
        {row?.unsupported != null ? null : (
          <ListSection
            separated
            // In the explanation's place, so the rows below stay where they are.
            problem={problem}
            footer={
              problem
                ? undefined
                : row?.accountsDiffer
                  ? gt`Their accounts differ. Saving uses this one on all you choose.`
                  : gt`The account's shorthand, sign-in address or ID, as ${{ command: "op account list" }} shows it.`
            }
          >
            <ListInputRow
              label={gt`Name`}
              value={draft.name}
              placeholder={gt`Personal`}
              keyboard="verbatim"
              disabled={locked}
              onChangeText={(name) => change({ name })}
            />
            <ListInputRow
              label={gt`Account`}
              value={draft.account}
              placeholder="my.1password.com"
              keyboard="verbatim"
              disabled={locked}
              onChangeText={(account) => change({ account })}
            />
          </ListSection>
        )}
        {several && editable ? (
          <FormEnvironments
            targets={targets}
            attempted={form.attempted && !saving}
            saving={false}
            note={(entry) => secretProviderEnvironmentNote(form, entry)}
            onToggle={(environmentId) =>
              setForm((now) => toggleSecretProviderEnvironment(now, environmentId))
            }
          />
        ) : null}
        {props.readOnly || removal === null || removal.from.length === 0 ? null : (
          <ListSection
            {...(row?.unsupported == null
              ? {}
              : { footer: gt`Unsupported provider (${{ kind: row.unsupported }})` })}
          >
            {removal.from.length === 1 ? (
              removeRow(() => remove(removal.from))
            ) : (
              <Menu
                actions={[
                  { id: "all", title: gt`All environments`, attributes: { destructive: true } },
                  ...removal.from.map(({ environmentId, label }) => ({
                    id: environmentId,
                    title: label,
                    attributes: { destructive: true },
                  })),
                ]}
                onPressAction={({ nativeEvent }) =>
                  remove(
                    nativeEvent.event === "all"
                      ? removal.from
                      : removal.from.filter(
                          ({ environmentId }) => environmentId === nativeEvent.event,
                        ),
                  )
                }
              >
                <Pressable accessibilityRole="button" accessibilityLabel={gt`Remove provider`}>
                  <View pointerEvents="none">{removeRow(() => {})}</View>
                </Pressable>
              </Menu>
            )}
          </ListSection>
        )}
      </SheetFormScrollView>
    </Sheet>
  );
}
