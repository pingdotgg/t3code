import { translatableMessage } from "@t3tools/client-runtime/errors";
import { msg } from "gt-react-native";

import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { VoiceDestinationEnvironment } from "@t3tools/client-runtime/voice-destination-menu";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { VoiceTranscriptionDestination } from "@t3tools/contracts/settings";
import {
  type CloudSpeechModelId,
  type CloudSpeechProvider,
  DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
  type SpeechTranscriptionOptions,
} from "@t3tools/contracts/speech";
import {
  cleanUpTranscript,
  type TranscriptCleanup,
  type VoiceInputControllerDependencies,
  getEnvironmentSpeechModels,
  getCloudSpeechKeys,
  getCloudSpeechModels,
  requireCloudSpeechKey,
  transcribeCloudPcm,
  getEnvironmentSpeechStatus,
  prewarmEnvironmentSpeech,
  transcribeEnvironmentPcm,
  VoiceTranscriptionError,
} from "@t3tools/client-runtime/voice-input";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as HttpClient from "effect/http/HttpClient";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import {
  DEFAULT_SPEECH_PREFERENCES,
  resolveSpeechOptions,
  speechLocales,
} from "@t3tools/client-runtime/speech-preferences";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  cloudSpeechLanguages,
  effectiveSpeechLanguage,
  voiceM4aMode,
} from "@t3tools/shared/speech";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { requireOptionalNativeModule } from "expo";
import { File } from "expo-file-system";
import { fetch as expoFetch } from "expo/fetch";

import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentPresentations } from "../../state/presentation";
import { environmentProjects } from "../../state/projects";
import { environmentSession, sessionHasScope } from "../../state/session";
import { connectionAtomRuntime } from "../../connection/runtime";
import { uuidv4 } from "../../lib/uuid";
import { createEnvironmentTranscriber } from "./environmentTranscriber";
import { readVoiceGrant, writeVoiceGrant, type VoiceGrant } from "./voiceGrantStorage";

const storedGrant = Atom.make(Effect.promise(readVoiceGrant)).pipe(Atom.keepAlive);
const choice = Atom.make<VoiceGrant | null | undefined>(undefined).pipe(Atom.keepAlive);
export const voiceGrantAtom = Atom.make((get) => {
  const chosen = get(choice);
  if (chosen !== undefined) return chosen;
  return AsyncResult.getOrElse(get(storedGrant), () => null);
});

let choiceRevision = 0;

type CloudDestination = Extract<VoiceTranscriptionDestination, { kind: "cloud" }>;
/** OpenRouter has no default model, so a cloud choice without one is no choice at all. */
function cloudVoiceDestination(
  environmentId: EnvironmentId,
  provider: CloudSpeechProvider,
  model?: CloudSpeechModelId,
): CloudDestination | null {
  if (provider === "openrouter")
    return model ? { kind: "cloud", environmentId, provider, model } : null;
  return { kind: "cloud", environmentId, provider };
}

export function chooseVoiceDestination(
  environmentId: EnvironmentId | null,
  provider?: CloudSpeechProvider,
  model?: CloudSpeechModelId,
) {
  choiceRevision++;
  // A failed change must not leave the old destination armed in this session.
  appAtomRegistry.set(choice, null);
  const destination: VoiceTranscriptionDestination | null =
    environmentId === null
      ? null
      : provider
        ? cloudVoiceDestination(environmentId, provider, model)
        : { kind: "environment", environmentId };
  const grant: VoiceGrant | null = destination && { id: uuidv4(), destination };
  writeVoiceGrant(grant);
  appAtomRegistry.set(choice, grant);
}

export function pendingCloudVoiceChoice(
  id: EnvironmentId,
  provider: CloudSpeechProvider,
  model?: CloudSpeechModelId,
) {
  const revision = ++choiceRevision;
  return () => {
    if (revision === choiceRevision) chooseVoiceDestination(id, provider, model);
  };
}

const native = requireOptionalNativeModule<{
  decodeRecording?: (uri: string) => Promise<Uint8Array>;
}>("T3VoiceTranscription");
export const hasEnvironmentVoiceCapture = typeof native?.decodeRecording === "function";

export function decodeRecording(uri: string) {
  if (!native?.decodeRecording)
    throw new VoiceTranscriptionError({
      code: "unavailable",
      ...translatableMessage(msg("Update T3 Code to transcribe on an environment.")),
    });
  return native.decodeRecording(uri);
}

const voiceConnections = (capability: "voiceTranscription" | "cloudVoiceTranscription") =>
  Atom.family((id: EnvironmentId) =>
    Atom.make((get) => {
      const environment = get(environmentPresentations.presentationAtom(id));
      if (
        !hasEnvironmentVoiceCapture ||
        environment?.connection.phase !== "connected" ||
        !environment.serverConfig?.environment.capabilities[capability] ||
        !sessionHasScope(
          get(environmentSession.sessionStateAtom(id)),
          AuthOrchestrationOperateScope,
        )
      )
        return null;
      return Option.getOrNull(get(environmentSession.preparedConnectionValueAtom(id)));
    }),
  );
export const voiceConnectionAtom = voiceConnections("voiceTranscription");
export const cloudVoiceConnectionAtom = voiceConnections("cloudVoiceTranscription");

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
).pipe(Atom.withLabel("mobile:voice-destination-environments"));

