import { T, useGT, useMessages, plural, part } from "gt-react-native";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { cloudSpeechDisclosure } from "@t3tools/shared/speechCopy";
import { hasFeatureFlag } from "@t3tools/client-runtime/state/server";
import { configuredSecretSources } from "@t3tools/client-runtime/secret-request";
import { AuthProvidersManageScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { VoiceTranscriptionDestination } from "@t3tools/contracts/settings";
import {
  CLOUD_SPEECH_LABELS,
  CloudSpeechProvider,
  DEFAULT_OPENROUTER_TRANSCRIPTION_MODEL,
  type CloudSpeechModelId,
  type CloudSpeechModel,
} from "@t3tools/contracts/speech";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useState } from "react";
import { Sheet } from "../../components/ui/Sheet";
import { SheetFormScrollView } from "../../components/ui/SheetFormScrollView";
import * as Dialog from "../../components/ui/Dialog";
import { ProviderIcon } from "../../components/ProviderIcon";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListSection } from "../../components/ui/ListSection";
import type { EnvironmentPresentation } from "../../state/environments";
import { useEnvironmentScope } from "../../state/session";
import {
  chooseVoiceDestination,
  pendingCloudVoiceChoice,
  cloudVoiceConnectionAtom,
  cloudVoiceKeysAtom,
  cloudVoiceModelsAtom,
} from "../voice-input/voiceDestination";
import { CatalogPicker } from "./CatalogPicker";
import { useSpeechKeyForm } from "./SpeechKeyForm";
import { VoiceStatusRow } from "./VoiceModelSection";

type CloudDestination = Extract<VoiceTranscriptionDestination, { kind: "cloud" }>;
type Props = { environment: EnvironmentPresentation; active: CloudDestination | null };

