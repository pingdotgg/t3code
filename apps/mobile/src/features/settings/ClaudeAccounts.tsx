import { useProviderDraftGuard, useRegisterProviderDraft } from "./ProviderDraftGuard";
import { useUiTranslation } from "../../lib/useUiTranslation";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { useGT, useMessages } from "gt-react-native";
import type { MenuAction } from "@react-native-menu/menu";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  isManagedSettingPath,
  type ProviderInstanceId,
  type ProviderInstanceMutation,
  type ServerProvider,
} from "@t3tools/contracts";
import { useId, useRef, useState } from "react";
import { TextInput, View } from "react-native";

import { ProviderIcon } from "../../components/ProviderIcon";
import * as Dialog from "../../components/ui/Dialog";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ControlPill } from "../../components/ui/ControlPill";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { Menu } from "../../components/ui/Menu";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  claudeConfigDir,
  planClaudeAccountSave,
  DEFAULT_CLAUDE_INSTANCE_ID,
  type ClaudeAccountDraft,
} from "./claude-accounts";
import type { SettingsTarget } from "./settings-environment-filter";
import { ClaudeInstallationControls } from "./ClaudeInstallationControls";
import { FormAction, FormActionRow } from "./components/FormActionRow";
import type { ProviderRowRenderer } from "./ProviderSwipeRow";
import type { SortableReorderAccessibilityProps } from "./SortableProviderRows";

function useProviderInstanceMutation(environment: SettingsTarget) {
  const m = useMessages();
  const gt = useGT();
  const mutate = useAtomCommand(serverEnvironment.mutateProviderInstance, {
    reportFailure: false,
    reportDefect: false,
  });
  const pendingRef = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function run(providerInstanceMutation: ProviderInstanceMutation) {
    if (pendingRef.current) return false;
    pendingRef.current = true;
    setPending(true);
    setError(null);
    const result = await mutate({
      environmentId: environment.environmentId,
      input: { patch: {}, providerInstanceMutation },
    });
    pendingRef.current = false;
    setPending(false);
    if (result._tag === "Success") return true;
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? (errorDisplayMessage(failure, m) ?? failure.message)
          : gt`Could not save the ${{ provider: "Claude" }} account.`,
      );
    }
    return false;
  }
  return { run, pending, error, setError };
}