// React Native's XMLHttpRequest fetch follows redirects. Expo's native transport honors redirect: "error".
export function runSpeech<A, E>(
  effect: Effect.Effect<A, E, HttpClient.HttpClient>,
  signal?: AbortSignal,
  canSend: () => boolean = () => true,
) {
  return Effect.runPromise(
    AtomRegistry.getResult(appAtomRegistry, connectionAtomRuntime).pipe(
      Effect.flatMap((context) =>
        effect.pipe(
          Effect.provideService(FetchHttpClient.Fetch, async (url, options) => {
            if (signal?.aborted || !canSend())
              throw new VoiceTranscriptionError({
                code: "cancelled",
                ...translatableMessage(msg("Your transcription choice changed.")),
              });
            return expoFetch(url, { ...options, redirect: "error" });
          }),
          Effect.provide(context),
        ),
      ),
    ),
    { signal },
  );
}

/** The granted environment's connection while it can load a local speech model. */
export const voicePrewarmConnectionAtom = Atom.make((get) => {
  const grant = get(voiceGrantAtom);
  return grant?.destination.kind === "environment"
    ? get(voiceConnectionAtom(grant.destination.environmentId))
    : null;
});

/** Loads the granted environment's model while a composer's mic is on screen. */
export function prewarmVoiceDestination(prepared: PreparedConnection, canStart: () => boolean) {
  prewarmEnvironmentSpeech(
    prepared,
    (effect) => runSpeech(effect),
    () => canStart() && appAtomRegistry.get(voicePrewarmConnectionAtom) === prepared,
  );
}

export const speechPreferencesAtom = Atom.make((get) => {
  const preferences = get(mobilePreferencesAtom);
  return (
    (AsyncResult.isSuccess(preferences) ? preferences.value.speech : undefined) ??
    DEFAULT_SPEECH_PREFERENCES
  );
});

/** Where the draft being dictated into lives: cleanup runs there, and its project has words. */
export interface VoiceDraftContext {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
}

const cleanupConnectionAtom = Atom.family((id: EnvironmentId) =>
  Atom.make((get) => {
    const environment = get(environmentPresentations.presentationAtom(id));
    const capabilities = environment?.serverConfig?.environment.capabilities;
    return environment?.connection.phase === "connected" &&
      (capabilities?.voiceTranscription || capabilities?.cloudVoiceTranscription) &&
      sessionHasScope(get(environmentSession.sessionStateAtom(id)), AuthOrchestrationOperateScope)
      ? Option.getOrNull(get(environmentSession.preparedConnectionValueAtom(id)))
      : null;
  }),
);

/** What the current recording started with. Retrying a failed transcription keeps it. */
let recording: {
  readonly transcription: SpeechTranscriptionOptions;
  readonly cleanup: TranscriptCleanup | null;
} = { transcription: DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS, cleanup: null };

export function beginSpeechRecording(draft: VoiceDraftContext | undefined) {
  const preferences = appAtomRegistry.get(speechPreferencesAtom);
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
    cleanup: preferences.speechCleanup && draft !== undefined,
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
    canSend: () => appAtomRegistry.get(speechPreferencesAtom).speechCleanup,
    run: (effect) => runSpeech(effect, signal),
  });

function environmentTranscriber(
  prepared: PreparedConnection,
  canSend: () => boolean,
  cloud?: CloudDestination,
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
      if (!status.supported)
        throw new VoiceTranscriptionError({ code: "unavailable", message: status.reason });
      if (status.state === "missing-model")
        throw new VoiceTranscriptionError({
          code: "unavailable",
          ...translatableMessage(
            msg(
              "Install a transcription model for this environment in Settings → Voice, then try again.",
            ),
          ),
        });
      return speechLocales(status, recording.transcription).written;
    },
    readM4a: useM4a ? (uri) => new File(uri).bytes() : undefined,
    decode: decodeRecording,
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

const speechAtom = <A, E>(
  id: EnvironmentId,
  read: (prepared: PreparedConnection) => Effect.Effect<A, E, HttpClient.HttpClient>,
  connectionAtom = voiceConnectionAtom,
) =>
  Atom.make((get) => {
    const prepared = get(connectionAtom(id));
    return prepared
      ? Effect.tryPromise({
          try: (signal) => runSpeech(read(prepared), signal),
          catch: (cause) =>
            new VoiceTranscriptionError({
              code: "unavailable",
              message: cause instanceof Error ? cause.message : String(cause),
            }),
        })
      : Effect.succeed(null);
  });

export const voiceSpeechStatusAtom = Atom.family((id: EnvironmentId | null) =>
  id === null ? Atom.make(Effect.succeed(null)) : speechAtom(id, getEnvironmentSpeechStatus),
);
export const cloudVoiceKeysAtom = Atom.family((id: EnvironmentId) =>
  speechAtom(id, getCloudSpeechKeys, cloudVoiceConnectionAtom),
);
export const cloudVoiceModelsAtom = Atom.family((id: EnvironmentId | null) =>
  id === null
    ? Atom.make(Effect.succeed(null))
    : speechAtom(id, getCloudSpeechModels, cloudVoiceConnectionAtom),
);
export const voiceSpeechModelsAtom = Atom.family((id: EnvironmentId) =>
  speechAtom(id, (prepared) => getEnvironmentSpeechModels(prepared)),
);
// Fetched once for the model sheet; download progress polls the lighter list above.
export const voiceSpeechBenchmarksAtom = Atom.family((id: EnvironmentId) =>
  speechAtom(id, (prepared) => getEnvironmentSpeechModels(prepared, true)),
);

// null selects on-device; a grant with no usable transcriber must never fall back.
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
      environmentTranscriber(
        connection,
        () => registry.get(voiceGrantAtom) === grant && registry.get(connectionAtom) === connection,
        cloud,
      ),
  };
});
