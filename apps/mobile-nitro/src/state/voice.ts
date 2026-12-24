import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { createRuntimeCommand } from "@t3tools/client-runtime/state/runtime";
import {
  cancelEnvironmentSpeechModelDownload,
  cleanUpTranscript,
  type TranscriptCleanup,
  type VoiceInputControllerDependencies,
  getCloudSpeechKeys,
  getCloudSpeechModels,
  getEnvironmentSpeechModels,
  getEnvironmentSpeechStatus,
  finishOpenRouterSignIn,
  getOpenRouterSignInStatus,
  installEnvironmentSpeechModel,
  linkEnvironmentSpeechModels,
  prewarmEnvironmentSpeech,
  removeEnvironmentSpeechModel,
  requireCloudSpeechKey,
  selectEnvironmentSpeechModel,
  setCloudSpeechKey,
  startOpenRouterSignIn,
  transcribeCloudPcm,
  transcribeEnvironmentPcm,
  unloadEnvironmentSpeechModel,
  updateEnvironmentSpeechAcceleration,
  updateEnvironmentSpeechModelUnloadTimeout,
  VoiceTranscriptionError,
} from "@t3tools/client-runtime/voice-input";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { VoiceDestinationEnvironment } from "@t3tools/client-runtime/voice-destination-menu";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { VoiceTranscriptionDestination } from "@t3tools/contracts/settings";
import type { SettingsSecretValue } from "@t3tools/contracts/settingsSecretValue";
import {
  DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
  type SpeechTranscriptionOptions,
  type CloudSpeechModelId,
  type CloudSpeechProvider,
  type SpeechAcceleration,
  type SpeechModelUnloadTimeout,
} from "@t3tools/contracts/speech";
import { resolveSpeechOptions, speechLocales } from "@t3tools/client-runtime/speech-preferences";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  cloudSpeechLanguages,
  effectiveSpeechLanguage,
  voiceM4aMode,
} from "@t3tools/shared/speech";
import { T3Voice } from "app-t3voice";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as HttpClient from "effect/http/HttpClient";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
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
import { environmentProjects } from "./threads.ts";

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

const makeVoiceConnections = (capability: "voiceTranscription" | "cloudVoiceTranscription") =>
  Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): PreparedConnection | null => {
      const presentation = get(environmentPresentations.presentationAtom(environmentId));
      if (
        presentation?.connection.phase !== "connected" ||
        presentation.serverConfig?.environment.capabilities[capability] !== true ||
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

/** Every environment dictation could be transcribed on, and what with. */
export const voiceDestinationEnvironmentsAtom = Atom.make(
  (get): ReadonlyArray<VoiceDestinationEnvironment> =>
    [...get(environmentPresentations.presentationsAtom)].map(
      ([environmentId, { entry, connection, serverConfig }]) => ({
        environmentId,
        label: entry.target.label,
        machine: resolveEnvironmentMachineKind(serverConfig),
        connected: connection.phase === "connected",
        local: get(voiceConnectionAtom(environmentId)) !== null,
        cloud: get(cloudVoiceConnectionAtom(environmentId)) !== null,
      }),
    ),
).pipe(Atom.withLabel("nitro:voice-destination-environments"));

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

/** Where the draft being dictated into lives: cleanup runs there, and its project has words. */
export interface VoiceDraftContext {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
}

const cleanupConnectionAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): PreparedConnection | null => {
    const presentation = get(environmentPresentations.presentationAtom(environmentId));
    const capabilities = presentation?.serverConfig?.environment.capabilities;
    return presentation?.connection.phase === "connected" &&
      (capabilities?.voiceTranscription || capabilities?.cloudVoiceTranscription) &&
      sessionHasScope(
        get(environmentSession.sessionStateAtom(environmentId)),
        AuthOrchestrationOperateScope,
      )
      ? Option.getOrNull(get(environmentSession.preparedConnectionValueAtom(environmentId)))
      : null;
  }).pipe(Atom.withLabel(`nitro:voice-cleanup-connection:${environmentId}`)),
);

/** What the current recording started with. Retrying a failed transcription keeps it. */
let recording: {
  readonly transcription: SpeechTranscriptionOptions;
  readonly cleanup: TranscriptCleanup | null;
} = { transcription: DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS, cleanup: null };

