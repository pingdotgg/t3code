import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { sessionDeniesScope } from "@t3tools/client-runtime/state/session";
import { createRuntimeCommand } from "@t3tools/client-runtime/state/runtime";
import {
  cancelEnvironmentSpeechModelDownload,
  getCloudSpeechKeys,
  getCloudSpeechModels,
  getEnvironmentSpeechModels,
  getEnvironmentSpeechStatus,
  installEnvironmentSpeechModel,
  prewarmEnvironmentSpeech,
  removeEnvironmentSpeechModel,
  requireCloudSpeechKey,
  selectEnvironmentSpeechModel,
  setCloudSpeechKey,
  transcribeCloudPcm,
  transcribeEnvironmentPcm,
  unloadEnvironmentSpeechModel,
  VoiceTranscriptionError,
} from "@t3tools/client-runtime/voice-input";
import {
  AuthOrchestrationOperateScope,
  DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
  type CloudSpeechModelId,
  type CloudSpeechProvider,
  type EnvironmentId,
  type SettingsSecretValue,
  type VoiceTranscriptionDestination,
} from "@t3tools/contracts";
import { voiceM4aMode, effectiveSpeechLanguage } from "@t3tools/shared/speech";
import { T3Voice } from "app-t3voice";
import * as Effect from "effect/Effect";
import { FetchHttpClient, type HttpClient } from "effect/http";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { msg } from "gt-i18n";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { createEnvironmentTranscriber } from "../features/voice/environmentTranscriber.ts";
import {
  readVoiceGrant,
  type VoiceGrant,
  writeVoiceGrant,
} from "../features/voice/voiceGrantStorage.ts";
import { translatableMessage } from "@t3tools/client-runtime/errors";
import { onAppStateChange } from "../platform/deviceSignals.ts";
import { platformFetch } from "../platform/globals.ts";
import { randomUUID } from "../platform/native.ts";
import { environmentPresentations } from "./environments.ts";
import { preferencesAtom } from "./preferences.ts";
import { appAtomRegistry } from "./registry.ts";
import { environmentSession, sessionHasScope } from "./server.ts";

let nativeVoice: T3Voice | undefined;
export const getNativeVoice = (): T3Voice => (nativeVoice ??= new T3Voice());

const storedGrant = Atom.make(Effect.promise(readVoiceGrant)).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:voice-stored-grant"),
);
const choice = Atom.make<VoiceGrant | null | undefined>(undefined).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:voice-choice"),
);

export const voiceGrantAtom = Atom.make((get) => {
  const chosen = get(choice);
  if (chosen !== undefined) return chosen;
  return AsyncResult.getOrElse(get(storedGrant), () => null);
}).pipe(Atom.withLabel("nitro:voice-grant"));

/** The grant while its environment still permits dictation. A dropped connection leaves it unchanged. */
export const voiceRecordingGrantAtom = Atom.make((get) => {
  const grant = get(voiceGrantAtom);
  if (!grant) return null;
  const { environmentId, kind } = grant.destination;
  const capability = kind === "cloud" ? "cloudVoiceTranscription" : "voiceTranscription";
  if (!reachesVoice(get, environmentId, capability)) return grant;
  const session = get(environmentSession.sessionStateAtom(environmentId));
  return sessionDeniesScope(session, AuthOrchestrationOperateScope) ? undefined : grant;
}).pipe(Atom.withLabel("nitro:voice-recording-grant"));

let choiceRevision = 0;

export type CloudVoiceDestination = Extract<VoiceTranscriptionDestination, { kind: "cloud" }>;

function cloudVoiceDestination(
  environmentId: EnvironmentId,
  provider: CloudSpeechProvider,
  model?: CloudSpeechModelId,
): CloudVoiceDestination | null {
  if (provider === "openrouter") {
    return model ? { kind: "cloud", environmentId, provider, model } : null;
  }
  return { kind: "cloud", environmentId, provider };
}