export function ClaudeAccount({
  environment,
  provider,
  renderRow,
  expanded: controlledExpanded,
  onExpandedChange,
  reorderAccessibility,
}: {
  readonly environment: SettingsTarget;
  readonly provider: ServerProvider;
  readonly renderRow: ProviderRowRenderer;
  readonly expanded?: boolean;
  readonly onExpandedChange?: (expanded: boolean) => void;
  readonly reorderAccessibility?: SortableReorderAccessibilityProps | undefined;
}) {
  const t = useUiTranslation();
  const [editing, setEditing] = useState(false);
  const [uncontrolledExpanded, setUncontrolledExpanded] = useState(false);
  const expanded = controlledExpanded ?? uncontrolledExpanded;
  const updateExpanded = (next: boolean) => {
    if (controlledExpanded === undefined) setUncontrolledExpanded(next);
    onExpandedChange?.(next);
  };
  const { run, pending, error } = useProviderInstanceMutation(environment);
  const instance = environment.serverConfig.settings.providerInstances[provider.instanceId];
  const configDir = claudeConfigDir(instance);
  const name = provider.displayName ?? "Claude";
  const status = !provider.enabled
    ? t("Turned off")
    : provider.auth.status === "authenticated"
      ? t("Signed in")
      : provider.auth.status === "unauthenticated"
        ? t("Not signed in")
        : !provider.installed
          ? t("Not installed")
          : null;
  const collapsedSubtitle = [name === "Claude" ? null : "Claude", status]
    .filter(Boolean)
    .join(" · ");
  const expandedSubtitle = [
    name === "Claude" ? null : "Claude",
    status,
    configDir || t("Default config folder"),
  ]
    .filter(Boolean)
    .join(" · ");
  const supportsDeletion =
    environment.serverConfig.environment.capabilities.providerInstanceDeletion === true;
  const removable =
    (supportsDeletion || provider.instanceId !== DEFAULT_CLAUDE_INSTANCE_ID) &&
    !isManagedSettingPath(
      environment.serverConfig.managedPolicy,
      `providerInstances.${provider.instanceId}`,
    );
  const actions: MenuAction[] = [
    { id: "edit", title: t("Edit"), image: "pencil" },
    ...(removable
      ? [
          {
            id: "remove",
            title: t("Remove"),
            image: "trash",
            attributes: { destructive: true },
          } satisfies MenuAction,
        ]
      : []),
  ];
  function remove() {
    Dialog.alert(
      t("Remove {name}?", { name }),
      supportsDeletion
        ? t(
            "Active sessions will be stopped. Saved settings and unused T3-managed resources will be removed. Personal CLI installations and configuration will be kept.",
          )
        : t("Its saved settings, including any custom binary path, will be removed."),
      [
        { text: t("Cancel"), style: "cancel" },
        {
          text: t("Remove"),
          style: "destructive",
          onPress: () => {
            void run({
              operation: supportsDeletion ? "delete" : "remove",
              instanceId: provider.instanceId,
            });
          },
        },
      ],
    );
  }
  const showDetails = expanded || editing || pending || Boolean(error);
  const content = (
    <View>
      {!showDetails ? (
        <ListRow
          leading={<ProviderIcon provider={provider.driver} iconUrl={provider.iconUrl} size={22} />}
          label={name}
          labelNumberOfLines={2}
          description={collapsedSubtitle || undefined}
          descriptionNumberOfLines={2}
          disclosure="expand"
          expanded={expanded}
          onPress={() => updateExpanded(true)}
          {...reorderAccessibility}
        />
      ) : null}
      <View className={showDetails ? undefined : "hidden"}>
        <View className="min-h-16 flex-row items-center gap-3 px-4 py-3">
          <View
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            className="size-6 items-center justify-center"
          >
            <ProviderIcon provider={provider.driver} iconUrl={provider.iconUrl} size={22} />
          </View>
          <View className="min-w-0 shrink grow gap-0.5">
            <Text textRole="body" className="text-foreground" numberOfLines={1}>
              {name}
            </Text>
            <Text textRole="footnote" className="text-foreground-muted" numberOfLines={2}>
              {expandedSubtitle}
            </Text>
          </View>
          {editing ? null : (
            <Menu
              accessible
              accessibilityRole="button"
              accessibilityLabel={t("{name} options", { name })}
              title={name}
              actions={actions}
              onPressAction={({ nativeEvent }) => {
                if (pending) return;
                if (nativeEvent.event === "edit") setEditing(true);
                else if (nativeEvent.event === "remove") remove();
              }}
            >
              <ControlPill
                icon="ellipsis"
                accessibilityLabel={t("{name} options", { name })}
                disabled={pending}
              />
            </Menu>
          )}
          <ControlPill
            label={t("Done")}
            disabled={editing || pending}
            onPress={() => updateExpanded(false)}
          />
        </View>
        <ClaudeInstallationControls
          environment={environment}
          provider={provider}
          connectionDisabled={editing || pending}
        />
        {editing ? (
          <ClaudeAccountForm
            environment={environment}
            instanceId={provider.instanceId}
            initial={{ name: instance?.displayName ?? "", configDir }}
            onDone={() => setEditing(false)}
          />
        ) : error ? (
          <Text accessibilityRole="alert" className="px-4 pb-3 text-danger-foreground">
            {error}
          </Text>
        ) : null}
      </View>
    </View>
  );
  return renderRow(content, () => updateExpanded(true));
}