export function beginSpeechRecording(draft: VoiceDraftContext | null | undefined): void {
  const preferences = appAtomRegistry.get(preferencesAtom).speech;
  const prepared = draft ? appAtomRegistry.get(cleanupConnectionAtom(draft.environmentId)) : null;
  const settings =
    draft &&
    appAtomRegistry.get(environmentPresentations.presentationAtom(draft.environmentId))
      ?.serverConfig?.settings;
  const project = draft?.projectId
    ? appAtomRegistry.get(
        environmentProjects.projectAtom({
          environmentId: draft.environmentId,
          projectId: draft.projectId,
        }),
      )
    : null;
  const options = resolveSpeechOptions({
    preferences,
    projectWords: settings
      ? resolveProjectSettings(settings, draft.projectId).settings.speechProjectCustomWords
      : [],
    projectName: project?.title ?? null,
    // Without a draft there is nothing to clean up for, such as in the model test.
    cleanup: preferences.speechCleanup && draft != null,
    cleanupAvailable: prepared !== null,
  });
  recording = {
    transcription: options.transcription,
    cleanup: options.cleanup && { options: options.cleanup, prepared },
  };
}

export const cleanUpRecording: NonNullable<VoiceInputControllerDependencies["postProcess"]> = (
  transcript,
  { draft, signal },
) =>
  cleanUpTranscript({
    cleanup: recording.cleanup,
    transcript,
    draft,
    canSend: () => appAtomRegistry.get(preferencesAtom).speech.speechCleanup,
    run: (effect) => runSpeech(effect, signal),
  });

function makeEnvironmentTranscriber(
  prepared: PreparedConnection,
  canSend: () => boolean,
  cloud?: CloudVoiceDestination,
) {
  const provider = cloud?.provider;
  const model = cloud?.provider === "openrouter" ? cloud.model : undefined;
  const mode = voiceM4aMode(prepared.descriptor?.capabilities);
  const useM4a = mode === "decode" || (mode === "passthrough" && provider !== undefined);
  return createEnvironmentTranscriber({
    canSend,
    prepare: async (signal) => {
      if (provider) {
        const { speechLanguage } = recording.transcription;
        await runSpeech(requireCloudSpeechKey(prepared, provider), signal, canSend);
        return effectiveSpeechLanguage(cloudSpeechLanguages, speechLanguage);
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
      return speechLocales(status, recording.transcription).written;
    },
    readM4a: useM4a
      ? async (path) => new Uint8Array(await getNativeVoice().readRecording(path))
      : undefined,
    decode: async (path) => new Uint8Array(await getNativeVoice().decodeRecording(path)),
    upload: async (pcm, signal) =>
      (
        await runSpeech(
          provider
            ? transcribeCloudPcm(prepared, provider, pcm, recording.transcription, canSend, model)
            : transcribeEnvironmentPcm(prepared, pcm, recording.transcription, canSend),
          signal,
          canSend,
        )
      ).text,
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
        connection,
        () => registry.get(voiceGrantAtom) === grant && registry.get(connectionAtom) === connection,
        cloud,
      ),
  };
}).pipe(Atom.withLabel("nitro:voice-route"));

export const voiceStatusAtom = Atom.family((environmentId: EnvironmentId | null) =>
  connectionAtomRuntime
    .atom((get) => {
      if (environmentId === null) return Effect.succeed(null);
      const prepared = get(voiceConnectionAtom(environmentId));
      return prepared === null ? Effect.succeed(null) : getEnvironmentSpeechStatus(prepared);
    })
    .pipe(Atom.withLabel(`nitro:voice-status:${environmentId ?? "none"}`)),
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

interface ModelPathTarget {
  readonly prepared: PreparedConnection;
  readonly path: string;
}

export const linkVoiceModels = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:voice:link-models",
  execute: ({ prepared, path }: ModelPathTarget) => linkEnvironmentSpeechModels(prepared, path),
});

export const openRouterSignIn = {
  start: (prepared: PreparedConnection) => runSpeech(startOpenRouterSignIn(prepared)),
  finish: (prepared: PreparedConnection, state: string, code: string) =>
    runSpeech(finishOpenRouterSignIn(prepared, state, code)),
  status: (prepared: PreparedConnection, state: string) =>
    runSpeech(getOpenRouterSignInStatus(prepared, state)),
};

export const unloadVoiceModel = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:voice:unload-model",
  execute: (prepared: PreparedConnection) => unloadEnvironmentSpeechModel(prepared),
});

export type VoiceEnginePatch =
  | { readonly acceleration: SpeechAcceleration }
  | { readonly modelUnloadTimeout: SpeechModelUnloadTimeout };

export const updateVoiceEngine = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:voice:update-engine",
  execute: (input: VoiceEnginePatch & { readonly prepared: PreparedConnection }) =>
    "acceleration" in input
      ? updateEnvironmentSpeechAcceleration(input.prepared, input.acceleration)
      : updateEnvironmentSpeechModelUnloadTimeout(input.prepared, input.modelUnloadTimeout),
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