export async function chooseVoiceDestination(
  environmentId: EnvironmentId | null,
  provider?: CloudSpeechProvider,
  model?: CloudSpeechModelId,
): Promise<void> {
  choiceRevision++;
  // A failed change must not leave the old destination armed in this session.
  appAtomRegistry.set(choice, null);
  const destination: VoiceTranscriptionDestination | null =
    environmentId === null
      ? null
      : provider
        ? cloudVoiceDestination(environmentId, provider, model)
        : { kind: "environment", environmentId };
  const grant: VoiceGrant | null = destination && { id: randomUUID(), destination };
  await writeVoiceGrant(grant);
  appAtomRegistry.set(choice, grant);
}

export function pendingCloudVoiceChoice(
  id: EnvironmentId,
  provider: CloudSpeechProvider,
  model?: CloudSpeechModelId,
): () => Promise<void> {
  const revision = ++choiceRevision;
  return async () => {
    if (revision === choiceRevision) await chooseVoiceDestination(id, provider, model);
  };
}

type VoiceCapability = "voiceTranscription" | "cloudVoiceTranscription";

/** Checked before the session state, which must not be subscribed for an unreachable environment. */
function reachesVoice(get: Atom.AtomContext, id: EnvironmentId, capability: VoiceCapability) {
  const presentation = get(environmentPresentations.presentationAtom(id));
  return (
    presentation?.connection.phase === "connected" &&
    presentation.serverConfig?.environment.capabilities[capability] === true
  );
}

const makeVoiceConnections = (capability: VoiceCapability) =>
  Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): PreparedConnection | null => {
      if (
        !reachesVoice(get, environmentId, capability) ||
        !sessionHasScope(
          get(environmentSession.sessionStateAtom(environmentId)),
          AuthOrchestrationOperateScope,
        )
      ) {
        return null;
      }
      return Option.getOrNull(get(environmentSession.preparedConnectionValueAtom(environmentId)));
    }).pipe(Atom.withLabel(`nitro:${capability}-connection:${environmentId}`)),
  );

/** The environment's prepared connection while it can run local speech models for this session. */
export const voiceConnectionAtom = makeVoiceConnections("voiceTranscription");

/** The environment's prepared connection while it can proxy cloud speech transcription. */
export const cloudVoiceConnectionAtom = makeVoiceConnections("cloudVoiceTranscription");

function refreshOnActive(refresh: () => void) {
  return onAppStateChange((state) => {
    if (state === "active") refresh();
  });
}

export const dictationEnabledAtom = Atom.make((get) => {
  if (!get(preferencesAtom).dictationEnabled) return false;
  const destination = get(voiceGrantAtom)?.destination;
  if (!destination) return true;
  if (destination.kind === "cloud") {
    const keysAtom = cloudVoiceKeysAtom(destination.environmentId);
    const keys = get(keysAtom);
    if (!AsyncResult.isSuccess(keys) || keys.value?.[destination.provider]) return true;
    if (!keys.waiting) get.addFinalizer(refreshOnActive(() => get.refresh(keysAtom)));
    return false;
  }
  const statusAtom = voiceStatusAtom(destination.environmentId);
  const result = get(statusAtom);
  const status = AsyncResult.getOrElse(result, () => null);
  if (!status?.supported || status.state !== "missing-model") return status?.supported ?? true;
  if (!result.waiting) get.addFinalizer(refreshOnActive(() => get.refresh(statusAtom)));
  return false;
});

/** The granted environment's connection while it can load a local speech model. */
export const voicePrewarmConnectionAtom = Atom.make((get) => {
  if (!get(dictationEnabledAtom)) return null;
  const grant = get(voiceGrantAtom);
  return grant?.destination.kind === "environment"
    ? get(voiceConnectionAtom(grant.destination.environmentId))
    : null;
}).pipe(Atom.withLabel("nitro:voice-prewarm-connection"));

