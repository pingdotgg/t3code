import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { createRuntimeCommand } from "@t3tools/client-runtime/state/runtime";
import {
  cancelEnvironmentSpeechModelDownload,
  getEnvironmentSpeechModels,
  getEnvironmentSpeechStatus,
  installEnvironmentSpeechModel,
  selectEnvironmentSpeechModel,
} from "@t3tools/client-runtime/voice-input";
import { AuthOrchestrationOperateScope, type EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { environmentPresentations } from "./environments.ts";
import { environmentSession, sessionHasScope } from "./server.ts";

/** The environment's prepared connection while it can run speech models for this session. */
export const voiceConnectionAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): PreparedConnection | null => {
    const presentation = get(environmentPresentations.presentationAtom(environmentId));
    if (
      presentation?.connection.phase !== "connected" ||
      presentation.serverConfig?.environment.capabilities.voiceTranscription !== true ||
      !sessionHasScope(
        get(environmentSession.sessionStateAtom(environmentId)),
        AuthOrchestrationOperateScope,
      )
    )
      return null;
    return Option.getOrNull(get(environmentSession.preparedConnectionValueAtom(environmentId)));
  }).pipe(Atom.withLabel(`nitro:voice-connection:${environmentId}`)),
);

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

export const cancelVoiceModelDownload = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:voice:cancel-download",
  execute: ({ prepared, modelId }: ModelTarget) =>
    cancelEnvironmentSpeechModelDownload(prepared, modelId),
});
