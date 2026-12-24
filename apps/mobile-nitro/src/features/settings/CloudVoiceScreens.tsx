import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  configuredSecretSources,
  isBlankSecretDraft,
  type SecretSettingDraft,
} from "@t3tools/client-runtime/secret-request";
import {
  EMPTY_SPEECH_KEY_DRAFT,
  settleSpeechKey,
  speechKeyChanged,
  speechKeyDraft,
  speechKeyRemovalQuestion,
  type SpeechKeyTarget,
  speechProviderNote,
  speechProviderQuestion,
} from "@t3tools/client-runtime/speech-key-form";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { hasFeatureFlag } from "@t3tools/client-runtime/state/server";
import { AuthProvidersManageScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SettingsSecretValue } from "@t3tools/contracts/settingsSecretValue";
import {
  CLOUD_SPEECH_LABELS,
  type CloudSpeechModel,
  type CloudSpeechModelId,
  CloudSpeechProvider,
  DEFAULT_OPENROUTER_TRANSCRIPTION_MODEL,
} from "@t3tools/contracts/speech";
import { foldSearchText } from "@t3tools/shared/path";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, part, plural } from "gt-i18n";
import { Platform } from "nitro-ui-core";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { useLayoutEffect, useRef, useState } from "react";

import { type MessageResolver, useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import {
  chooseVoiceDestination,
  cloudVoiceConnectionAtom,
  cloudVoiceKeysAtom,
  cloudVoiceModelsAtom,
  pendingCloudVoiceChoice,
  setCloudVoiceKey,
  voiceGrantAtom,
} from "../../state/voice.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { alert, confirm, dismissKeyboard, showAlert } from "../../ui/uikit.ts";
import { ProviderIcon } from "../modelPicker/ProviderIcon.tsx";
import { ActionRow, ChoiceRow, FieldRow, SettingsPage, StatusRow, TextBlock } from "./controls.tsx";
import {
  type OpenRouterSignInFlow,
  OpenRouterSignInSection,
  useOpenRouterSignIn,
} from "./OpenRouterSignInRows.tsx";
import { MenuRow } from "./VoiceRecognitionSections.tsx";

const MODEL_ROWS = 6;
const TYPED = "";

const PROVIDER_DRIVERS: Record<CloudSpeechProvider, string> = {
  openai: "codex",
  xai: "grok",
  openrouter: "openrouter",
  elevenlabs: "elevenlabs",
};

/** The environment's label and the cloud provider this phone uses through it. */
function useCloudVoice(environmentId: EnvironmentId) {
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  const grant = useAtomValue(voiceGrantAtom);
  const active =
    grant?.destination.kind === "cloud" && grant.destination.environmentId === environmentId
      ? grant.destination
      : null;
  const activeModel = active?.provider === "openrouter" ? active.model : undefined;
  return {
    environment: presentation?.entry.target.label ?? String(environmentId),
    serverConfig: presentation?.serverConfig ?? null,
    active,
    activeModel,
    // The model is chosen in the list once OpenRouter is set up; it starts at the default.
    routedModel: activeModel ?? DEFAULT_OPENROUTER_TRANSCRIPTION_MODEL,
    canManage: useEnvironmentScope(environmentId, AuthSettingsWriteScope),
  };
}

async function enableProvider(commit: () => Promise<void>, m: MessageResolver) {
  try {
    await commit();
  } catch {
    alert(
      m(msg("Could not enable cloud dictation")),
      m(msg("Check device storage and choose the provider again.")),
    );
  }
}

function ModelPickerSection(props: {
  readonly models: ReadonlyArray<CloudSpeechModel>;
  readonly value: string;
  /** The model in use, flagged when the catalog no longer lists it. */
  readonly current: string | undefined;
  readonly onChange: (model: CloudSpeechModelId) => void;
}) {
  const m = useMessages();
  const [query, setQuery] = useState("");
  const [showAll, setShowAll] = useState(false);
  const needle = foldSearchText(query.trim());
  const selected = props.models.find((model) => model.id === props.value);
  const matches = props.models.filter((model) =>
    foldSearchText(`${model.name} ${model.id}`).includes(needle),
  );
  const shown = showAll ? matches : matches.slice(0, MODEL_ROWS);
  const delisted =
    props.current !== undefined && !props.models.some((model) => model.id === props.current);
  const row = (model: CloudSpeechModel) => (
    <ChoiceRow
      key={model.id}
      title={model.name}
      description={model.id}
      selected={model.id === props.value}
      onPress={() => props.onChange(model.id)}
    />
  );
  return (
    <GroupedSection
      title={m(msg("Model"))}
      {...(delisted
        ? {
            footer: m(
              msg`${{ provider: "OpenRouter" }} no longer lists ${{ model: props.current }}. Dictation stays off until you choose another model.`,
            ),
          }
        : {})}
    >
      <FieldRow
        key="search"
        placeholder={m(msg("Search transcription models"))}
        defaultValue=""
        verbatim
        onChange={setQuery}
      />
      {selected && !shown.some((model) => model.id === selected.id) ? row(selected) : null}
      {shown.map(row)}
      {matches.length === 0 ? (
        <TextBlock lines={[m(msg("No transcription model matches."))]} />
      ) : matches.length > shown.length ? (
        <ActionRow
          title={m(
            msg`${plural(
              { count: matches.length },
              {
                one: part`Show all ${{ count: matches.length }} models`,
                other: part`Show all ${{ count: matches.length }} models`,
              },
            )}`,
          )}
          onPress={() => setShowAll(true)}
        />
      ) : null}
    </GroupedSection>
  );
}

/** The cloud providers of one environment: which one transcribes, and the way to its key. */
export function CloudVoiceScreen() {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { environmentId } = useRoute().params as SettingsRoutes["CloudVoice"];
  const { environment, active, activeModel, routedModel, canManage } = useCloudVoice(environmentId);
  const connection = useAtomValue(cloudVoiceConnectionAtom(environmentId));
  const keysAtom = cloudVoiceKeysAtom(environmentId);
  const keysResult = useAtomValue(keysAtom);
  const reloadKeys = useAtomRefresh(keysAtom);
  const catalogAtom = cloudVoiceModelsAtom(
    active?.provider === "openrouter" ? environmentId : null,
  );
  const modelsResult = useAtomValue(catalogAtom);
  const reloadModels = useAtomRefresh(catalogAtom);
  const catalog = AsyncResult.isSuccess(modelsResult) ? (modelsResult.value?.models ?? null) : null;
  const keys = AsyncResult.isSuccess(keysResult) && connection ? keysResult.value : null;

  const edit = (provider: CloudSpeechProvider, enable: boolean) =>
    navigation.push("CloudVoiceKey", { environmentId, provider, enable });
  const turnOn = async (provider: CloudSpeechProvider) => {
    if (!(await confirm(speechProviderQuestion(provider, environment, m)))) return;
    await enableProvider(
      pendingCloudVoiceChoice(
        environmentId,
        provider,
        provider === "openrouter" ? routedModel : undefined,
      ),
      m,
    );
  };

  if (!keys) {
    return (
      <SettingsPage lazy>
        <GroupedSection key="state">
          {!connection ? (
            <StatusRow title={m(msg("Environment not connected"))} />
          ) : keysResult._tag === "Failure" ? (
            <ActionRow title={m(msg("Could not load keys · Retry"))} onPress={reloadKeys} />
          ) : (
            <StatusRow title={m(msg("Checking API keys…"))} />
          )}
        </GroupedSection>
      </SettingsPage>
    );
  }
  return (
    <SettingsPage lazy>
      <GroupedSection
        key="providers"
        separated
        footer={m(msg`Audio is sent through ${{ environment }} using its API key.`)}
      >
        {CloudSpeechProvider.literals.map((provider) => {
          const stored = keys[provider];
          const isActive = active?.provider === provider;
          return (
            <ChoiceRow
              key={provider}
              leading={<ProviderIcon driver={PROVIDER_DRIVERS[provider]} size={22} />}
              title={CLOUD_SPEECH_LABELS[provider]}
              description={speechProviderNote({ stored, active: isActive, canManage }, m)}
              selected={isActive}
              disabled={stored === undefined || (!stored && !canManage)}
              onPress={() => {
                if (!stored) edit(provider, true);
                else if (!isActive) void turnOn(provider);
                else if (canManage) edit(provider, false);
              }}
            />
          );
        })}
      </GroupedSection>
      {active?.provider !== "openrouter" ? null : catalog ? (
        <ModelPickerSection
          key="models"
          models={catalog}
          value={routedModel}
          current={activeModel}
          onChange={(model) => {
            if (model === activeModel) return;
            void enableProvider(
              () => chooseVoiceDestination(environmentId, "openrouter", model),
              m,
            );
          }}
        />
      ) : (
        <GroupedSection key="models" title={m(msg("Model"))}>
          {AsyncResult.isFailure(modelsResult) ? (
            <ActionRow title={m(msg("Could not load models · Retry"))} onPress={reloadModels} />
          ) : (
            <StatusRow title={m(msg("Loading transcription models…"))} />
          )}
        </GroupedSection>
      )}
    </SettingsPage>
  );
}

// iOS reports Back and a swipe once the page is gone, so "Keep editing" opens it with this again.
let held: {
  readonly target: SpeechKeyTarget;
  readonly draft: SecretSettingDraft;
  readonly code: string;
  readonly flow: OpenRouterSignInFlow;
} | null = null;

/** One provider's key. The text stays until the environment has saved it. */
export function CloudVoiceKeyScreen() {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const params = useRoute().params as SettingsRoutes["CloudVoiceKey"];
  const { environmentId, provider, enable } = params;
  const { environment, serverConfig, routedModel, canManage } = useCloudVoice(environmentId);
  const connection = useAtomValue(cloudVoiceConnectionAtom(environmentId));
  const keysAtom = cloudVoiceKeysAtom(environmentId);
  const keys = AsyncResult.getOrElse(useAtomValue(keysAtom), () => null);
  const reloadKeys = useAtomRefresh(keysAtom);
  const canUseReferences = useEnvironmentScope(environmentId, AuthProvidersManageScope);

  // As the form opened, so a dropped connection changes nothing under what was typed.
  const [{ target, initialDraft, initialCode, flow }] = useState(() => {
    const kept = held?.target.provider === provider ? held : null;
    held = null;
    if (kept) {
      const { target, draft, code, flow } = kept;
      return { target, initialDraft: draft, initialCode: code, flow };
    }
    const opened: SpeechKeyTarget = {
      provider,
      environment,
      stored: keys?.[provider] === true,
      saved: serverConfig?.settings.cloudSpeechCredentials?.[provider] ?? "",
      sources:
        canUseReferences &&
        hasFeatureFlag(serverConfig, "secretProviders") &&
        serverConfig?.secretReferences
          ? configuredSecretSources(serverConfig.settings.secretProviders, m)
          : [],
    };
    return { target: opened, initialDraft: speechKeyDraft(opened), initialCode: "" };
  });
  const { sources, stored } = target;
  const [draft, setDraft] = useState(initialDraft);
  const [code, setCode] = useState(initialCode);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string>();
  const leaving = useRef(false);
  const changed = speechKeyChanged(target, draft);
  const source = sources.find(({ id }) => id === draft.sourceId);

  /** Back to where the providers were opened from. */
  const close = () => {
    leaving.current = true;
    if (!navigation.isFocused()) return;
    const { routes } = navigation.getState();
    const first = routes.findIndex(({ name }) => name === "CloudVoice");
    if (first > 0) navigation.pop(routes.length - first);
    else navigation.goBack();
  };
  /** As a key is about to change: what to do once it has. */
  const begin = () => {
    const commit = enable
      ? pendingCloudVoiceChoice(
          environmentId,
          provider,
          provider === "openrouter" ? routedModel : undefined,
        )
      : null;
    return () => {
      if (commit) void enableProvider(commit, m);
      reloadKeys();
      close();
    };
  };
  const signIn = useOpenRouterSignIn(connection, () => begin()(), flow);
  const { hold, leave } = signIn;
  const typedAnything = changed || code.trim() !== "";
  // Finishing a sign-in writes the key too, and the later of two writes would win.
  const busy = saving || signIn.phase === "finishing";

  /** A provider that isn't in use yet starts receiving recordings, so this asks first. */
  const agree = async (action: () => void) => {
    if (!enable || (await confirm(speechProviderQuestion(provider, environment, m)))) action();
  };
  const write = async (value: SettingsSecretValue | null, failure: string) => {
    if (busy) return;
    if (!connection || !canManage) {
      setProblem(
        connection
          ? m(msg("This connection can’t change these settings."))
          : m(msg("This environment is not connected.")),
      );
      return;
    }
    const finish = value === null ? null : begin();
    setSaving(true);
    setProblem(undefined);
    const result = await runAtomCommand(appAtomRegistry, setCloudVoiceKey, {
      prepared: connection,
      provider,
      value,
    });
    setSaving(false);
    if (result._tag === "Failure") {
      setProblem(failure);
      return;
    }
    if (finish) finish();
    else {
      reloadKeys();
      close();
    }
  };
  const save = () => {
    dismissKeyboard();
    const settled = settleSpeechKey(draft, sources, m);
    if ("problem" in settled) {
      setProblem(settled.problem);
      return;
    }
    void agree(
      () =>
        void write(
          settled.value,
          m(msg("Could not save the key. Check the connection and your permissions.")),
        ),
    );
  };
  const remove = async () => {
    if (!(await confirm(speechKeyRemovalQuestion(target, m)))) return;
    await write(
      null,
      m(msg("Could not remove the key. Check the connection and your permissions.")),
    );
  };

  useLayoutEffect(() => {
    if (!typedAnything) return;
    return navigation.addListener("beforeRemove", (event) => {
      if (leaving.current) return;
      const { action } = event.data;
      const closed = Platform.OS === "ios" && action.type === "POP";
      if (!closed) event.preventDefault();
      const heldFlow = closed ? hold() : null;
      void showAlert(m(msg("Discard changes?")), m(msg("Your unsaved changes will be lost.")), [
        { title: m(msg("Keep editing")), style: "cancel" },
        { title: m(msg("Discard changes")), style: "destructive" },
      ]).then((choice) => {
        if (choice === 1) {
          if (heldFlow) leave();
          else navigation.dispatch(action);
        } else if (heldFlow) {
          held = { target, draft, code, flow: heldFlow };
          // A swipe closes the whole sheet, so its first page comes back too.
          if (!navigation.getState().routes.some(({ name }) => name === "CloudVoice")) {
            navigation.push("CloudVoice", { environmentId });
          }
          navigation.push("CloudVoiceKey", params);
        }
      });
    });
  }, [code, draft, environmentId, hold, leave, m, navigation, params, target, typedAnything]);

  const typed = m(msg({ context: "secret source: a value typed in directly" })`Value`);
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        itemStyle="standard"
        title={{ text: CLOUD_SPEECH_LABELS[provider] }}
        confirm={{
          label: m(msg("Save")),
          disabled: busy || !changed || isBlankSecretDraft(draft),
          busyLabel: saving ? m(msg("Saving…")) : undefined,
          onPress: save,
        }}
      />
      <SettingsPage lazy>
        {provider === "openrouter" ? (
          <OpenRouterSignInSection
            key="sign-in"
            signIn={signIn}
            disabled={saving || connection === null}
            code={code}
            onChangeCode={setCode}
            onStart={(start) => void agree(start)}
          />
        ) : null}
        <GroupedSection
          key="key"
          separated
          problem={problem}
          footer={m(
            msg`Anyone with dictation access to ${{ environment: target.environment }} can bill this key.`,
          )}
        >
          {sources.length === 0 ? null : (
            <MenuRow
              label={m(msg({ context: "where a secret value comes from" })`Source`)}
              value={source?.label ?? typed}
              selected={draft.sourceId ?? TYPED}
              choices={[
                { id: TYPED, title: typed },
                ...sources.map(({ id, label }) => ({ id: id as string, title: label })),
              ]}
              onSelect={(id) => {
                const sourceId = sources.find((candidate) => candidate.id === id)?.id ?? null;
                if (busy || sourceId === draft.sourceId) return;
                setDraft({ ...EMPTY_SPEECH_KEY_DRAFT, sourceId });
                setProblem(undefined);
              }}
            />
          )}
          <FieldRow
            key={draft.sourceId ?? "typed"}
            label={
              source
                ? m(msg({ context: "points at a value in a secret provider" })`Reference`)
                : m(msg("API key"))
            }
            placeholder={source?.referencePlaceholder ?? ""}
            defaultValue={draft.text}
            verbatim
            secret={!source}
            stored={stored && !source}
            disabled={busy}
            onChange={(text) => {
              setDraft((current) => ({ ...current, text }));
              setProblem(undefined);
            }}
          />
        </GroupedSection>
        {stored ? (
          <GroupedSection key="remove">
            <ActionRow
              icon="trash"
              title={m(msg("Remove key"))}
              destructive
              disabled={busy}
              onPress={() => void remove()}
            />
          </GroupedSection>
        ) : null}
      </SettingsPage>
    </View>
  );
}
