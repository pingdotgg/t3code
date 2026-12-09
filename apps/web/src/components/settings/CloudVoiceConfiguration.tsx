import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { cloudSpeechDisclosure } from "@t3tools/shared/speechCopy";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { hasFeatureFlag } from "@t3tools/client-runtime/state/server";
import {
  configuredSecretSources,
  secretRequestReference,
} from "@t3tools/client-runtime/secret-request";
import {
  getCloudSpeechKeys,
  getCloudSpeechModels,
  setCloudSpeechKey,
} from "@t3tools/client-runtime/voice-input";
import {
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  CloudSpeechApiKey,
  CloudSpeechCustomModel,
  customSpeechTranscriptionsUrl,
  CloudSpeechCustomBaseUrl,
  DEFAULT_OPENROUTER_TRANSCRIPTION_MODEL,
  CloudSpeechCustomName,
  cloudSpeechLabel,
  CLOUD_SPEECH_PROVIDER_NAMES,
  isSecretReference,
  type CloudSpeechModel,
  type CloudSpeechProvider,
  type SecretProviderId,
  type SettingsSecretValue,
  type VoiceTranscriptionDestination,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { HttpClient } from "effect/http";
import { Atom, AsyncResult } from "effect/reactivity";
import { useId, useState } from "react";
import { T, useGT, useMessages, Var } from "gt-react";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  inEnvironmentSpeechRuntime,
  runEnvironmentSpeech,
} from "../../speech/runEnvironmentSpeech";
import {
  chooseAudioDestination,
  pendingCloudAudioChoice,
  useAudioChoice,
} from "../../speech/voiceConsent";
import type { EnvironmentPresentation } from "../../state/environments";
import { useEnvironmentScope, usePreparedConnection } from "../../state/session";
import { Button } from "../ui/button";
import { CatalogCombobox } from "./CatalogCombobox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { OpenRouterSignIn } from "./OpenRouterSignIn";
import { SecretInput } from "./SecretInput";
import { SecretSourceSelect } from "./SecretSourceInput";

// Per dialog instance, not an Atom.family: key presence must be read fresh each time it opens.
export function useCloudRead<A, E>(
  prepared: PreparedConnection | null,
  read: (prepared: PreparedConnection) => Effect.Effect<A, E, HttpClient.HttpClient>,
) {
  const make = (connection: PreparedConnection | null) => ({
    prepared: connection,
    atom: Atom.make(
      connection ? inEnvironmentSpeechRuntime(read(connection)) : Effect.succeed(null),
    ),
  });
  const [current, setCurrent] = useState(() => make(prepared));
  if (current.prepared !== prepared) setCurrent(make(prepared));
  return [useAtomValue(current.atom), useAtomRefresh(current.atom)] as const;
}
const isApiKey = Schema.is(CloudSpeechApiKey);
const isCustomModel = Schema.is(CloudSpeechCustomModel);
const isCustomName = Schema.is(CloudSpeechCustomName);
const isCustomUrl = Schema.is(CloudSpeechCustomBaseUrl);
/** The server ignores trailing slashes when it compares the saved URL with the current one. */
function normalizeEndpoint(value: string) {
  const trimmed = value.trim();
  try {
    const url = new URL(trimmed);
    url.pathname = url.pathname.replace(/\/+$/, "");
    return url.href;
  } catch {
    return trimmed;
  }
}
type CloudDestination = Extract<VoiceTranscriptionDestination, { kind: "cloud" }>;

