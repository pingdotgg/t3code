import { useAtomValue } from "@effect/atom-react";
import { codexCliSwitch } from "@t3tools/client-runtime/codex-cli-switch";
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
  withProviderDraftArguments,
  withProviderDraftText,
} from "@t3tools/client-runtime/provider-instance-draft";
import {
  getProviderRestartNotice,
  isProviderUpdateActive,
} from "@t3tools/client-runtime/provider-update";
import { providerPageStatus } from "@t3tools/client-runtime/provider-page-text";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import type { ProviderSecretSetting } from "@t3tools/client-runtime/provider-secret-forms";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import {
  type ComponentProps,
  type ReactNode,
  type RefObject,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Platform } from "nitro-ui-core";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { environmentSession } from "../../state/server.ts";
import { ColorRow } from "../../ui/ColorRow.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { confirm, dismissKeyboard, showAlert } from "../../ui/uikit.ts";
import {
  ActionRow,
  FieldRow,
  Note,
  SettingsPage,
  StatusRow,
  TextBlock,
  ToggleRow,
} from "./controls.tsx";
import { type SettingsTarget, useSettingsScopeFilter } from "./EnvironmentPicker.tsx";
import {
  dropHeldProviderDraft,
  holdProviderDraft,
  ProviderEditorScope,
  readHeldProviderDraft,
} from "./providerEditor.ts";
import {
  footerOf,
  providerConfigSections,
  ProviderEnvironmentSection,
  providerSignInKeyRow,
} from "./ProviderFields.tsx";
import { ProviderModelsRow } from "./ProviderModelsRow.tsx";
import { showReason } from "./ProblemRow.tsx";
import { ProviderProgramSection, ProviderVersionSection } from "./ProviderProgram.tsx";
import { ProviderStatusDot } from "./ProviderStatusDot.tsx";
import { ProviderAccount, ProviderSignInKeySection } from "./ProvidersScreen.tsx";
import { ProviderUsageAccess } from "./ProviderUsageAccess.tsx";
import { useProviderInstanceEditor } from "./useProviderInstanceEditor.ts";

export function ProviderScreen() {
  const { environmentId, instanceId } = useRoute().params as SettingsRoutes["Provider"];
  const m = useMessages();
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  const session = useAtomValue(environmentSession.sessionStateAtom(environmentId));
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  // Held here so a dropped connection, which replaces the page below, keeps what was typed.
  const [draft, setDraft] = useState(
    () => readHeldProviderDraft(environmentId, instanceId) ?? EMPTY_PROVIDER_DRAFT,
  );
  useLayoutEffect(
    () => dropHeldProviderDraft(environmentId, instanceId),
    [environmentId, instanceId],
  );
  const leavingRef = useRef(false);
  useLayoutEffect(() => {
    if (!hasProviderDraft(draft)) return;
    return navigation.addListener("beforeRemove", (event) => {
      if (leavingRef.current) return;
      const { action } = event.data;
      // UIKit reports Back and the back swipe only once the page is gone, and putting it back while
      // the alert opens can fail. So that page closes, and Keep editing opens it again.
      const closed = Platform.OS === "ios" && action.type === "POP";
      if (!closed) event.preventDefault();
      void showAlert(m(msg("Discard changes?")), m(msg("Your unsaved changes will be lost.")), [
        { title: m(msg("Keep editing")), style: "cancel" },
        { title: m(msg("Discard changes")), style: "destructive" },
      ]).then((choice) => {
        if (choice === 1) {
          if (!closed) navigation.dispatch(action);
        } else if (closed) {
          holdProviderDraft(environmentId, instanceId, draft);
          navigation.push("Provider", { environmentId, instanceId });
        }
      });
    });
  }, [draft, navigation, m, environmentId, instanceId]);
  if (presentation === null) {
    return (
      <ProviderPage>
        <TextBlock
          title={m(msg("Device unavailable"))}
          lines={[m(msg("This environment is no longer saved on this device."))]}
        />
      </ProviderPage>
    );
  }
  const { connection, serverConfig } = presentation;
  const label = presentation.entry.target.label;
  const access = classifyProviderEnvironmentAccess({
    connectionPhase: connection.phase,
    hasServerConfig: serverConfig !== null,
    operateAccess: resolveRemoteOperateAccess({
      session: AsyncResult.getOrElse(session, () => null),
      isPending: session.waiting,
      hasError: session._tag === "Failure",
    }),
  });
  if ((access.kind !== "editable" && access.kind !== "read-only") || serverConfig === null) {
    const { title, description, error } = providerEnvironmentUnavailableText(
      access.kind === "editable" || access.kind === "read-only"
        ? { kind: "loading", reason: "config" }
        : access,
      { label, connection },
      m,
    );
    return (
      <ProviderPage>
        <TextBlock title={title} lines={[description, error]} />
      </ProviderPage>
    );
  }
  return (
    <ProviderDetail
      key={`${environmentId}:${instanceId}`}
      environment={{ environmentId, label, connection, serverConfig }}
      instanceId={instanceId}
      readOnly={access.kind === "read-only"}
      draft={draft}
      setDraft={setDraft}
      leavingRef={leavingRef}
    />
  );
}

