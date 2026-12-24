import { useAtomValue } from "@effect/atom-react";
import { useNavigation, usePreventRemove, type StaticScreenProps } from "@react-navigation/native";
import {
  canManageProviderAccount,
  classifyProviderEnvironmentAccess,
  describeProviderInstance,
  isProviderSwitchFixed,
  providerEnvironmentUnavailableText,
  providerInstanceRemovalPrompt,
  readCodexSetupMode,
  resolveRemoteOperateAccess,
  selectedProjectIds,
  withCodexSetupMode,
  withProviderAccentColor,
  withProviderEnabled,
} from "@t3tools/client-runtime/provider-instance-settings";
import {
  applyProviderDraft,
  clearedProviderDraft,
  EMPTY_PROVIDER_DRAFT,
  hasProviderDraft,
  type ProviderInstanceDraft,
  providerDraftProblems,
  type ProviderTextId,
  savedProviderText,
  withoutProviderDraftText,
  withProviderDraftArguments,
  withProviderDraftText,
} from "@t3tools/client-runtime/provider-instance-draft";
import { isConnectionDropped } from "@t3tools/client-runtime/connection";
import {
  getProviderRestartNotice,
  isProviderUpdateActive,
} from "@t3tools/client-runtime/provider-update";
import { providerPageStatus } from "@t3tools/client-runtime/provider-page-text";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import { groupIconColorLabels } from "@t3tools/client-runtime/thread-group-editor";
import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProjectIconColor } from "@t3tools/contracts/project";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { providerSecretSettings } from "@t3tools/client-runtime/provider-secret-forms";
import { PROJECT_ICON_COLORS } from "@t3tools/shared/mobileTheme";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, useMessages } from "gt-react-native";
import { type ReactNode, type RefObject, useRef, useState } from "react";
import { Keyboard, Pressable, type ScrollViewInstance, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import type { AppBarConfirm } from "../../components/ui/AppBar.types";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useBarOverlap } from "../../components/ui/useBarInset";
import { useEnvironments } from "../../state/environments";
import { environmentSession, useEnvironmentScopeDenied } from "../../state/session";
import { workspaceHasColumns } from "../layout/workspace/workspace-selection-store";
import { useReasonAlert } from "./components/ProblemRow";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import {
  ProviderConfigSections,
  ProviderEnvironmentSection,
  ProviderSetupSections,
} from "./ProviderFields";
import { ProviderModelsRow } from "./ProviderModelsRow";
import { ProviderSecretSheet, ProviderVariableSheet } from "./ProviderSecretSheets";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "./settings-environment-filter";
import { leaveSettingsPage, pushSettingsPage } from "./settings-navigation";
import { EMPTY_SIGN_IN_DRAFT, ProviderAccount, type SignInDraft } from "./ProviderAccount";
import { ProviderProgramSection, ProviderVersionSection } from "./ProviderProgram";
import { ProviderUsageAccess } from "./ProviderUsageAccess";
import { useProviderInstanceEditor } from "./useProviderInstanceEditor";

