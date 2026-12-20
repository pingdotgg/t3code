import { useProviderDraftGuard, useRegisterProviderDraft } from "./ProviderDraftGuard";
import {
  CODEX_BYOK_PROTOCOL_VARIABLE,
  codexConnectionMode,
  codexRuntimeSource,
  codexByokUrlError,
  readCodexByokProtocol,
  withCodexByokVariable,
  CODEX_BYOK_LABEL,
} from "@t3tools/shared/codexByok";
import { useAtomValue } from "@effect/atom-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { TextInput, View } from "react-native";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfig,
  type ServerProvider,
} from "@t3tools/contracts";
import {
  CLAUDE_BYOK_LABEL,
  CLAUDE_BYOK_PROTOCOL_VARIABLE,
  readClaudeByokProtocol,
  claudeByokAuthVariable,
  claudeByokUrlError,
  isClaudeByok,
  readClaudeByokAuthMode,
  withClaudeByokVariable,
} from "@t3tools/shared/claudeByok";
import { readCustomModelEntries, toCustomModelSetting } from "@t3tools/shared/model";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { ProviderIcon } from "../../components/ProviderIcon";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ControlPill } from "../../components/ui/ControlPill";
import { ListRow } from "../../components/ui/ListRow";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { Menu } from "../../components/ui/Menu";
import { FormAction, FormActionRow } from "./components/FormActionRow";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useUiTranslation } from "../../lib/useUiTranslation";
import type { SettingsTarget } from "./settings-environment-filter";
import { ClaudeInstallationControls } from "./ClaudeInstallationControls";
import { ProviderModelsEditor } from "./ProviderModelsEditor";
import type { ProviderRowRenderer } from "./ProviderSwipeRow";
import type { SortableReorderAccessibilityProps } from "./SortableProviderRows";

export function ClaudeByokProviderSettings({
  environment,
  driver = "claudeAgent",
  allowCreate = true,
  providers = [],
  createOnly = false,
  showDisabled = false,
  renderInstance,
  draftScope,
  embeddedInSheet = false,
  onAddingChange,
}: {
  readonly allowCreate?: boolean;
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly createOnly?: boolean;
  readonly showDisabled?: boolean;
  readonly driver?: "claudeAgent" | "codex";
  readonly environment: SettingsTarget;
  readonly draftScope?: string;
  readonly embeddedInSheet?: boolean;
  readonly onAddingChange?: (adding: boolean) => void;
  readonly renderInstance?: (
    provider: Pick<ServerProvider, "instanceId" | "displayName" | "driver" | "enabled">,
    editor: ReactNode,
    onEdit?: () => void,
  ) => ReactNode;
}) {
  const t = useUiTranslation();
  const label = driver === "codex" ? CODEX_BYOK_LABEL : CLAUDE_BYOK_LABEL;
  const [adding, setAdding] = useState(false);
  const [expandedInstances, setExpandedInstances] = useState<ReadonlyArray<string>>([]);
  const instances = Object.entries(environment.serverConfig.settings.providerInstances).filter(
    ([, instance]) =>
      !createOnly &&
      instance.driver === driver &&
      (instance.enabled ?? true) !== showDisabled &&
      (driver === "codex"
        ? codexConnectionMode(instance.config) === "byok"
        : isClaudeByok(instance.config)),
  );
  const existing = new Set(Object.keys(environment.serverConfig.settings.providerInstances));
  let id = `${driver}_byok`;
  for (let suffix = 2; existing.has(id); suffix++) id = `${driver}_byok_${suffix}`;
  return (
    <View>
      {instances.map(([instanceId, instance]) => {
        const id = ProviderInstanceId.make(instanceId);
        return (
          <ClaudeByokEditor
            key={`${environment.environmentId}:${instanceId}`}
            driver={driver}
            environment={environment}
            instanceId={id}
            instance={instance}
            expanded={expandedInstances.includes(instanceId)}
            onExpandedChange={(expanded) =>
              setExpandedInstances((current) =>
                expanded
                  ? [...current.filter((id) => id !== instanceId), instanceId]
                  : current.filter((id) => id !== instanceId),
              )
            }
            provider={providers.find((provider) => provider.instanceId === instanceId)}
            embeddedInSheet={embeddedInSheet}
            renderRow={
              renderInstance
                ? (content, onEdit) =>
                    renderInstance(
                      {
                        instanceId: id,
                        displayName: instance.displayName ?? label,
                        driver: instance.driver,
                        enabled: !showDisabled,
                      },
                      content,
                      onEdit,
                    )
                : undefined
            }
          />
        );
      })}
      {adding ? (
        <ClaudeByokEditor
          driver={driver}
          environment={environment}
          instanceId={ProviderInstanceId.make(id)}
          draftScope={draftScope}
          embeddedInSheet={embeddedInSheet}
          onClose={() => {
            setAdding(false);
            onAddingChange?.(false);
          }}
        />
      ) : allowCreate ? (
        <ListActionRow
          trailingIcon="plus"
          label={t("Add {name}", { name: label })}
          onPress={() => {
            setAdding(true);
            onAddingChange?.(true);
          }}
        />
      ) : null}
    </View>
  );
}

