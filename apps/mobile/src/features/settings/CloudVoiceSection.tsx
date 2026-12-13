import { useMessages } from "gt-react-native";
import type { CloudSpeechModel, SettingsSecretValue } from "@t3tools/contracts";
import type { ReactNode } from "react";
import type { EnvironmentPresentation } from "../../state/environments";
import { useUiTranslation } from "../../lib/useUiTranslation";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { cloudSpeechDisclosure } from "@t3tools/shared/speech";
import { setCloudSpeechKey } from "@t3tools/client-runtime/voice-input";
import { hasFeatureFlag } from "@t3tools/client-runtime/state/server";
import {
  configuredSecretSources,
  secretRequestReference,
} from "@t3tools/client-runtime/secret-request";
import {
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  CLOUD_SPEECH_LABELS,
  CLOUD_SPEECH_PROVIDER_NAMES,
  CloudSpeechProvider,
  CloudSpeechApiKey,
  DEFAULT_OPENROUTER_TRANSCRIPTION_MODEL,
  type CloudSpeechModelId,
  isSecretReference,
  type SecretProviderId,
  type VoiceTranscriptionDestination,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { useState } from "react";
import { ScrollView, TextInput, View } from "react-native";
import { Sheet } from "../../components/ui/Sheet";
import * as Dialog from "../../components/ui/Dialog";
import { ProviderIcon } from "../../components/ProviderIcon";
import { AppText as Text } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { Chip } from "../../components/ui/Chip";
import { ListSection } from "../../components/ui/ListSection";

import { useEnvironmentScope } from "../../state/session";
import {
  chooseVoiceDestination,
  pendingCloudVoiceChoice,
  cloudVoiceConnectionAtom,
  cloudVoiceKeysAtom,
  cloudVoiceModelsAtom,
  runSpeech,
} from "../voice-input/voiceDestination";

type CloudDestination = Extract<VoiceTranscriptionDestination, { kind: "cloud" }>;
type Props = { environment: EnvironmentPresentation; active: CloudDestination | null };
const isApiKey = Schema.is(CloudSpeechApiKey);

/** The cloud method row for one environment; opens the provider sheet. */
export function CloudVoiceChoice({
  environment,
  active,
  open,
  onOpenChange,
}: Props & { open: boolean; onOpenChange: (open: boolean) => void }) {
  const t = useUiTranslation();
  const usable = useAtomValue(cloudVoiceConnectionAtom(environment.environmentId)) !== null;
  return (
    <>
      <ListChoiceRow
        label={t("Cloud provider")}
        description={
          active
            ? `${CLOUD_SPEECH_LABELS[active.provider]}${active.provider === "openrouter" ? ` · ${active.model}` : ""}`
            : usable
              ? t("Use your own API key")
              : t("Not connected")
        }
        selected={active !== null}
        disabled={!usable}
        onPress={() => onOpenChange(true)}
      />
      {open && (
        <CloudVoiceSheet
          environment={environment}
          active={active}
          onClose={() => onOpenChange(false)}
        />
      )}
    </>
  );
}

/** The status line for a cloud destination: which provider transcribes, and through what. */
export function CloudVoiceStatus({ environment, active }: Props & { active: CloudDestination }) {
  const t = useUiTranslation();
  const usable = useAtomValue(cloudVoiceConnectionAtom(environment.environmentId)) !== null;
  return (
    <View accessible className="bg-grouped-card">
      <View className="min-h-18 flex-row items-center gap-3 px-4 py-3">
        <View className="min-w-0 flex-1 gap-1">
          <Text textRole="body" className="text-foreground">
            {`${CLOUD_SPEECH_LABELS[active.provider]}${active.provider === "openrouter" ? ` · ${active.model}` : ""}`}
          </Text>
          <Text textRole="footnote" className="text-foreground-muted">
            {usable
              ? t("Audio is sent through {environment} using its API key.", {
                  environment: environment.label,
                })
              : t("Not connected")}
          </Text>
        </View>
      </View>
    </View>
  );
}

const MODEL_ROWS = 8;

function ModelPicker({
  models,
  value,
  current,
  disabled,
  onChange,
}: {
  models: ReadonlyArray<CloudSpeechModel>;
  value: string;
  /** The grant's model, flagged when the catalog no longer lists it. */
  current: string | undefined;
  disabled: boolean;
  onChange: (model: CloudSpeechModelId) => void;
}) {
  const t = useUiTranslation();
  const [query, setQuery] = useState("");
  const [showAll, setShowAll] = useState(false);
  const needle = query.trim().toLowerCase();
  const selected = models.find((model) => model.id === value);
  const matches = models.filter((model) =>
    `${model.name} ${model.id}`.toLowerCase().includes(needle),
  );
  const shown = showAll ? matches : matches.slice(0, MODEL_ROWS);
  const delisted = current !== undefined && !models.some((model) => model.id === current);
  return (
    <ListSection
      title={t("Model")}
      footer={
        delisted
          ? t(
              "OpenRouter no longer lists {model}. Dictation stays off until you choose another model.",
              { model: current },
            )
          : undefined
      }
    >
      <View className="px-4 py-3">
        <TextInput
          accessibilityLabel={t("Search OpenRouter models")}
          placeholder={t("Search transcription models")}
          autoCapitalize="none"
          autoCorrect={false}
          editable={!disabled}
          value={query}
          onChangeText={setQuery}
          className="rounded-lg bg-background px-3 py-2 text-foreground"
        />
      </View>
      {selected && !shown.some((model) => model.id === selected.id) ? (
        <ListChoiceRow
          label={selected.name}
          description={selected.id}
          selected
          separated
          disabled={disabled}
          onPress={() => {}}
        />
      ) : null}
      {shown.map((model) => (
        <ListChoiceRow
          key={model.id}
          label={model.name}
          description={model.id}
          selected={model.id === value}
          separated
          disabled={disabled}
          onPress={() => onChange(model.id)}
        />
      ))}
      {matches.length === 0 ? (
        <Separated>
          <Text className="px-4 py-3 text-sm text-foreground-muted">
            {t("No transcription model matches.")}
          </Text>
        </Separated>
      ) : matches.length > shown.length ? (
        <Separated>
          <ListActionRow
            label={t("Show all {count} models", { count: matches.length })}
            onPress={() => setShowAll(true)}
          />
        </Separated>
      ) : null}
    </ListSection>
  );
}

/** A hairline above a row that has no `separated` prop of its own. */
function Separated({ children }: { children: ReactNode }) {
  return <View className="border-t border-border-subtle">{children}</View>;
}

/** The provider sheet: pick a provider, add or replace its key, and choose an OpenRouter model. */
export function CloudVoiceSheet({ environment, active, onClose }: Props & { onClose: () => void }) {
  const t = useUiTranslation();
  const messages = useMessages();
  const id = environment.environmentId;
  const connection = useAtomValue(cloudVoiceConnectionAtom(id));
  const keys = useAtomValue(cloudVoiceKeysAtom(id));
  const reload = useAtomRefresh(cloudVoiceKeysAtom(id));
  const canManage = useEnvironmentScope(id, AuthSettingsWriteScope);
  const canUseReferences = useEnvironmentScope(id, AuthProvidersManageScope);
  const [editing, setEditing] = useState<{
    provider: CloudSpeechProvider;
    enable: boolean;
  } | null>(null);
  const catalogAtom = cloudVoiceModelsAtom(editing?.provider === "openrouter" ? id : null);
  const models = useAtomValue(catalogAtom);
  const reloadModels = useAtomRefresh(catalogAtom);
  const [draft, setDraft] = useState("");
  const [sourceId, setSourceId] = useState<SecretProviderId | null>(null);
  const sources =
    canUseReferences &&
    hasFeatureFlag(environment.serverConfig, "secretProviders") &&
    environment.serverConfig?.secretReferences
      ? configuredSecretSources(environment.serverConfig.settings.secretProviders, messages)
      : [];
  const source = sources.find((candidate) => candidate.id === sourceId);
  const credential =
    sourceId !== null
      ? source && secretRequestReference(source, draft)
      : isApiKey(draft.trim())
        ? draft.trim()
        : undefined;
  const [saving, setSaving] = useState(false);
  const activeModel = active?.provider === "openrouter" ? active.model : undefined;
  // The model is chosen on this page once OpenRouter is set up; it starts at the default.
  const routedModel = activeModel ?? DEFAULT_OPENROUTER_TRANSCRIPTION_MODEL;
  const [editModel, setEditModel] = useState<CloudSpeechModelId | null>(null);
  const modelChanged = editModel !== null && editModel !== routedModel;
  const enable = (commit: () => void) => {
    try {
      commit();
    } catch {
      Dialog.alert(
        t("Could not enable cloud dictation"),
        t("Check device storage and choose the provider again."),
      );
    }
  };
  const edit = (provider: CloudSpeechProvider, enable: boolean) => {
    const stored = environment.serverConfig?.settings.cloudSpeechCredentials?.[provider];
    const ref =
      isSecretReference(stored) && sources.some((candidate) => candidate.id === stored.provider)
        ? stored
        : null;
    setSourceId(ref?.provider ?? null);
    setDraft(ref?.reference ?? "");
    setEditModel(null);
    setEditing({ provider, enable });
  };
  const reset = () => {
    setDraft("");
    setEditing(null);
  };
  const changeKey = async (
    provider: CloudSpeechProvider,
    value: SettingsSecretValue | null,
    chosen?: CloudSpeechModelId,
  ) => {
    if (!connection || !canManage || saving) return;
    const commit =
      value !== null && (editing?.enable || (chosen !== undefined && chosen !== activeModel))
        ? pendingCloudVoiceChoice(id, provider, chosen)
        : null;
    setSaving(true);
    try {
      await runSpeech(setCloudSpeechKey(connection, provider, value));
    } catch {
      setSaving(false);
      Dialog.alert(
        t("Could not update the API key"),
        t("Check the environment connection and your settings permissions."),
      );
      return;
    }
    setSaving(false);
    if (commit) enable(commit);
    reload();
    onClose();
  };
  const catalog = AsyncResult.isSuccess(models) ? (models.value?.models ?? null) : null;
  const content = (() => {
    if (!AsyncResult.isSuccess(keys) || !keys.value || !connection)
      return (
        <ListSection>
          <ListActionRow
            label={t(
              !connection
                ? "Environment not connected"
                : keys._tag === "Failure"
                  ? "Could not load keys · Retry"
                  : "Checking API keys…",
            )}
            disabled={!connection || keys._tag !== "Failure"}
            onPress={reload}
          />
        </ListSection>
      );
    const saved = keys.value;
    if (!editing)
      return (
        <ListSection
          footer={t("Audio is sent through {environment} using its API key.", {
            environment: environment.label,
          })}
        >
          {CloudSpeechProvider.literals.map((provider, index) => {
            const label = CLOUD_SPEECH_LABELS[provider];
            const routed = provider === "openrouter";
            const key = saved[provider];
            const isActive = active?.provider === provider;
            return (
              <ListChoiceRow
                key={provider}
                label={label}
                leading={
                  <ProviderIcon provider={provider === "openai" ? "codex" : provider} size={20} />
                }
                selected={isActive}
                separated={index > 0}
                disabled={key === undefined || (!key && !canManage) || saving}
                description={
                  key === undefined
                    ? t("Update the environment to use this provider")
                    : isActive && routed
                      ? t(
                          canManage
                            ? "{model} · Tap to change model or key"
                            : "{model} · Tap to change model",
                          { model: activeModel ?? "" },
                        )
                      : isActive && key && canManage
                        ? t("Tap to manage key")
                        : key
                          ? routed
                            ? t("API key saved · choose a model to use it")
                            : t("API key saved")
                          : canManage
                            ? t("Add an API key to use this provider")
                            : t("Ask an environment administrator to add an API key")
                }
                onPress={() => {
                  if (routed) return edit(provider, !isActive);
                  if (!key) return edit(provider, true);
                  if (isActive) {
                    if (canManage) edit(provider, false);
                    return;
                  }
                  Dialog.confirm({
                    title: t("Use {provider} for dictation?", { provider: label }),
                    message: t("{disclosure} Select This device to stop sharing.", {
                      disclosure: cloudSpeechDisclosure(provider, environment.label, t),
                    }),
                    confirmText: t("Use {provider}", { provider: label }),
                    onConfirm: () => enable(pendingCloudVoiceChoice(id, provider)),
                  });
                }}
              />
            );
          })}
        </ListSection>
      );

    const provider = editing.provider;
    const label = CLOUD_SPEECH_LABELS[provider];
    const company = CLOUD_SPEECH_PROVIDER_NAMES[provider];
    const routed = provider === "openrouter";
    const disclosure = cloudSpeechDisclosure(provider, environment.label, t);
    const key = saved[provider];
    const isActive = active?.provider === provider;
    const original = environment.serverConfig?.settings.cloudSpeechCredentials?.[provider];
    const keyChanged =
      credential !== undefined &&
      !(
        isSecretReference(credential) &&
        isSecretReference(original) &&
        original.provider === credential.provider &&
        original.reference === credential.reference
      );
    const routedReady =
      (draft.trim() ? credential !== undefined : Boolean(key)) &&
      (!isActive || keyChanged || modelChanged);
    const saveRouted = () => {
      if (!routedReady) return;
      if (credential !== undefined && keyChanged)
        return void changeKey(provider, credential, editModel ?? routedModel);
      if (!isActive || modelChanged)
        enable(() => chooseVoiceDestination(id, provider, editModel ?? routedModel));
      onClose();
    };
    const submit = () => {
      if (routed) saveRouted();
      else if (credential) void changeKey(provider, credential);
    };
    const keyFooter =
      draft && !credential
        ? (source?.invalidReferenceMessage ?? t("Enter a valid API key."))
        : routed
          ? key && !credential
            ? t(
                "Uses the API key saved on this environment. The model choice applies only to this device.",
              )
            : t("Anyone with dictation access to {environment} can bill this key.", {
                environment: environment.label,
              })
          : editing.enable
            ? t("Anyone with dictation access to {environment} can bill this key.", {
                environment: environment.label,
              })
            : t(
                "Updates the {provider} key on {environment}. Your dictation destination stays the same.",
                { provider: company, environment: environment.label },
              );
    return (
      <>
        <Text className="px-2 text-sm text-foreground-muted">{disclosure}</Text>
        {routed ? (
          catalog ? (
            <ModelPicker
              models={catalog}
              value={editModel ?? routedModel}
              current={activeModel}
              disabled={saving}
              onChange={setEditModel}
            />
          ) : (
            <ListSection title={t("Model")}>
              <ListActionRow
                label={t(
                  AsyncResult.isFailure(models)
                    ? "Could not load models · Retry"
                    : "Loading transcription models…",
                )}
                disabled={!AsyncResult.isFailure(models)}
                onPress={reloadModels}
              />
            </ListSection>
          )
        ) : null}

        {canManage ? (
          <ListSection title={t("API key")} footer={keyFooter}>
            <View className="gap-3 px-4 py-3">
              {sources.length > 0 && (
                <View className="flex-row flex-wrap gap-2">
                  <Chip
                    label={t("Value")}
                    size="small"
                    selected={sourceId === null}
                    disabled={saving}
                    onPress={() => {
                      setDraft("");
                      setSourceId(null);
                    }}
                  />
                  {sources.map((candidate) => (
                    <Chip
                      key={candidate.id}
                      label={candidate.label}
                      size="small"
                      selected={sourceId === candidate.id}
                      disabled={saving}
                      onPress={() => {
                        setDraft("");
                        setSourceId(candidate.id);
                      }}
                    />
                  ))}
                </View>
              )}
              <TextInput
                key={sourceId ?? "literal"}
                accessibilityLabel={t(
                  sourceId ? "{provider} API key reference" : "{provider} API key",
                  { provider: label },
                )}
                placeholder={
                  source?.referencePlaceholder ??
                  t(key ? "Saved key · enter a new one to replace" : "API key")
                }
                secureTextEntry={sourceId === null}
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="off"
                textContentType="none"
                importantForAutofill="no"
                maxLength={4096}
                editable={!saving}
                returnKeyType="done"
                onSubmitEditing={submit}
                value={draft}
                onChangeText={setDraft}
                className="rounded-lg bg-background px-3 py-2 text-foreground"
              />
            </View>
          </ListSection>
        ) : null}
        {canManage || routed ? (
          <ListSection>
            {routed && !key && !canManage ? (
              <ListActionRow
                label={t("Ask an administrator to add an OpenRouter key")}
                disabled
                onPress={() => {}}
              />
            ) : (
              <ListActionRow
                label={t(
                  routed
                    ? isActive
                      ? "Save"
                      : "Save and enable"
                    : editing.enable
                      ? "Save and enable"
                      : "Save key",
                )}
                loading={saving}
                disabled={routed ? !routedReady : !credential}
                onPress={submit}
              />
            )}
            {key && canManage ? (
              <Separated>
                <ListActionRow
                  tone="danger"
                  label={t("Remove key from environment")}
                  disabled={saving}
                  onPress={() =>
                    Dialog.confirm({
                      title: t("Remove the {provider} key from {environment}?", {
                        provider: label,
                        environment: environment.label,
                      }),
                      message: t("Everyone using it for dictation will lose access."),
                      confirmText: t("Remove key"),
                      destructive: true,
                      onConfirm: () => void changeKey(provider, null),
                    })
                  }
                />
              </Separated>
            ) : null}
          </ListSection>
        ) : null}
        <ListSection>
          <ListActionRow label={t("Back to providers")} disabled={saving} onPress={reset} />
        </ListSection>
      </>
    );
  })();
  return (
    <Sheet
      title={editing ? CLOUD_SPEECH_LABELS[editing.provider] : t("Cloud providers")}
      onClose={onClose}
      dismissDisabled={saving}
    >
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="gap-4 px-5 pt-2 pb-8"
      >
        {content}
      </ScrollView>
    </Sheet>
  );
}
