/** The speech model a Windows server's live session hears with. */
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { createRuntimeCommand } from "@t3tools/client-runtime/state/runtime";
import {
  cancelEnvironmentSpeechModelDownload,
  downloadEnvironmentSpeechModel,
  getEnvironmentSpeechModels,
} from "@t3tools/client-runtime/voice-input";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentSession } from "./session";

export const speechModelsAtom = Atom.family((environmentId: EnvironmentId) =>
  connectionAtomRuntime
    .atom((get) => {
      const prepared = Option.getOrNull(
        get(environmentSession.preparedConnectionValueAtom(environmentId)),
      );
      return prepared === null ? Effect.succeed(null) : getEnvironmentSpeechModels(prepared);
    })
    .pipe(Atom.withLabel(`web:tandem-hearing:models:${environmentId}`)),
);

interface ModelTarget {
  readonly prepared: PreparedConnection;
  readonly modelId: string;
}

/** Dictation keeps the model it has. */
export const downloadTandemHearingModel = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:tandem-hearing:download",
  execute: ({ prepared, modelId }: ModelTarget) =>
    downloadEnvironmentSpeechModel(prepared, modelId),
});

export const cancelTandemHearingModel = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:tandem-hearing:cancel",
  execute: ({ prepared, modelId }: ModelTarget) =>
    cancelEnvironmentSpeechModelDownload(prepared, modelId),
});