export function SettingsProviderRouteScreen({
  route,
}: StaticScreenProps<{
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
}>) {
  const { environmentId, instanceId } = route.params;
  const gt = useGT();
  const m = useMessages();
  const { environments } = useEnvironments();
  const environment = environments.find((entry) => entry.environmentId === environmentId);
  const session = useAtomValue(environmentSession.sessionStateAtom(environmentId));
  const navigation = useNavigation();
  // Held here so a refused or ended connection, which replaces the page below, keeps what was typed.
  const [draft, setDraft] = useState(EMPTY_PROVIDER_DRAFT);
  const signInDraftState = useState(EMPTY_SIGN_IN_DRAFT);
  const guarded = hasProviderDraft(draft);
  const leavingRef = useRef(false);
  usePreventRemove(guarded, ({ data }) => {
    if (leavingRef.current) {
      navigation.dispatch(data.action);
      return;
    }
    Dialog.alert(
      gt`Discard changes?`,
      gt`Your unsaved changes will be lost.`,
      [
        { text: gt`Keep editing`, style: "cancel" },
        {
          text: gt`Discard changes`,
          style: "destructive",
          onPress: () => navigation.dispatch(data.action),
        },
      ],
      { cancelable: true },
    );
  });
  if (!environment) {
    return (
      <ProviderPage title={gt`Provider`} guarded={guarded}>
        <Notice
          title={gt`Device unavailable`}
          description={gt`This environment is no longer saved on this device.`}
        />
      </ProviderPage>
    );
  }
  const access = classifyProviderEnvironmentAccess({
    connectionPhase: environment.connection.phase,
    hasServerConfig: environment.serverConfig !== null,
    operateAccess: resolveRemoteOperateAccess({
      session: AsyncResult.getOrElse(session, () => null),
      isPending: session.waiting,
      hasError: session._tag === "Failure",
    }),
  });
  let notice: ReactNode = null;
  if (
    (access.kind !== "editable" && access.kind !== "read-only") ||
    environment.serverConfig === null
  ) {
    const { title, description, error } = providerEnvironmentUnavailableText(
      access.kind === "editable" || access.kind === "read-only"
        ? { kind: "loading", reason: "config" }
        : access,
      environment,
      m,
    );
    notice = <Notice title={title} description={description} error={error} />;
    // Through a drop the detail stays mounted, so its open sheet keeps what was typed.
    if (environment.serverConfig === null || !isConnectionDropped(environment.connection)) {
      return (
        <ProviderPage title={gt`Provider`} guarded={guarded}>
          {notice}
        </ProviderPage>
      );
    }
  }
  return (
    <ProviderDetail
      key={`${environmentId}:${instanceId}`}
      environment={{ ...environment, serverConfig: environment.serverConfig }}
      instanceId={instanceId}
      readOnly={access.kind === "read-only"}
      notice={notice}
      draft={draft}
      setDraft={setDraft}
      signInDraftState={signInDraftState}
      leavingRef={leavingRef}
    />
  );
}