function ProviderPage(props: {
  readonly title?: string;
  readonly confirm?: ComponentProps<typeof NavigationBar>["confirm"];
  readonly scrollTo?: { readonly key: string } | null;
  readonly children: ReactNode;
}) {
  const m = useMessages();
  const title =
    props.title ?? m(msg({ context: "settings page of one coding agent provider" })`Provider`);
  return (
    <>
      <NavigationBar
        itemStyle="standard"
        title={{ text: title }}
        {...(props.confirm === undefined ? {} : { confirm: props.confirm })}
      />
      <SettingsPage lazy scrollTo={props.scrollTo ?? null}>
        {props.children}
      </SettingsPage>
    </>
  );
}

function ProviderDetail(props: {
  readonly environment: SettingsTarget;
  readonly instanceId: ProviderInstanceId;
  readonly readOnly: boolean;
  readonly draft: ProviderInstanceDraft;
  readonly setDraft: (update: (draft: ProviderInstanceDraft) => ProviderInstanceDraft) => void;
  readonly leavingRef: RefObject<boolean>;
}) {
  const { environment, instanceId, readOnly, draft, setDraft, leavingRef } = props;
  const { environmentId } = environment;
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { projectGroups, selectedProjectKey } = useSettingsScopeFilter();
  const project = projectGroups.find((group) => group.key === selectedProjectKey);
  const projectIds = selectedProjectIds(projectGroups, selectedProjectKey, environmentId);
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [scrollTo, setScrollTo] = useState<{ readonly key: ProviderTextId } | null>(null);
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
  if (!row) {
    return (
      <ProviderPage>
        <Note>{m(msg("This provider is no longer available on this device."))}</Note>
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
  const changeText = (id: ProviderTextId, text: string) =>
    setDraft((current) => withProviderDraftText(current, instance, id, text));
  const pickColor = (color: string | undefined) =>
    saveNow(withProviderAccentColor(instance, color ?? ""));
  const saveDraft = async () => {
    dismissKeyboard();
    if (disabled) return;
    const [first] = providerDraftProblems(draft, description);
    setAttempted(first !== undefined);
    if (first !== undefined) {
      setScrollTo({ key: first });
      return;
    }
    setSaving(true);
    const saved = await saveNow(applyProviderDraft(draft, description));
    setSaving(false);
    if (saved) setDraft(clearedProviderDraft);
  };
  const openSecret = ({ id }: ProviderSecretSetting) =>
    navigation.push("ProviderSecret", { environmentId, instanceId, settingId: id });
  const managedCodex = row.driver === "codex" && readCodexSetupMode(instance.config) === "managed";
  const cliSwitch = codexCliSwitch({
    instanceId,
    instance,
    provider,
    policy: environment.serverConfig.managedPolicy,
  });

  const confirmRemoval = async () => {
    const { question, consequence } = providerInstanceRemovalPrompt(row, m);
    const confirmed = await confirm({
      title: question,
      message: consequence,
      confirmText: row.isDefault
        ? m(msg({ context: "verb, restore the default settings" })`Reset`)
        : m(msg("Remove")),
      destructive: true,
    });
    if (!confirmed || !(await remove())) return;
    setDraft(clearedProviderDraft);
    if (!row.isDefault && navigation.isFocused()) {
      leavingRef.current = true;
      navigation.goBack();
    }
  };

  const enableLocked =
    pending || (projectScoped ? projectDenial !== undefined || !canSetProjectEnabled : readOnly);
  const { enablementNote, enableDenial, enablement } = description;
  // Off in some checkouts only: the switch can still turn off the rest.
  const denied = !enablement.enabled && !enablement.mixed && enableDenial !== undefined;
  const color = normalizeProviderAccentColor(instance.accentColor);
  const savedName = savedProviderText(instance, "displayName");
  const canRemove = !row.isDefault || row.explicitInstance !== undefined;

  const status = providerPageStatus(provider, enablement, instance.config, m);
  const restartNotice =
    provider && enablement.enabled && !isProviderUpdateActive(provider)
      ? getProviderRestartNotice(provider)
      : null;

  const signInKey = providerSignInKeyRow({ description, disabled, onOpenSecret: openSecret });

  // One array, not components of several sections: the page spaces and scrolls to its own children.
  const sections: ReadonlyArray<ReactNode> = [
    <GroupedSection
      key="status"
      title={environment.label}
      separated
      {...footerOf(
        restartNotice ?? undefined,
        readOnly
          ? m(
              msg`This session can view ${{ environment: environment.label }}'s providers but can't change their settings.`,
            )
          : undefined,
        denied
          ? enableDenial
          : (enablementNote ??
              (projectScoped && project !== undefined
                ? m(msg`Changes apply only to ${{ project: project.label }}.`)
                : undefined)),
        projectScoped
          ? m(
              msg(
                "The settings below apply to the whole environment. Select All projects to change them.",
              ),
            )
          : undefined,
      )}
    >
      <StatusRow
        mark={<ProviderStatusDot tone={status.dot} />}
        title={status.text}
        value={description.versionLabel ?? undefined}
        line={status.line ?? undefined}
        lineTone="danger"
        {...(status.full === null
          ? {}
          : { onPress: () => void showReason(status.text, status.full!) })}
      />
      <ToggleRow
        title={m(msg({ context: "setting state" })`Enabled`)}
        value={enablement.enabled}
        disabled={enableLocked || denied || isProviderSwitchFixed(row.driver)}
        onChange={(enabled) =>
          projectScoped
            ? setProjectEnabled(enabled && enableDenial === undefined)
            : void saveNow(withProviderEnabled(instance, enabled))
        }
      />
      {enablement.overridden ? (
        <GroupedRow
          icon="arrow.uturn.backward"
          title={m(msg("Reset to the device setting"))}
          detail={
            enablement.deviceEnabled
              ? m(msg({ context: "setting state" })`On`)
              : m(msg({ context: "setting state" })`Off`)
          }
          disabled={enableLocked}
          onPress={() => setProjectEnabled(undefined)}
        />
      ) : null}
    </GroupedSection>,
    provider ? (
      <ProviderVersionSection
        key="version"
        environment={environment}
        provider={provider}
        enabled={enablement.enabled || enablement.mixed}
        locked={locked}
      />
    ) : null,
    !locked && provider && canManageProviderAccount(provider) ? (
      <ProviderAccount
        key="account"
        environmentId={environmentId}
        environmentLabel={environment.label}
        provider={provider}
        signInKey={signInKey}
      />
    ) : signInKey === null ? null : (
      <ProviderSignInKeySection key="account" signInKey={signInKey} />
    ),
    <ProviderUsageAccess
      key="usage-access"
      instance={instance}
      disabled={disabled}
      onApply={(next) => void saveNow(next)}
    />,
    provider?.nativeSessions?.canList === true ? (
      <GroupedSection key="sessions">
        <GroupedRow
          icon="bubble.left.and.bubble.right"
          title={m(msg("Native sessions"))}
          chevron
          onPress={() =>
            navigation.push("ProviderSessions", {
              environmentId,
              instanceId,
              ...(projectIds?.[0] === undefined ? {} : { projectId: projectIds[0] }),
            })
          }
        />
      </GroupedSection>
    ) : null,
    managedCodex ? null : (
      <ProviderProgramSection
        key="program"
        environment={environment}
        provider={provider}
        config={instance.config}
        enabled={enablement.enabled}
        locked={locked}
      />
    ),
    ...(managedCodex
      ? [
          <ProviderProgramSection
            key="runtime"
            environment={environment}
            provider={provider}
            config={instance.config}
            enabled={enablement.enabled}
            locked={locked}
            footer={m(msg("Use the existing CLI to set its path and home folder yourself."))}
          >
            <ActionRow
              icon="terminal"
              title={m(msg("Use existing CLI"))}
              disabled={disabled || cliSwitch?.kind !== "ready"}
              onPress={() => {
                if (cliSwitch?.kind !== "ready") return;
                void saveNow(withProviderEnabled(cliSwitch.next, true));
              }}
            />
          </ProviderProgramSection>,
        ]
      : description.definition === undefined
        ? [
            <GroupedSection
              key="runtime"
              title={m(msg("Runtime"))}
              footer={
                (row.driver === "grok" ? provider?.unavailableReason : undefined) ??
                m(
                  msg`This provider uses ${{ driver: String(row.driver) }}, which this version of T3 Code doesn't include. Its settings are kept.`,
                )
              }
            >
              <GroupedRow title={m(msg("Driver"))} detail={String(row.driver)} />
            </GroupedSection>,
          ]
        : providerConfigSections(m, {
            description,
            locked: textLocked,
            disabled,
            draft,
            problems,
            onOpenSecret: openSecret,
            onChangeText: changeText,
            onChangeArguments: (rows) =>
              setDraft((current) => withProviderDraftArguments(current, instance, rows)),
            onApply: (next) => void saveNow(next),
          })),
    <ProviderModelsRow
      key="models"
      environment={environment}
      description={description}
      providers={providers}
    />,
    <ProviderEnvironmentSection
      key="environment"
      description={description}
      disabled={disabled}
      onOpenVariable={(variable) =>
        navigation.push("ProviderVariable", { environmentId, instanceId, name: variable })
      }
    />,
    <GroupedSection key="appearance" title={m(msg("Appearance"))} separated>
      <FieldRow
        key={`name:${draft.revision}:${savedName}`}
        label={m(msg("Name"))}
        placeholder={description.definition?.label ?? m(msg("Instance label"))}
        defaultValue={draft.texts.displayName ?? savedName}
        verbatim
        disabled={textLocked}
        onChange={(text) => changeText("displayName", text)}
      />
      <ColorRow
        key="color"
        label={m(msg("Accent color"))}
        value={color}
        canClear
        disabled={disabled}
        onPick={pickColor}
      />
    </GroupedSection>,
    canRemove ? (
      <GroupedSection key="remove" {...footerOf(description.removalDenial)}>
        <ActionRow
          icon={row.isDefault ? "arrow.uturn.backward" : "trash"}
          destructive
          title={row.isDefault ? m(msg("Reset to defaults")) : m(msg("Remove provider"))}
          disabled={disabled || description.removalDenial !== undefined}
          onPress={() => void confirmRemoval()}
        />
      </GroupedSection>
    ) : null,
  ];

  return (
    <>
      <ProviderEditorScope environment={environment} description={description} save={save} />
      <ProviderPage
        title={name}
        scrollTo={scrollTo}
        {...(hasProviderDraft(draft) && !locked
          ? {
              confirm: {
                label: m(msg("Save")),
                busyLabel: pending ? m(msg("Saving…")) : undefined,
                onPress: () => void saveDraft(),
              },
            }
          : {})}
      >
        {sections}
      </ProviderPage>
    </>
  );
}