export function ClaudeByokEditor({
  driver,
  environment,
  instanceId,
  instance,
  provider,
  onClose,
  onCancel,
  onCreated,
  draftScope,
  embeddedInSheet = false,
  renderRow,
  expanded = true,
  onExpandedChange,
  reorderAccessibility,
}: {
  readonly environment: SettingsTarget;
  readonly driver: "claudeAgent" | "codex";
  readonly instanceId: ProviderInstanceId;
  readonly instance?: ProviderInstanceConfig;
  readonly provider?: ServerProvider | undefined;
  readonly onClose?: () => void;
  /** Closes a new draft from the form's own action row, through the scoped draft guard. */
  readonly onCancel?: () => void;
  readonly onCreated?: () => void;
  readonly draftScope?: string;
  /** The parent sheet already supplies horizontal padding; keep the form's controls on its edges. */
  readonly embeddedInSheet?: boolean;
  readonly renderRow?: ProviderRowRenderer;
  readonly expanded?: boolean;
  readonly onExpandedChange?: (expanded: boolean) => void;
  readonly reorderAccessibility?: SortableReorderAccessibilityProps | undefined;
}) {
  const t = useUiTranslation();
  const guard = useProviderDraftGuard();
  const codex = driver === "codex";
  const label = codex ? CODEX_BYOK_LABEL : CLAUDE_BYOK_LABEL;
  const variable = codex ? withCodexByokVariable : withClaudeByokVariable;
  const environmentId = environment.environmentId;
  const [baseline, setBaseline] = useState(instance);
  const observedProps = useRef(JSON.stringify(instance));
  const [appliedProps, setAppliedProps] = useState(JSON.stringify(instance));
  const [draft, setDraft] = useState(instance?.environment ?? []);
  const [name, setName] = useState(instance?.displayName ?? label);
  const config =
    typeof instance?.config === "object" && instance.config !== null ? instance.config : {};
  const models = readCustomModelEntries("customModels" in config ? config.customModels : []);
  const [modelDrafts, setModelDrafts] = useState(models);
  const [modelEditing, setModelEditing] = useState(false);
  const [modelEditorRevision, setModelEditorRevision] = useState(0);
  const [enabled, setEnabled] = useState(instance?.enabled ?? true);
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const cancelRef = useRef(false);
  const [checking, setChecking] = useState(false);
  const [catalog, setCatalog] = useState<ServerProvider["models"] | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const syncingRef = useRef(false);
  const activeRef = useRef(true);
  const syncGeneration = useRef(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Ignore refresh results after the editor unmounts.
  useEffect(() => {
    activeRef.current = true;
    return () => {
      activeRef.current = false;
    };
  }, []);
  const refresh = useAtomCommand(serverEnvironment.refreshProviders, { reportFailure: false });
  const canRefresh = useAtomValue(serverEnvironment.refreshProviders.permissionAtom(environmentId));
  const [feedback, setFeedback] = useState<{ fingerprint: string; message: string } | null>(null);
  const mutate = useAtomCommand(serverEnvironment.mutateProviderInstance, { reportFailure: false });
  const validate = useAtomCommand(serverEnvironment.validateProviderEndpoint, {
    reportFailure: false,
  });
  const canSave = useAtomValue(
    serverEnvironment.mutateProviderInstance.permissionAtom(environmentId),
  );
  const canCheck = useAtomValue(
    serverEnvironment.validateProviderEndpoint.permissionAtom(environmentId, {
      instanceId,
      check: "connection",
    }),
  );
  const canTest = useAtomValue(
    serverEnvironment.validateProviderEndpoint.permissionAtom(environmentId, {
      instanceId,
      check: "model",
    }),
  );
  const protocol = readClaudeByokProtocol(draft);
  const codexProtocol = readCodexByokProtocol(draft);
  const mode = readClaudeByokAuthMode(draft);
  const credentialName = codex ? "T3_CODEX_API_KEY" : claudeByokAuthVariable(mode);
  const baseName = codex ? "T3_CODEX_BASE_URL" : "ANTHROPIC_BASE_URL";
  const credential = draft.find((entry) => entry.name === credentialName);
  const urlValue = draft.find((entry) => entry.name === baseName)?.value;
  const url = typeof urlValue === "string" ? urlValue : "";
  const fingerprint = JSON.stringify(instance);
  const baselineConfig = baseline?.config;
  const baselineModels = readCustomModelEntries(
    baselineConfig && typeof baselineConfig === "object" && "customModels" in baselineConfig
      ? baselineConfig.customModels
      : [],
  );
  const dirty =
    name !== (baseline?.displayName ?? label) ||
    enabled !== (baseline?.enabled ?? true) ||
    JSON.stringify(draft) !== JSON.stringify(baseline?.environment ?? []) ||
    JSON.stringify(modelDrafts) !== JSON.stringify(baselineModels);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keep the pending RPC callback in sync with committed props.
  useEffect(() => {
    observedProps.current = fingerprint;
  }, [fingerprint]);
  if (fingerprint !== appliedProps && !dirty && !modelEditing && !pending && instance) {
    setAppliedProps(fingerprint);
    setBaseline(instance);
    setDraft(instance.environment ?? []);
    setName(instance.displayName ?? label);
    setEnabled(instance.enabled ?? true);
    setModelDrafts(models);
  }
  const discard = () => {
    if (!instance) {
      setDraft([]);
      setName(label);
      setEnabled(true);
      setModelDrafts([]);
      setModelEditing(false);
      setModelEditorRevision((value) => value + 1);
      setFeedback(null);
      return;
    }
    setAppliedProps(fingerprint);
    setBaseline(instance);
    setDraft(instance.environment ?? []);
    setName(instance.displayName ?? label);
    setEnabled(instance.enabled ?? true);
    setModelDrafts(models);
    setModelEditing(false);
    syncGeneration.current++;
    setModelEditorRevision((value) => value + 1);
    setFeedback(null);
  };
  useRegisterProviderDraft(environmentId, draftScope ?? instanceId, {
    dirty: dirty || modelEditing,
    pending,
    discard,
  });
  const valid =
    !(codex ? codexByokUrlError(url.trim()) : claudeByokUrlError(url.trim())) &&
    modelDrafts.length > 0 &&
    !!credential &&
    (credential.valueRedacted ||
      typeof credential.value !== "string" ||
      credential.value.length > 0);
  const policy = environment.serverConfig.managedPolicy;
  const locked =
    policy?.lockedSettings.some(
      (path) => path === "providerInstances" || path.startsWith(`providerInstances.${instanceId}`),
    ) ?? false;
  const disabled = pending || !canSave || locked;
  const field = (
    label: string,
    value: string,
    onChange: (text: string) => void,
    secret = false,
  ) => (
    <TextInput
      accessibilityLabel={t(label)}
      className="rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground"
      placeholderTextColorClassName="accent-foreground-muted"
      placeholder={t(secret && credential?.valueRedacted ? "Stored credential" : label)}
      value={value}
      onChangeText={(text) => {
        onChange(text);
        setFeedback(null);
      }}
      secureTextEntry={secret}
      autoCapitalize="none"
      autoCorrect={false}
      editable={!disabled}
    />
  );
  const cancelDraft = () => {
    const action = onCancel ?? onClose;
    if (!action) return;
    if (guard) guard.run(action, environmentId, draftScope ?? instanceId);
    else action();
  };
  const save = () => {
    void (async () => {
      if (pendingRef.current || disabled || !dirty || !valid || modelEditing) return;
      pendingRef.current = true;
      setPending(true);
      const result = await mutate({
        environmentId,
        input: {
          patch: {},
          providerInstanceMutation: {
            operation: instance ? "upsert" : "create",
            instanceId,
            instance: {
              ...instance,
              driver: ProviderDriverKind.make(driver),
              displayName: name,
              enabled,
              config: {
                ...config,
                ...(codex
                  ? {
                      connectionMode: "byok",
                      setupMode: "existing",
                      runtimeSource: codexRuntimeSource(
                        instance?.config ?? { runtimeSource: "managed" },
                      ),
                    }
                  : {
                      customModelsOnly: true,
                      ...(!instance ? { homePath: `~/.claude-t3/${instanceId}` } : {}),
                    }),
                customModels: modelDrafts.map(toCustomModelSetting),
              },
              environment: draft,
            },
          },
        },
      });
      pendingRef.current = false;
      setPending(false);
      if (result._tag === "Success") {
        const saved = result.value.providerInstances[instanceId];
        if (saved) {
          setAppliedProps(observedProps.current);
          setBaseline(saved);
          setDraft(saved.environment ?? []);
          setName(saved.displayName ?? label);
          setEnabled(saved.enabled ?? true);
          const savedConfig = saved.config;
          setModelDrafts(
            readCustomModelEntries(
              savedConfig && typeof savedConfig === "object" && "customModels" in savedConfig
                ? savedConfig.customModels
                : [],
            ),
          );
          setFeedback(null);
        }
        if (onCreated) onCreated();
        else onClose?.();
      } else if (!isAtomCommandInterrupted(result)) {
        setFeedback({
          fingerprint,
          message: t("Save failed. Try again."),
        });
      }
    })();
  };
  const check = async (kind: "connection" | "model", model?: string) => {
    if (
      !instance ||
      pendingRef.current ||
      disabled ||
      dirty ||
      modelEditing ||
      !enabled ||
      (kind === "connection" ? !canCheck : !canTest)
    )
      return;
    pendingRef.current = true;
    cancelRef.current = false;
    setChecking(true);
    setPending(true);
    const result = await validate({
      environmentId,
      input: { instanceId, check: kind, ...(model ? { model } : {}) },
    });
    pendingRef.current = false;
    setPending(false);
    setChecking(false);
    const failure = result._tag === "Failure" ? squashAtomCommandFailure(result) : null;
    const cancelled =
      isAtomCommandInterrupted(result) ||
      cancelRef.current ||
      (typeof failure === "object" &&
        failure !== null &&
        "_tag" in failure &&
        failure._tag === "ProviderSetupError" &&
        "detail" in failure &&
        failure.detail === "Check cancelled.");
    setFeedback({
      fingerprint,
      message:
        (model ? `${model}: ` : "") +
        (cancelled || (result._tag === "Success" && result.value.message === "Check cancelled.")
          ? t("Check cancelled.")
          : result._tag === "Success" && result.value.authenticated
            ? result.value.message
            : t("Check failed. Try again.")),
    });
  };
  const content = (
    <View>
      {instance ? (
        <ListRow
          leading={<ProviderIcon provider={driver} size={22} />}
          label={instance.displayName ?? label}
          labelNumberOfLines={2}
          description={label}
          descriptionNumberOfLines={1}
          disclosure="expand"
          expanded={expanded}
          disabled={pending}
          onPress={() => {
            if (expanded) syncGeneration.current++;
            onExpandedChange?.(!expanded);
          }}
          {...(!expanded ? reorderAccessibility : undefined)}
        />
      ) : null}
      {expanded ? (
        <>
          {provider ? (
            <ClaudeInstallationControls
              environment={environment}
              provider={provider}
              connectionDisabled={dirty || modelEditing || pending}
            />
          ) : null}
          <View className={embeddedInSheet ? "gap-3 py-4" : "gap-3 p-4"}>
            {provider && dirty ? (
              <Text textRole="footnote" className="text-foreground-muted">
                {t("Save or revert your changes before switching connections.")}
              </Text>
            ) : null}
            {field("Display name", name, setName)}
            {codex ? (
              <Menu
                actions={[
                  {
                    id: "responses",
                    title: t("OpenAI Responses"),
                    state: codexProtocol === "responses" ? "on" : "off",
                  },
                  {
                    id: "chatCompletions",
                    title: t("OpenAI Chat Completions"),
                    state: codexProtocol === "chatCompletions" ? "on" : "off",
                  },
                ]}
                onPressAction={(event) => {
                  const value = event.nativeEvent.event;
                  if (!disabled && (value === "responses" || value === "chatCompletions")) {
                    setDraft(withCodexByokVariable(draft, CODEX_BYOK_PROTOCOL_VARIABLE, value));
                    setFeedback(null);
                  }
                }}
              >
                <ControlPill
                  label={
                    codexProtocol === "chatCompletions"
                      ? t("OpenAI Chat Completions")
                      : t("OpenAI Responses")
                  }
                  variant="pill"
                  disabled={disabled}
                  autoHeight
                  className="w-full"
                />
              </Menu>
            ) : (
              <Menu
                actions={[
                  {
                    id: "anthropic",
                    title: t("Anthropic Messages"),
                    state: protocol === "anthropic" ? "on" : "off",
                  },
                  {
                    id: "openai",
                    title: t("OpenAI Chat Completions"),
                    state: protocol === "openai" ? "on" : "off",
                  },
                ]}
                onPressAction={(event) => {
                  const value = event.nativeEvent.event;
                  if (!disabled && (value === "anthropic" || value === "openai")) {
                    setDraft(withClaudeByokVariable(draft, CLAUDE_BYOK_PROTOCOL_VARIABLE, value));
                    setFeedback(null);
                  }
                }}
              >
                <ControlPill
                  label={
                    protocol === "openai" ? t("OpenAI Chat Completions") : t("Anthropic Messages")
                  }
                  variant="pill"
                  disabled={disabled}
                  autoHeight
                  className="w-full"
                />
              </Menu>
            )}
            {field("API base URL", url, (value) => setDraft(variable(draft, baseName, value)))}
            {!codex ? (
              <Menu
                actions={[
                  {
                    id: "bearer",
                    title: t("Bearer Token"),
                    state: mode === "bearer" ? "on" : "off",
                  },
                  {
                    id: "apiKey",
                    title: protocol === "openai" ? t("API Key (Bearer)") : t("API Key (x-api-key)"),
                    state: mode === "apiKey" ? "on" : "off",
                  },
                ]}
                onPressAction={(event) => {
                  const value = event.nativeEvent.event;
                  if (!disabled && value !== mode && (value === "bearer" || value === "apiKey")) {
                    setDraft(withClaudeByokVariable(draft, claudeByokAuthVariable(value), ""));
                    setFeedback(null);
                  }
                }}
              >
                <ControlPill
                  label={
                    mode === "bearer"
                      ? t("Bearer Token")
                      : protocol === "openai"
                        ? t("API Key (Bearer)")
                        : t("API Key (x-api-key)")
                  }
                  variant="pill"
                  disabled={disabled}
                  autoHeight
                  className="w-full"
                />
              </Menu>
            ) : null}
            {field(
              codex || mode === "apiKey" ? "API Key" : "Bearer Token",
              typeof credential?.value === "string" ? credential.value : "",
              (value) => setDraft(variable(draft, credentialName, value)),
              true,
            )}
            <View className="mt-3">
              <ProviderModelsEditor
                key={modelEditorRevision}
                models={modelDrafts}
                driver={driver}
                builtInModels={catalog ?? provider?.models ?? []}
                syncing={syncing}
                syncError={syncError}
                onSync={
                  codex &&
                  instance &&
                  !("setupMode" in config && config.setupMode === "managed") &&
                  provider?.enabled &&
                  provider.installed &&
                  canRefresh
                    ? () => {
                        if (syncingRef.current) return;
                        syncingRef.current = true;
                        const generation = syncGeneration.current;
                        setSyncing(true);
                        setSyncError(null);
                        void refresh({
                          environmentId,
                          input: { instanceId, refreshModels: true },
                        })
                          .then((result) => {
                            if (!activeRef.current || generation !== syncGeneration.current) return;
                            if (result._tag === "Success") {
                              const refreshed = result.value.providers.find(
                                (entry) => entry.instanceId === instanceId,
                              );
                              if (refreshed?.status !== "ready" && refreshed?.message)
                                setSyncError(refreshed.message);
                              else setCatalog(refreshed?.models ?? []);
                            } else setSyncError(t("Could not sync models"));
                          })
                          .catch(() => {
                            if (activeRef.current && generation === syncGeneration.current)
                              setSyncError(t("Could not sync models"));
                          })
                          .then(() => {
                            syncingRef.current = false;
                            if (activeRef.current) setSyncing(false);
                          });
                      }
                    : undefined
                }
                disabled={disabled}
                onTest={instance ? (slug) => void check("model", slug) : undefined}
                canTest={!dirty && enabled && valid && canTest}
                onEditingChange={(editing) => {
                  if (!editing) syncGeneration.current++;
                  setModelEditing(editing);
                }}
                onChange={(next) => {
                  setModelDrafts(next);
                  setFeedback(null);
                }}
              />
            </View>
            {instance ? (
              <View className="gap-2">
                <Text textRole="footnote" className="text-foreground-muted">
                  {t("Test this model and its tools. Sends two requests and uses API credits.")}
                </Text>
              </View>
            ) : null}
            <View className="-mx-4">
              <ListToggleRow
                label={t("BYOK enabled")}
                value={enabled}
                disabled={disabled}
                onValueChange={(value) => {
                  setEnabled(value);
                  setFeedback(null);
                }}
              />
            </View>
            {dirty && !valid ? (
              <Text className="text-sm text-foreground-muted">
                {t("Enter a base URL, credential, and at least one model ID.")}
              </Text>
            ) : null}
            <View className="mt-3 gap-3">
              <FormActionRow>
                <FormAction>
                  <Button
                    fullWidth
                    stretch
                    tone="secondary"
                    label={t(instance ? "Revert" : "Cancel")}
                    disabled={instance ? disabled || (!dirty && !modelEditing) : pending}
                    onPress={instance ? discard : cancelDraft}
                  />
                </FormAction>
                <FormAction>
                  <Button
                    fullWidth
                    stretch
                    tone="primary"
                    label={t("Save")}
                    disabled={disabled || !dirty || !valid || modelEditing}
                    onPress={save}
                  />
                </FormAction>
              </FormActionRow>
              {instance ? (
                <View className="gap-2">
                  <Button
                    fullWidth
                    tone="secondary"
                    label={t("Check connection")}
                    disabled={disabled || dirty || modelEditing || !enabled || !canCheck}
                    onPress={() => void check("connection")}
                  />
                  {checking ? (
                    <Button
                      fullWidth
                      tone="secondary"
                      label={t("Cancel check")}
                      onPress={() => {
                        if (cancelRef.current) return;
                        cancelRef.current = true;
                        void validate({ environmentId, input: { instanceId, check: "cancel" } });
                      }}
                    />
                  ) : null}
                </View>
              ) : null}
              {feedback && feedback.fingerprint === fingerprint ? (
                <Text accessibilityRole="alert" className="text-sm text-foreground-muted">
                  {t(feedback.message)}
                </Text>
              ) : null}
            </View>
          </View>
        </>
      ) : null}
    </View>
  );
  return renderRow ? renderRow(content, () => onExpandedChange?.(true)) : content;
}