/** The cloud method row for one environment; opens the provider sheet. */
export function CloudVoiceChoice({
  environment,
  active,
  open,
  onOpenChange,
}: Props & { open: boolean; onOpenChange: (open: boolean) => void }) {
  const gt = useGT();
  const usable = useAtomValue(cloudVoiceConnectionAtom(environment.environmentId)) !== null;
  return (
    <>
      <ListChoiceRow
        label={gt`Cloud provider`}
        description={
          active
            ? `${CLOUD_SPEECH_LABELS[active.provider]}${active.provider === "openrouter" ? ` · ${active.model}` : ""}`
            : usable
              ? gt`Use your own API key`
              : gt`Not connected`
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
  const gt = useGT();
  const usable = useAtomValue(cloudVoiceConnectionAtom(environment.environmentId)) !== null;
  return (
    <VoiceStatusRow
      label={`${CLOUD_SPEECH_LABELS[active.provider]}${active.provider === "openrouter" ? ` · ${active.model}` : ""}`}
      oneLine
      description={
        usable ? gt`Audio goes through ${{ environment: environment.label }}` : gt`Not connected`
      }
    />
  );
}

function ModelPicker({
  models,
  value,
  current,
  onChange,
}: {
  models: ReadonlyArray<CloudSpeechModel>;
  value: string;
  /** The grant's model, flagged when the catalog no longer lists it. */
  current: string | undefined;
  onChange: (model: CloudSpeechModelId) => void;
}) {
  const gt = useGT();
  const delisted = current !== undefined && !models.some((model) => model.id === current);
  return (
    <CatalogPicker
      items={models}
      value={value}
      onChange={(model) => onChange(model.id)}
      title={gt`Model`}
      footer={
        delisted
          ? gt`${{ provider: "OpenRouter" }} no longer lists ${{ model: current }}. Dictation stays off until you choose another model.`
          : undefined
      }
      searchLabel={gt`Search ${{ provider: "OpenRouter" }} models`}
      placeholder={gt`Search transcription models`}
      empty={<T>No transcription model matches.</T>}
      showAllLabel={(count) =>
        gt`${plural({ count }, { one: part`Show all ${{ count }} models`, other: part`Show all ${{ count }} models` })}`
      }
    />
  );
}

/** The provider sheet: pick a provider, add or replace its key, and choose an OpenRouter model. */
export function CloudVoiceSheet({ environment, active, onClose }: Props & { onClose: () => void }) {
  const gt = useGT();
  const messages = useMessages();
  const id = environment.environmentId;
  const connection = useAtomValue(cloudVoiceConnectionAtom(id));
  const keys = useAtomValue(cloudVoiceKeysAtom(id));
  const reload = useAtomRefresh(cloudVoiceKeysAtom(id));
  const canManage = useEnvironmentScope(id, AuthSettingsWriteScope);
  const canUseReferences = useEnvironmentScope(id, AuthProvidersManageScope);
  const [shown, setShown] = useState(true);
  /** The provider whose key is being edited, and whether a new key also turns it on. */
  const [editing, setEditing] = useState<{
    readonly provider: CloudSpeechProvider;
    readonly enable: boolean;
  } | null>(null);
  const catalogAtom = cloudVoiceModelsAtom(active?.provider === "openrouter" ? id : null);
  const models = useAtomValue(catalogAtom);
  const reloadModels = useAtomRefresh(catalogAtom);
  const activeModel = active?.provider === "openrouter" ? active.model : undefined;
  // The model is chosen on this page once OpenRouter is set up; it starts at the default.
  const routedModel = activeModel ?? DEFAULT_OPENROUTER_TRANSCRIPTION_MODEL;
  const choice = (provider: CloudSpeechProvider) =>
    pendingCloudVoiceChoice(id, provider, provider === "openrouter" ? routedModel : undefined);
  const enable = (commit: () => void) => {
    try {
      commit();
    } catch {
      Dialog.alert(
        gt`Could not enable cloud dictation`,
        gt`Check device storage and choose the provider again.`,
      );
    }
  };
  const consent = (provider: CloudSpeechProvider) => {
    const label = CLOUD_SPEECH_LABELS[provider];
    return {
      title: gt`Use ${{ provider: label }} for dictation?`,
      message: gt`${{ disclosure: cloudSpeechDisclosure(provider, environment.label, messages) }} Select This device to stop sharing.`,
      confirmText: gt`Use ${{ provider: label }}`,
    };
  };
  const form = useSpeechKeyForm({
    prepared: connection,
    begin: (removing) => {
      const commit = !removing && editing?.enable ? choice(editing.provider) : null;
      return () => {
        if (commit) enable(commit);
        reload();
      };
    },
    onDone: () => setShown(false),
  });
  const edit = (provider: CloudSpeechProvider, stored: boolean, turnOn: boolean) => {
    setEditing({ provider, enable: turnOn });
    form.open({
      provider,
      environment: environment.label,
      stored,
      saved: environment.serverConfig?.settings.cloudSpeechCredentials?.[provider] ?? "",
      sources:
        canUseReferences &&
        hasFeatureFlag(environment.serverConfig, "secretProviders") &&
        environment.serverConfig?.secretReferences
          ? configuredSecretSources(environment.serverConfig.settings.secretProviders, messages)
          : [],
      consent: turnOn ? consent(provider) : null,
    });
  };
  const catalog = AsyncResult.isSuccess(models) ? (models.value?.models ?? null) : null;
  const saved = AsyncResult.isSuccess(keys) && connection ? keys.value : null;
  const choices = !saved ? (
    <ListSection>
      <ListActionRow
        label={
          !connection
            ? gt`Environment not connected`
            : keys._tag === "Failure"
              ? gt`Could not load keys · Retry`
              : gt`Checking API keys…`
        }
        disabled={!connection || keys._tag !== "Failure"}
        onPress={reload}
      />
    </ListSection>
  ) : (
    <>
      <ListSection
        footer={gt`Audio is sent through ${{ environment: environment.label }} using its API key.`}
      >
        {CloudSpeechProvider.literals.map((provider, index) => {
          const key = saved[provider];
          const isActive = active?.provider === provider;
          return (
            <ListChoiceRow
              key={provider}
              label={CLOUD_SPEECH_LABELS[provider]}
              leading={
                <ProviderIcon provider={provider === "openai" ? "codex" : provider} size={20} />
              }
              selected={isActive}
              separated={index > 0}
              disabled={key === undefined || (!key && !canManage)}
              description={
                key === undefined
                  ? gt`Update the environment first`
                  : isActive && key && canManage
                    ? gt`Tap to change the key`
                    : key
                      ? gt`API key saved`
                      : canManage
                        ? gt`Needs an API key`
                        : gt`An administrator must add a key`
              }
              onPress={() => {
                if (!key) return edit(provider, false, true);
                if (isActive) {
                  if (canManage) edit(provider, true, false);
                  return;
                }
                void Dialog.confirm({
                  ...consent(provider),
                  onConfirm: () => enable(choice(provider)),
                });
              }}
            />
          );
        })}
      </ListSection>
      {active?.provider === "openrouter" &&
        (catalog ? (
          <ModelPicker
            models={catalog}
            value={routedModel}
            current={activeModel}
            onChange={(next) => {
              if (next !== activeModel)
                enable(() => chooseVoiceDestination(id, "openrouter", next));
            }}
          />
        ) : (
          <ListSection title={gt`Model`}>
            <ListActionRow
              label={
                AsyncResult.isFailure(models)
                  ? gt`Could not load models · Retry`
                  : gt`Loading transcription models…`
              }
              disabled={!AsyncResult.isFailure(models)}
              onPress={reloadModels}
            />
          </ListSection>
        ))}
    </>
  );
  // One sheet for both: iOS drops a second one presented while the first is leaving.
  const keyForm = form.active;
  return (
    <Sheet
      open={shown}
      onClose={onClose}
      title={keyForm?.sheet.title ?? gt`Cloud providers`}
      {...(keyForm
        ? {
            confirm: keyForm.sheet.confirm,
            dismissDisabled: keyForm.sheet.dismissDisabled,
            onCloseRequest: () => keyForm.sheet.onCloseRequest(form.close),
          }
        : {})}
    >
      {/* Its own scroll position for each. */}
      <SheetFormScrollView key={keyForm ? "key" : "providers"}>
        {keyForm?.content ?? choices}
      </SheetFormScrollView>
    </Sheet>
  );
}