/** Loads the granted environment's model while a composer's mic is on screen. */
export function prewarmVoiceDestination(prepared: PreparedConnection) {
  prewarmEnvironmentSpeech(
    prepared,
    (effect) => runSpeech(effect),
    () => appAtomRegistry.get(voicePrewarmConnectionAtom) === prepared,
  );
}

export function runSpeech<A, E>(
  effect: Effect.Effect<A, E, HttpClient.HttpClient>,
  signal?: AbortSignal,
  canSend: () => boolean = () => true,
): Promise<A> {
  return Effect.runPromise(
    AtomRegistry.getResult(appAtomRegistry, connectionAtomRuntime).pipe(
      Effect.flatMap((context) =>
        effect.pipe(
          Effect.provideService(FetchHttpClient.Fetch, async (url, options) => {
            if (signal?.aborted || !canSend()) {
              throw new VoiceTranscriptionError({
                code: "cancelled",
                ...translatableMessage(msg("Your transcription choice changed.")),
              });
            }
            return platformFetch(url, { ...options, redirect: "error" });
          }),
          Effect.provide(context),
        ),
      ),
    ),
    signal ? { signal } : undefined,
  );
}

function makeEnvironmentTranscriber(
  currentConnection: () => PreparedConnection | null,
  canSend: () => boolean,
  cloud?: CloudVoiceDestination,
) {
  const provider = cloud?.provider;
  const model = cloud?.provider === "openrouter" ? cloud.model : undefined;
  // Read per request: a reconnect replaces the connection, and the recording outlives it.
  const connection = () => {
    const prepared = currentConnection();
    if (!prepared) throw new Error("The environment is not connected.");
    return prepared;
  };
  return createEnvironmentTranscriber({
    canSend,
    prepare: async (signal) => {
      const prepared = connection();
      if (provider) {
        await runSpeech(requireCloudSpeechKey(prepared, provider), signal, canSend);
        return "auto";
      }
      const status = await runSpeech(getEnvironmentSpeechStatus(prepared), signal, canSend);
      if (!status.supported) {
        throw new VoiceTranscriptionError({ code: "unavailable", message: status.reason });
      }
      if (status.state === "missing-model") {
        throw new VoiceTranscriptionError({
          code: "unavailable",
          ...translatableMessage(
            msg(
              "Install a transcription model for this environment in Settings → Voice, then try again.",
            ),
          ),
        });
      }
      return status.languages
        ? effectiveSpeechLanguage(
            {
              languages: status.languages,
              supportsLanguageDetection: status.supportsLanguageDetection ?? false,
            },
            "auto",
          )
        : "auto";
    },
    get readM4a() {
      const mode = voiceM4aMode(connection().descriptor?.capabilities);
      const useM4a = mode === "decode" || (mode === "passthrough" && provider !== undefined);
      return useM4a
        ? async (path: string) => new Uint8Array(await getNativeVoice().readRecording(path))
        : undefined;
    },
    decode: async (path) => new Uint8Array(await getNativeVoice().decodeRecording(path)),
    upload: async (pcm, signal) => {
      const prepared = connection();
      return (
        await runSpeech(
          provider
            ? transcribeCloudPcm(
                prepared,
                provider,
                pcm,
                DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
                canSend,
                model,
              )
            : transcribeEnvironmentPcm(
                prepared,
                pcm,
                DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
                canSend,
              ),
          signal,
          canSend,
        )
      ).text;
    },
  });
}

// null selects on-device; a grant with no usable transcriber must never fall back silently.
export const voiceRouteAtom = Atom.make((get) => {
  const grant = get(voiceGrantAtom);
  if (!grant) return null;
  const cloud = grant.destination.kind === "cloud" ? grant.destination : undefined;
  const connectionAtom = (cloud ? cloudVoiceConnectionAtom : voiceConnectionAtom)(
    grant.destination.environmentId,
  );
  const connection = get(connectionAtom);
  const registry = get.registry;
  return {
    transcriber:
      connection &&
      makeEnvironmentTranscriber(
        () => registry.get(connectionAtom),
        () => registry.get(voiceRecordingGrantAtom) === grant,
        cloud,
      ),
  };
}).pipe(Atom.withLabel("nitro:voice-route"));