/** Chooses the OpenRouter model dictation transcribes with. */
function ModelPicker({
  models,
  value,
  onChange,
  disabled,
  current,
}: {
  models: ReadonlyArray<CloudSpeechModel>;
  value: string;
  onChange: (next: string) => void;
  disabled: boolean;
  /** The grant's model, flagged when the catalog no longer lists it. */
  current: string | undefined;
}) {
  const gt = useGT();
  const selected = models.find((model) => model.id === value) ?? null;
  const delisted = current !== undefined && !models.some((model) => model.id === current);
  return (
    <div className="grid gap-1">
      <CatalogCombobox
        items={models}
        value={value}
        onChange={onChange}
        disabled={disabled}
        id="voice-cloud-model"
        label={gt`OpenRouter model`}
        placeholder={gt`Search transcription models`}
        empty={<T>No transcription model matches.</T>}
      />
      {delisted ? (
        <p className="text-sm text-destructive" role="alert">
          <T>
            OpenRouter no longer lists <Var>{current}</Var>. Dictation stays off until you choose
            another model.
          </T>
        </p>
      ) : selected ? (
        <p className="truncate text-xs text-muted-foreground">{selected.id}</p>
      ) : null}
    </div>
  );
}

/** The OpenRouter model dictation uses, chosen once OpenRouter is set up on the environment. */
export function OpenRouterDictationModel({
  environmentId,
  model,
}: {
  environmentId: EnvironmentPresentation["environmentId"];
  model: string;
}) {
  const prepared = Option.getOrNull(usePreparedConnection(environmentId));
  const canUse = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const [models, reload] = useCloudRead(canUse ? prepared : null, getCloudSpeechModels);
  const listed = AsyncResult.isSuccess(models) ? (models.value?.models ?? null) : null;
  if (listed)
    return (
      <ModelPicker
        models={listed}
        value={model}
        current={model}
        disabled={false}
        onChange={(next) => {
          if (next && next !== model)
            chooseAudioDestination({
              kind: "cloud",
              provider: "openrouter",
              environmentId,
              model: next,
            });
        }}
      />
    );
  return AsyncResult.isFailure(models) ? (
    <Button size="sm" variant="outline" type="button" onClick={reload}>
      <T>Retry loading models</T>
    </Button>
  ) : (
    <p role="status" className="text-sm text-muted-foreground">
      <T>Loading transcription models…</T>
    </p>
  );
}