function ProviderPage({
  title,
  guarded,
  confirm,
  scroll,
  notice,
  children,
}: {
  readonly title: string;
  readonly guarded: boolean;
  readonly confirm?: AppBarConfirm | undefined;
  readonly scroll?: RefObject<ScrollViewInstance | null>;
  /** Shown instead of the page, which can't be used right now. */
  readonly notice?: ReactNode;
  readonly children: ReactNode;
}) {
  const insets = useSafeAreaInsets();
  return (
    // Native Back pops before removal guards; a bar action lets the guard run first.
    <SettingsScreen title={title} guardBack={guarded} confirm={confirm}>
      <ScreenScrollView
        ref={scroll}
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {notice ?? children}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function Notice(props: {
  readonly title: string;
  readonly description: string;
  readonly error?: string | null;
}) {
  return (
    <View className="gap-1 px-2">
      <Text className="text-base text-foreground">{props.title}</Text>
      <Text className="text-sm text-foreground-muted">{props.description}</Text>
      {props.error ? (
        <Text selectable className="text-sm text-foreground-muted">
          {props.error}
        </Text>
      ) : null}
    </View>
  );
}

function ProviderDetail(props: {
  readonly environment: SettingsTarget;
  readonly instanceId: ProviderInstanceId;
  readonly readOnly: boolean;
  readonly notice: ReactNode;
  readonly draft: ProviderInstanceDraft;
  readonly setDraft: (update: (draft: ProviderInstanceDraft) => ProviderInstanceDraft) => void;
  readonly signInDraftState: readonly [SignInDraft, (draft: SignInDraft) => void];
  readonly leavingRef: RefObject<boolean>;
}) {
  const { environment, instanceId, readOnly, notice, draft, setDraft, leavingRef } = props;
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { projectGroups, selectedProjectKey } = useSettingsEnvironmentFilter();
  const project = projectGroups.find((group) => group.key === selectedProjectKey);
  const projectIds = selectedProjectIds(
    projectGroups,
    selectedProjectKey,
    environment.environmentId,
  );
  const {
    row,
    providers,
    pending,
    save,
    saveNow,
    remove,
    canSetProjectEnabled,
    setProjectEnabled,
  } = useProviderInstanceEditor(environment, instanceId, projectIds);
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [sheet, setSheet] = useState<
    | { readonly kind: "secret"; readonly id: string }
    | { readonly kind: "variable"; readonly name: string | null }
    | null
  >(null);
  const accessDenied = useEnvironmentScopeDenied(
    environment.environmentId,
    AuthProvidersManageScope,
  );
  if (accessDenied && sheet !== null) setSheet(null);
  const showReason = useReasonAlert();
  const scroll = useRef<ScrollViewInstance | null>(null);
  const sectionTops = useRef(new Map<ProviderTextId, number>());
  const barOverlap = useBarOverlap();
  if (!row) {
    return (
      <ProviderPage title={gt`Provider`} guarded={hasProviderDraft(draft)} notice={notice}>
        <Text className="px-2 text-foreground-muted">
          {gt`This provider instance is no longer available on this device.`}
        </Text>
      </ProviderPage>
    );
  }
  const description = describeProviderInstance(
    { config: environment.serverConfig, providers, row, projectIds },
    m,
  );
  const { instance, name, provider } = description;
  const { projectScoped, projectDenial } = description.enablement;
  // Everything but the switch belongs to the environment, so a selected project locks it.
  const locked = readOnly || projectScoped;
  const disabled = locked || pending;
  const textLocked = locked || saving;
  const problems = attempted
    ? providerDraftProblems(draft, description)
    : new Set<ProviderTextId>();
  const changed = hasProviderDraft(draft);
  const changeText = (id: ProviderTextId, text: string) =>
    setDraft((current) => withProviderDraftText(current, instance, id, text));
  const pickColor = async (color: string) => {
    const typed = draft.texts.accentColor;
    if (!(await saveNow(withProviderAccentColor(instance, color)))) return;
    setDraft((current) =>
      typed !== undefined && current.texts.accentColor === typed
        ? withoutProviderDraftText(current, "accentColor")
        : current,
    );
  };
  const saveDraft = async () => {
    Keyboard.dismiss();
    if (disabled) return;
    const [first] = providerDraftProblems(draft, description);
    setAttempted(first !== undefined);
    if (first !== undefined) {
      const top = sectionTops.current.get(first) ?? 0;
      scroll.current?.scrollTo({ y: Math.max(0, top - 16) - barOverlap });
      return;
    }
    setSaving(true);
    const saved = await saveNow(applyProviderDraft(draft, description));
    setSaving(false);
    if (saved) setDraft(clearedProviderDraft);
  };
  const placeSection = (id: ProviderTextId, top: number) => {
    sectionTops.current.set(id, top);
  };
  const secret =
    sheet?.kind === "secret"
      ? providerSecretSettings(description).find((setting) => setting.id === sheet.id)
      : undefined;
  const closeSheet = () => setSheet(null);
  const sheetOpen = secret !== undefined || sheet?.kind === "variable";
  const managedCodex = row.driver === "codex" && readCodexSetupMode(instance.config) === "managed";

  const confirmRemoval = () => {
    const { question, consequence } = providerInstanceRemovalPrompt(row, m);
    void Dialog.confirm({
      title: question,
      message: consequence,
      confirmText: row.isDefault
        ? gt({ context: "verb, restore the default settings" })`Reset`
        : gt`Remove`,
      destructive: true,
      onConfirm: () => {
        void remove().then((removed) => {
          if (!removed) return;
          setDraft(clearedProviderDraft);
          if (!row.isDefault && navigation.isFocused()) {
            leavingRef.current = true;
            leaveSettingsPage(navigation, workspaceHasColumns(), "SettingsProviderAccounts");
          }
        });
      },
    });
  };

  const enableLocked =
    pending || (projectScoped ? projectDenial !== undefined || !canSetProjectEnabled : readOnly);
  const { enablementNote, enableDenial, enablement } = description;
  // Off in some checkouts only: the switch can still turn off the rest.
  const denied = !enablement.enabled && !enablement.mixed && enableDenial !== undefined;
  const status = providerPageStatus(provider, enablement, m);
  const restartNotice =
    provider && enablement.enabled && !isProviderUpdateActive(provider)
      ? getProviderRestartNotice(provider)
      : null;
  const footer = [
    restartNotice,
    readOnly
      ? gt`This session can view ${{ environment: environment.label }}'s providers but can't change their settings.`
      : undefined,
    denied
      ? enableDenial
      : (enablementNote ??
        (projectScoped && project !== undefined
          ? gt`Changes apply only to ${{ project: project.label }}.`
          : undefined)),
    projectScoped
      ? gt`The settings below apply to the whole environment. Select All projects to change them.`
      : undefined,
  ]
    .filter(Boolean)
    .join("\n");
  const color = normalizeProviderAccentColor(instance.accentColor);

  return (
    <>
      <ProviderPage
        title={name}
        guarded={changed}
        scroll={scroll}
        // iOS puts content that is swapped under a sheet behind the title bar, so it waits.
        notice={sheetOpen ? null : notice}
        confirm={
          changed && !locked && notice === null
            ? { label: gt`Save`, loading: pending, onPress: () => void saveDraft() }
            : undefined
        }
      >
        <SettingsSection title={environment.label} separated footer={footer || undefined}>
          {status.full === null ? (
            <ListRowLayout label={status.text} detail={description.versionLabel ?? undefined} />
          ) : (
            <ListRow
              label={status.text}
              detail={description.versionLabel ?? undefined}
              problem={status.line ?? undefined}
              oneLine
              onPress={() => showReason(status.text, status.full!)}
            />
          )}
          <SettingsSwitchRow
            label={gt({ context: "setting state" })`Enabled`}
            value={enablement.enabled}
            disabled={enableLocked || denied || isProviderSwitchFixed(row.driver)}
            onValueChange={(enabled) =>
              projectScoped
                ? setProjectEnabled(enabled && enableDenial === undefined)
                : void saveNow(withProviderEnabled(instance, enabled))
            }
          />
          {enablement.overridden ? (
            <ListActionRow
              icon="arrow.uturn.backward"
              label={gt`Reset to the device setting`}
              detail={
                enablement.deviceEnabled
                  ? gt({ context: "setting state" })`On`
                  : gt({ context: "setting state" })`Off`
              }
              disabled={enableLocked}
              onPress={() => setProjectEnabled(undefined)}
            />
          ) : null}
        </SettingsSection>
        {provider ? (
          <ProviderVersionSection
            environment={environment}
            provider={provider}
            enabled={enablement.enabled || enablement.mixed}
            locked={locked}
          />
        ) : null}
        <View onLayout={({ nativeEvent }) => placeSection("accentColor", nativeEvent.layout.y)}>
          <SettingsSection
            title={gt`Appearance`}
            separated
            problem={
              problems.has("accentColor")
                ? gt`Enter a color as six hex digits, such as ${{ example: "#2563eb" }}.`
                : undefined
            }
          >
            <ListInputRow
              label={gt`Name`}
              accessibilityLabel={gt`Display name`}
              placeholder={description.definition?.label ?? gt`Instance label`}
              value={draft.texts.displayName ?? savedProviderText(instance, "displayName")}
              keyboard="verbatim"
              disabled={textLocked}
              onChangeText={(text) => changeText("displayName", text)}
            />
            <AccentSwatches
              value={color}
              disabled={disabled}
              onPick={(picked) => void pickColor(picked)}
            />
            <ListInputRow
              label={gt`Hex color`}
              accessibilityLabel={gt`Custom hex accent color`}
              placeholder="#2563eb"
              value={draft.texts.accentColor ?? color ?? ""}
              keyboard="verbatim"
              disabled={textLocked}
              onChangeText={(text) => changeText("accentColor", text)}
            />
            {color === undefined ? null : (
              <ListActionRow
                icon="xmark"
                label={gt`Clear color`}
                disabled={disabled}
                onPress={() => void pickColor("")}
              />
            )}
          </SettingsSection>
        </View>
        {!locked && provider && canManageProviderAccount(provider) ? (
          <ProviderAccount
            environment={environment}
            provider={provider}
            draftState={props.signInDraftState}
          />
        ) : null}
        <ProviderUsageAccess
          instance={instance}
          disabled={disabled}
          onApply={(next) => void saveNow(next)}
        />
        {provider?.nativeSessions?.canList === true ? (
          <SettingsSection>
            <SettingsRow
              icon="bubble.left.and.bubble.right"
              label={gt`Native sessions`}
              onPress={() =>
                pushSettingsPage(navigation, "SettingsProviderSessions", {
                  environmentId: environment.environmentId,
                  instanceId,
                  ...(projectIds?.[0] === undefined ? {} : { projectId: projectIds[0] }),
                })
              }
            />
          </SettingsSection>
        ) : null}
        {managedCodex ? null : (
          <ProviderProgramSection
            environment={environment}
            provider={provider}
            config={instance.config}
            enabled={enablement.enabled}
            locked={locked}
          />
        )}
        <ProviderSetupSections
          description={description}
          locked={locked}
          disabled={disabled}
          onOpenSecret={({ id }) => setSheet({ kind: "secret", id })}
        />
        {managedCodex ? (
          <ProviderProgramSection
            environment={environment}
            provider={provider}
            config={instance.config}
            enabled={enablement.enabled}
            locked={locked}
            footer={gt`Use the existing CLI to set its path and home folder yourself.`}
          >
            <ListActionRow
              label={gt`Use existing CLI`}
              disabled={disabled}
              onPress={() => void saveNow(withCodexSetupMode(instance, "existing"))}
            />
          </ProviderProgramSection>
        ) : description.definition === undefined ? (
          <SettingsSection
            title={gt`Runtime`}
            footer={
              (row.driver === "grok" ? provider?.unavailableReason : undefined) ??
              gt`This instance uses ${{ driver: String(row.driver) }}, which is not available in this build. Its configuration is preserved.`
            }
          >
            <ListRowLayout label={gt`Driver`} detail={String(row.driver)} />
          </SettingsSection>
        ) : (
          <ProviderConfigSections
            description={description}
            locked={textLocked}
            disabled={disabled}
            draft={draft}
            problems={problems}
            onPlaceSection={placeSection}
            onOpenSecret={({ id }) => setSheet({ kind: "secret", id })}
            onChangeText={changeText}
            onChangeArguments={(rows) =>
              setDraft((current) => withProviderDraftArguments(current, instance, rows))
            }
            onApply={(next) => void saveNow(next)}
          />
        )}
        <ProviderModelsRow
          environment={environment}
          description={description}
          providers={providers}
        />
        <ProviderEnvironmentSection
          description={description}
          disabled={disabled}
          onOpenVariable={(variable) => setSheet({ kind: "variable", name: variable })}
        />
        {row.isDefault && row.explicitInstance === undefined ? null : (
          <SettingsSection footer={description.removalDenial}>
            <ListActionRow
              icon={row.isDefault ? "arrow.uturn.backward" : "trash"}
              tone="danger"
              label={row.isDefault ? gt`Reset to defaults` : gt`Delete provider`}
              disabled={disabled || description.removalDenial !== undefined}
              onPress={confirmRemoval}
            />
          </SettingsSection>
        )}
      </ProviderPage>
      {secret ? (
        <ProviderSecretSheet
          key={secret.id}
          environment={environment}
          setting={secret}
          onSave={save}
          onClose={closeSheet}
        />
      ) : sheet?.kind === "variable" ? (
        <ProviderVariableSheet
          environment={environment}
          description={description}
          name={sheet.name}
          onSave={save}
          onClose={closeSheet}
        />
      ) : null}
    </>
  );
}

const SWATCHES_PER_ROW = 6;
const SWATCH_ROWS = Array.from(
  { length: Math.ceil(ProjectIconColor.literals.length / SWATCHES_PER_ROW) },
  (_, row) => ProjectIconColor.literals.slice(row * SWATCHES_PER_ROW, (row + 1) * SWATCHES_PER_ROW),
);

export function AccentSwatches(props: {
  readonly value: string | undefined;
  readonly disabled: boolean;
  readonly onPick: (color: string) => void;
}) {
  const m = useMessages();
  const selected = props.value?.toLowerCase();
  return (
    <View className="gap-1 px-4 py-3">
      <Text textRole="body" className="text-foreground">
        <T>Accent color</T>
      </Text>
      <View className="-mx-1.5 max-w-[336px]">
        {SWATCH_ROWS.map((names) => (
          <View key={names[0]} className="flex-row justify-between">
            {names.map((name) => {
              const color = PROJECT_ICON_COLORS[name];
              return (
                <Pressable
                  key={name}
                  accessibilityRole="button"
                  accessibilityLabel={m(groupIconColorLabels[name])}
                  accessibilityState={{ selected: selected === color, disabled: props.disabled }}
                  disabled={props.disabled}
                  className={
                    props.disabled
                      ? "size-[44px] shrink items-center justify-center opacity-45"
                      : "size-[44px] shrink items-center justify-center"
                  }
                  onPress={() => props.onPick(color)}
                >
                  <View
                    className="size-8 items-center justify-center rounded-full"
                    style={{ borderColor: color, borderWidth: selected === color ? 2 : 0 }}
                  >
                    <View className="size-6 rounded-full" style={{ backgroundColor: color }} />
                  </View>
                </Pressable>
              );
            })}
          </View>
        ))}
      </View>
    </View>
  );
}