export function AddClaudeAccount({
  environment,
  draftScope,
  onEditingChange,
}: {
  readonly environment: SettingsTarget;
  readonly draftScope?: string;
  readonly onEditingChange?: (editing: boolean) => void;
}) {
  const t = useUiTranslation();
  const [adding, setAdding] = useState(false);
  return (
    <View className="border-t border-border-subtle">
      {adding ? (
        <ClaudeAccountForm
          environment={environment}
          instanceId={null}
          draftScope={draftScope}
          initial={{ name: "", configDir: "" }}
          onDone={() => {
            setAdding(false);
            onEditingChange?.(false);
          }}
        />
      ) : (
        <ListActionRow
          trailingIcon="plus"
          label={t("Add Claude account")}
          description={t("Use a Claude config folder that is already signed in on this server.")}
          onPress={() => {
            setAdding(true);
            onEditingChange?.(true);
          }}
        />
      )}
    </View>
  );
}

function ClaudeAccountForm({
  environment,
  instanceId,
  initial,
  onDone,
  draftScope,
}: {
  readonly environment: SettingsTarget;
  readonly instanceId: ProviderInstanceId | null;
  readonly initial: ClaudeAccountDraft;
  readonly onDone: () => void;
  readonly draftScope?: string;
}) {
  const t = useUiTranslation();
  const gt = useGT();
  const m = useMessages();
  const [draft, setDraft] = useState(initial);
  const { run, pending, error, setError } = useProviderInstanceMutation(environment);
  const guard = useProviderDraftGuard();
  const localId = useId();
  const draftKey = draftScope ?? instanceId ?? `new-claude-account:${localId}`;
  useRegisterProviderDraft(environment.environmentId, draftKey, {
    dirty: draft.name !== initial.name || draft.configDir !== initial.configDir,
    pending,
    discard: () => setDraft(initial),
  });
  function cancel() {
    if (guard) guard.run(onDone, environment.environmentId, draftKey);
    else if (!pending) onDone();
  }
  function save() {
    const plan = planClaudeAccountSave(
      {
        providerInstances: environment.serverConfig.settings.providerInstances,
        policy: environment.serverConfig.managedPolicy,
        instanceId,
        draft,
      },
      m,
    );
    if ("error" in plan) {
      setError(t(plan.error));
      return;
    }
    void run(plan.mutation).then((saved) => {
      if (saved) onDone();
    });
  }
  function field(key: keyof ClaudeAccountDraft, label: string, placeholder: string) {
    return (
      <TextInput
        accessibilityLabel={t(label)}
        className="rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground"
        placeholderTextColorClassName="accent-foreground-muted"
        placeholder={t(placeholder)}
        autoCapitalize="none"
        autoCorrect={false}
        editable={!pending}
        value={draft[key]}
        onChangeText={(value) => setDraft((current) => ({ ...current, [key]: value }))}
      />
    );
  }
  return (
    <View className="gap-2 px-4 py-3">
      <Text textRole="footnote" className="text-foreground-muted">
        {t(
          "Point at a CLAUDE_CONFIG_DIR folder on {environment} where Claude Code is already signed in. Sign in there with the Claude CLI first.",
          { environment: environment.label },
        )}
      </Text>
      {field("name", gt`Account name`, gt`Name, e.g. Work`)}
      {field(
        "configDir",
        gt`${{ provider: "Claude" }} config folder`,
        gt`Config folder, e.g. ${{ path: "~/.claude-work" }}`,
      )}
      {error ? (
        <Text accessibilityRole="alert" className="text-danger-foreground">
          {error}
        </Text>
      ) : null}
      <FormActionRow>
        <FormAction>
          <Button
            fullWidth
            stretch
            tone="secondary"
            label={t("Cancel")}
            disabled={pending}
            onPress={cancel}
          />
        </FormAction>
        <FormAction>
          <Button
            fullWidth
            stretch
            tone="primary"
            label={t(instanceId === null ? "Add" : "Save")}
            disabled={pending}
            onPress={save}
          />
        </FormAction>
      </FormActionRow>
    </View>
  );
}