export function CloudVoiceConfiguration({
  environment,
  provider,
  active: selected,
  close,
}: {
  environment: Pick<EnvironmentPresentation, "environmentId" | "label" | "serverConfig">;
  provider: CloudSpeechProvider;
  active: boolean;
  close: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const id = environment.environmentId;
  const name = cloudSpeechLabel(provider, environment.serverConfig?.settings);
  const company = CLOUD_SPEECH_PROVIDER_NAMES[provider];
  const routed = provider === "openrouter" || provider === "custom";
  const custom = provider === "custom";
  const formId = useId();
  const prepared = Option.getOrNull(usePreparedConnection(id));
  const canUse = useEnvironmentScope(id, AuthOrchestrationOperateScope);
  const canManage = useEnvironmentScope(id, AuthSettingsWriteScope);
  const canUseReferences = useEnvironmentScope(id, AuthProvidersManageScope);
  const [presence, refresh] = useCloudRead(canUse ? prepared : null, getCloudSpeechKeys);
  const choice = useAudioChoice();
  const grant = choice === "off" ? null : choice;
  const currentModel =
    selected && grant?.destination.kind === "cloud" && grant.destination.provider === "openrouter"
      ? grant.destination.model
      : undefined;
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "custom speech endpoint update",
    reportFailure: false,
  });
  const savedEndpoint = environment.serverConfig?.settings?.cloudSpeechCustomBaseUrl ?? "";
  // Null until edited, so a URL saved elsewhere shows up instead of being overwritten by a draft.
  const [endpointDraft, setEndpointDraft] = useState<string | null>(null);
  const endpoint = endpointDraft ?? savedEndpoint;
  const endpointChanged =
    custom && normalizeEndpoint(endpoint) !== normalizeEndpoint(savedEndpoint);
  // A custom grant bound to another URL is void, so it must be approved again.
  const active =
    selected &&
    (grant?.destination.kind !== "cloud" ||
      grant.destination.provider !== "custom" ||
      grant.destination.endpoint === savedEndpoint);
  const endpointReady = !custom || (endpoint.trim() !== "" && isCustomUrl(endpoint.trim()));
  const postUrl = custom && endpointReady ? customSpeechTranscriptionsUrl(endpoint.trim()) : null;
  const savedModel = environment.serverConfig?.settings?.cloudSpeechCustomModel ?? "";
  const [remove, setRemove] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [modelDraft, setModelDraft] = useState<string | null>(null);
  const model = modelDraft ?? savedModel;
  const savedName = environment.serverConfig?.settings?.cloudSpeechCustomName ?? "";
  const [nameDraft, setNameDraft] = useState<string | null>(null);
  const endpointName = nameDraft ?? savedName;
  const nameChanged = custom && endpointName.trim() !== savedName;
  const saved = AsyncResult.isSuccess(presence) ? presence.value?.[provider] : undefined;
  const existing = environment.serverConfig?.settings?.cloudSpeechCredentials?.[provider];
  const sources =
    canUseReferences &&
    hasFeatureFlag(environment.serverConfig, "secretProviders") &&
    environment.serverConfig?.secretReferences
      ? configuredSecretSources(environment.serverConfig.settings?.secretProviders ?? {}, messages)
      : [];
  const reference =
    isSecretReference(existing) && sources.some((s) => s.id === existing.provider)
      ? existing
      : null;
  const [sourceId, setSourceId] = useState<SecretProviderId | null>(reference?.provider ?? null);
  const [draft, setDraft] = useState(reference?.reference ?? "");
  const source = sources.find((s) => s.id === sourceId);
  const credential =
    sourceId !== null
      ? source && secretRequestReference(source, draft)
      : isApiKey(draft.trim())
        ? draft.trim()
        : undefined;
  const keyChanged =
    credential !== undefined &&
    !(
      isSecretReference(credential) &&
      reference?.provider === credential.provider &&
      reference.reference === credential.reference
    );
  const connected = canUse && prepared !== null;
  // Fixed providers edit the key only when nothing is saved or the device already uses them.
  const editingKey = canManage && saved !== undefined && (routed || active || !saved);
  const customModelReady = isCustomModel(model.trim());
  const modelChanged = custom && model.trim() !== savedModel;
  const keyReady = draft.trim() ? credential !== undefined : Boolean(saved);
  // The model is chosen in voice settings once OpenRouter is set up; it starts at the default.
  const destination = (): CloudDestination =>
    custom
      ? {
          kind: "cloud",
          provider: "custom",
          environmentId: id,
          // The grant must equal the stored URL, which keeps its old spelling when only a slash changed.
          endpoint: endpointChanged ? endpoint.trim() : savedEndpoint,
        }
      : provider === "openrouter"
        ? {
            kind: "cloud",
            provider: "openrouter",
            environmentId: id,
            model: currentModel ?? DEFAULT_OPENROUTER_TRANSCRIPTION_MODEL,
          }
        : { kind: "cloud", provider: provider as "openai" | "xai", environmentId: id };
  const enable = () => chooseAudioDestination(destination());
  // A changed URL clears the saved key on the server, even a kept reference, so a new one is needed.
  const endpointNeedsKey = endpointChanged && !keyChanged;
  const canSubmit = custom
    ? customModelReady &&
      isCustomName(endpointName.trim()) &&
      endpointReady &&
      keyReady &&
      !endpointNeedsKey &&
      (!active || modelChanged || nameChanged || keyChanged || endpointChanged)
    : routed
      ? keyReady && (!active || keyChanged)
      : credential !== undefined;

  const saveKey = async (value: SettingsSecretValue | null, commit: (() => void) | null) => {
    if (!connected || !canManage || busy) return;
    setError("");
    setBusy(true);
    try {
      await runEnvironmentSpeech(setCloudSpeechKey(prepared, provider, value));
      refresh();
      commit?.();
      close();
    } catch {
      setError(gt`Couldn’t save this change. Check your connection and try again.`);
    }
    setBusy(false);
  };
  // The URL and its key are one consent, so they are saved in one settings patch: a failed write
  // never leaves a saved key pointed at a URL nobody approved.
  const saveCustom = async (
    patch: {
      cloudSpeechCustomBaseUrl?: string;
      cloudSpeechCustomModel?: string;
      cloudSpeechCustomName?: string;
      cloudSpeechCredentials?: { custom: SettingsSecretValue };
    },
    commit: (() => void) | null,
  ) => {
    if (!connected || !canManage || busy) return;
    setError("");
    setBusy(true);
    try {
      const result = await updateSettings({ environmentId: id, input: { patch } });
      setBusy(false);
      if (result._tag !== "Success") {
        setError(gt`Couldn’t save this change. Check your connection and try again.`);
        return;
      }
      refresh();
      commit?.();
      close();
    } catch {
      setBusy(false);
      setError(gt`Couldn’t save this change. Check your connection and try again.`);
    }
  };
  const customPatch = () => ({
    ...(endpointChanged ? { cloudSpeechCustomBaseUrl: endpoint.trim() } : {}),
    ...(modelChanged ? { cloudSpeechCustomModel: model.trim() } : {}),
    ...(nameChanged ? { cloudSpeechCustomName: endpointName.trim() } : {}),
    ...(credential !== undefined && keyChanged
      ? { cloudSpeechCredentials: { custom: credential } }
      : {}),
  });
  const submit = async () => {
    if (!canSubmit || busy) return;
    const grantChanges = custom ? !active || endpointChanged : !active || modelChanged;
    // Created before the first await so an Off chosen elsewhere during the save
    // is never overwritten by this submission's commit.
    const commit = grantChanges ? pendingCloudAudioChoice(destination()) : null;
    if (custom) {
      const patch = customPatch();
      if (Object.keys(patch).length === 0) {
        if (commit) enable();
        close();
        return;
      }
      return void saveCustom(patch, commit);
    }
    if (credential !== undefined && keyChanged) return void saveKey(credential, commit);
    // Model-only changes never write to the environment.
    if (commit) enable();
    close();
  };

  const keyField = (
    <>
      {provider === "openrouter" && connected && (
        <OpenRouterSignIn
          prepared={prepared}
          disabled={busy}
          onSignedIn={() => {
            refresh();
            if (!active) enable();
            close();
          }}
        />
      )}
      {/* OpenRouter's sign-in divider names the key field instead. */}
      {provider !== "openrouter" && <Label htmlFor="voice-cloud-key">{gt`API key`}</Label>}
      <div className="flex min-w-0 items-start gap-2">
        {sources.length > 0 && (
          <SecretSourceSelect
            value={sourceId}
            sources={sources}
            label={gt`${{ company }} API key`}
            disabled={busy}
            onValueChange={(next) => {
              setSourceId(next);
              setDraft("");
              setError("");
            }}
          />
        )}
        <div className="min-w-0 flex-1">
          {sourceId !== null ? (
            <Input
              key={sourceId}
              id="voice-cloud-key"
              name="reference"
              aria-label={gt`${{ company }} API key reference`}
              autoFocus={!routed}
              placeholder={source?.referencePlaceholder}
              value={draft}
              disabled={busy}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => setDraft(event.target.value)}
            />
          ) : (
            <SecretInput
              id="voice-cloud-key"
              name="key"
              aria-label={gt`${{ company }} API key`}
              autoFocus={!routed}
              placeholder={gt`Enter API key`}
              value={draft}
              configured={saved === true}
              disabled={busy}
              maxLength={4096}
              onChange={(event) => setDraft(event.target.value)}
            />
          )}
        </div>
      </div>
      {draft.trim() && !credential ? (
        <p className="text-sm text-muted-foreground">
          {source?.invalidReferenceMessage ?? gt`Enter an API key, not a URL or secret reference.`}
        </p>
      ) : active && !routed ? (
        <p className="text-sm text-muted-foreground">
          {gt`Updating the key keeps dictation enabled.`}
        </p>
      ) : routed && saved ? (
        <p className="text-sm text-muted-foreground">
          {endpointChanged
            ? gt`Enter the key again for the new URL.`
            : gt`Leave blank to keep the saved key.`}
        </p>
      ) : null}
    </>
  );

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogPopup className="max-w-md" showCloseButton={!busy}>
        <DialogHeader>
          <DialogTitle>
            {remove
              ? custom
                ? gt`Remove custom dictation?`
                : gt`Remove the ${{ company }} key?`
              : active
                ? custom
                  ? gt`Manage custom dictation`
                  : gt`Manage ${{ company }} key`
                : gt`Use ${{ name }} for dictation?`}
          </DialogTitle>
          <DialogDescription>
            {remove
              ? custom
                ? gt`Removes the endpoint URL and key on ${{ environment: environment.label }}. Everyone using it for dictation loses access.`
                : gt`Everyone using ${{ name }} for dictation on ${{ environment: environment.label }} will lose access.`
              : active && !routed
                ? gt`Anyone with dictation access to ${{ environment: environment.label }} can use this API key.`
                : cloudSpeechDisclosure(
                    provider,
                    environment.label,
                    messages,
                    custom ? { endpoint: endpoint.trim() || savedEndpoint } : undefined,
                  )}
          </DialogDescription>
        </DialogHeader>
        {!remove && (
          <DialogPanel>
            {!connected ? (
              <p>
                <T>
                  Connect to <Var>{environment.label}</Var> with dictation access to continue.
                </T>
              </p>
            ) : AsyncResult.isFailure(presence) && saved === undefined ? (
              <Button size="sm" variant="outline" onClick={refresh}>
                <T>Retry loading API key</T>
              </Button>
            ) : routed &&
              AsyncResult.isSuccess(presence) &&
              presence.value &&
              saved === undefined ? (
              <p>
                <T>
                  Update <Var>{environment.label}</Var> to use <Var>{name}</Var> dictation.
                </T>
              </p>
            ) : saved === undefined ? (
              <p role="status">
                <T>Checking for an API key…</T>
              </p>
            ) : routed ? (
              <form
                id={formId}
                className="grid gap-3"
                onSubmit={(event) => {
                  event.preventDefault();
                  void submit();
                }}
              >
                {custom && (
                  <>
                    <div className="grid gap-2">
                      <Label htmlFor="voice-cloud-name">
                        <T>Name</T>
                      </Label>
                      <Input
                        id="voice-cloud-name"
                        placeholder={gt`Custom endpoint`}
                        value={endpointName}
                        maxLength={64}
                        disabled={busy || !canManage}
                        autoComplete="off"
                        onChange={(event) => setNameDraft(event.target.value)}
                      />
                      <p className="text-sm text-muted-foreground">
                        <T>
                          Every device connected to <Var>{environment.label}</Var> sees this name.
                        </T>
                      </p>
                    </div>
                    <div className="grid gap-2">
                      <Label htmlFor="voice-cloud-endpoint">
                        <T>Endpoint URL</T>
                      </Label>
                      <Input
                        id="voice-cloud-endpoint"
                        placeholder="https://example.com/v1"
                        value={endpoint}
                        disabled={busy || !canManage}
                        autoComplete="off"
                        spellCheck={false}
                        aria-invalid={endpoint.trim() !== "" && !endpointReady}
                        aria-describedby="voice-cloud-endpoint-help voice-cloud-endpoint-error"
                        onChange={(event) => setEndpointDraft(event.target.value)}
                      />
                      <p id="voice-cloud-endpoint-help" className="text-sm text-muted-foreground">
                        <T>
                          An OpenAI-compatible base URL such as https://example.com/v1, or the full
                          URL to post recordings to. Use https unless the endpoint is on a network
                          you trust.
                        </T>
                      </p>
                      {postUrl ? (
                        <p className="truncate text-xs text-muted-foreground">
                          <T>
                            Recordings are posted to <Var>{postUrl}</Var>
                          </T>
                        </p>
                      ) : null}
                      {endpoint.trim() && !endpointReady ? (
                        <p
                          id="voice-cloud-endpoint-error"
                          className="text-sm text-destructive"
                          role="alert"
                        >
                          <T>Enter an http or https URL.</T>
                        </p>
                      ) : null}
                    </div>
                    <div className="grid gap-2">
                      <Label htmlFor="voice-cloud-model">
                        <T>Model</T>
                      </Label>
                      <Input
                        id="voice-cloud-model"
                        placeholder="whisper-1"
                        value={model}
                        disabled={busy || !canManage}
                        autoComplete="off"
                        spellCheck={false}
                        aria-describedby="voice-cloud-model-help"
                        onChange={(event) => setModelDraft(event.target.value)}
                      />
                      <p id="voice-cloud-model-help" className="text-sm text-muted-foreground">
                        <T>
                          Sent as the model field. Leave blank if the endpoint doesn’t take one.
                        </T>
                      </p>
                    </div>
                  </>
                )}
                {editingKey ? (
                  <div className="grid gap-2">{keyField}</div>
                ) : !saved ? (
                  <p>
                    <T>
                      Ask an administrator on <Var>{environment.label}</Var> to add an API key.
                    </T>
                  </p>
                ) : (
                  <p className="text-sm text-muted-foreground">
                    <T>
                      Uses the API key saved on <Var>{environment.label}</Var>. This choice applies
                      only to this device.
                    </T>
                  </p>
                )}
              </form>
            ) : editingKey ? (
              <form
                id={formId}
                className="grid gap-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  void submit();
                }}
              >
                {keyField}
              </form>
            ) : !saved ? (
              <p>
                <T>
                  Ask an administrator on <Var>{environment.label}</Var> to add an API key.
                </T>
              </p>
            ) : (
              <p className="text-sm text-muted-foreground">
                <T>This choice applies only to this device. Choose Off to stop sharing.</T>
              </p>
            )}
          </DialogPanel>
        )}
        {error && (
          <p className="px-6 text-sm text-destructive" role="alert">
            {error}
          </p>
        )}
        <DialogFooter>
          {connected &&
            canManage &&
            (saved || (custom && savedEndpoint)) &&
            (active || routed) &&
            !remove && (
              <div className="sm:mr-auto">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => setRemove(true)}
                >
                  <T>Remove key…</T>
                </Button>
              </div>
            )}
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={close}>
            <T>Cancel</T>
          </Button>
          {connected &&
            (remove ? (
              <Button
                type="button"
                size="sm"
                variant="destructive"
                disabled={busy}
                onClick={() =>
                  void (custom
                    ? saveCustom(
                        {
                          cloudSpeechCustomBaseUrl: "",
                          cloudSpeechCustomModel: "",
                          cloudSpeechCustomName: "",
                          cloudSpeechCredentials: { custom: "" },
                        },
                        null,
                      )
                    : saveKey(null, null))
                }
              >
                <T>Remove key</T>
              </Button>
            ) : routed ? (
              saved !== undefined && (saved || canManage) ? (
                <Button type="submit" form={formId} size="sm" disabled={busy || !canSubmit}>
                  {active ? gt({ context: "verb" })`Save` : gt`Save and enable`}
                </Button>
              ) : null
            ) : editingKey ? (
              <Button type="submit" form={formId} size="sm" disabled={busy || !credential}>
                {active ? gt`Save key` : gt`Save and enable`}
              </Button>
            ) : saved && !active ? (
              <Button
                type="button"
                size="sm"
                onClick={() => {
                  enable();
                  close();
                }}
              >
                <T>
                  Use <Var>{name}</Var>
                </T>
              </Button>
            ) : null)}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