export const voiceStatusAtom = Atom.family((environmentId: EnvironmentId) =>
  connectionAtomRuntime
    .atom((get) => {
      const prepared = get(voiceConnectionAtom(environmentId));
      return prepared === null ? Effect.succeed(null) : getEnvironmentSpeechStatus(prepared);
    })
    .pipe(Atom.withLabel(`nitro:voice-status:${environmentId}`)),
);

export const voiceModelsAtom = Atom.family((environmentId: EnvironmentId) =>
  connectionAtomRuntime
    .atom((get) => {
      const prepared = get(voiceConnectionAtom(environmentId));
      return prepared === null ? Effect.succeed(null) : getEnvironmentSpeechModels(prepared);
    })
    .pipe(Atom.withLabel(`nitro:voice-models:${environmentId}`)),
);

// Fetched only to recommend a model; download progress polls the lighter list above.
export const voiceBenchmarksAtom = Atom.family((environmentId: EnvironmentId) =>
  connectionAtomRuntime
    .atom((get) => {
      const prepared = get(voiceConnectionAtom(environmentId));
      return prepared === null ? Effect.succeed(null) : getEnvironmentSpeechModels(prepared, true);
    })
    .pipe(Atom.withLabel(`nitro:voice-benchmarks:${environmentId}`)),
);

export const cloudVoiceKeysAtom = Atom.family((environmentId: EnvironmentId) =>
  connectionAtomRuntime
    .atom((get) => {
      const prepared = get(cloudVoiceConnectionAtom(environmentId));
      return prepared === null ? Effect.succeed(null) : getCloudSpeechKeys(prepared);
    })
    .pipe(Atom.withLabel(`nitro:cloud-voice-keys:${environmentId}`)),
);

export const cloudVoiceModelsAtom = Atom.family((environmentId: EnvironmentId | null) =>
  connectionAtomRuntime
    .atom((get) => {
      if (environmentId === null) return Effect.succeed(null);
      const prepared = get(cloudVoiceConnectionAtom(environmentId));
      return prepared === null ? Effect.succeed(null) : getCloudSpeechModels(prepared);
    })
    .pipe(Atom.withLabel(`nitro:cloud-voice-models:${environmentId ?? "none"}`)),
);

interface ModelTarget {
  readonly prepared: PreparedConnection;
  readonly modelId: string;
}

export const installVoiceModel = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:voice:install-model",
  execute: ({ prepared, modelId }: ModelTarget) => installEnvironmentSpeechModel(prepared, modelId),
});

export const selectVoiceModel = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:voice:select-model",
  execute: ({ prepared, modelId }: ModelTarget) => selectEnvironmentSpeechModel(prepared, modelId),
});

export const removeVoiceModel = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:voice:remove-model",
  execute: ({ prepared, modelId }: ModelTarget) => removeEnvironmentSpeechModel(prepared, modelId),
});

export const cancelVoiceModelDownload = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:voice:cancel-download",
  execute: ({ prepared, modelId }: ModelTarget) =>
    cancelEnvironmentSpeechModelDownload(prepared, modelId),
});

export const unloadVoiceModel = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:voice:unload-model",
  execute: (prepared: PreparedConnection) => unloadEnvironmentSpeechModel(prepared),
});

interface CloudKeyTarget {
  readonly prepared: PreparedConnection;
  readonly provider: CloudSpeechProvider;
  readonly value: SettingsSecretValue | null;
}

export const setCloudVoiceKey = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:voice:set-cloud-key",
  execute: ({ prepared, provider, value }: CloudKeyTarget) =>
    setCloudSpeechKey(prepared, provider, value),
});
