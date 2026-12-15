import {
  type EnvironmentId,
  type MoorageArtifactsListInput,
  type MoorageArtifactsListResult,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { request } from "../rpc/client.ts";
import {
  createEnvironmentQueryAtomFamily,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

/**
 * The artifacts an environment keeps. Use them only where the environment's
 * `capabilities.moorageArtifacts` is set: other servers do not know these calls.
 */
export function createMoorageArtifactsEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const changes = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:moorage-artifacts:changes",
    tag: WS_METHODS.moorageArtifactsSubscribe,
  });
  const changedRevision = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      Option.match(AsyncResult.value(get(changes({ environmentId, input: {} }))), {
        onNone: () => null,
        onSome: (change) => change.revision,
      }),
    ),
  );

  return {
    /** One page, newest first. A mounted page asks again when the server's list changed. */
    list: createEnvironmentQueryAtomFamily(runtime, {
      label: "environment-data:moorage-artifacts:list",
      execute: (input: MoorageArtifactsListInput) =>
        request(WS_METHODS.moorageArtifactsList, input),
      // Moves only once an answer is older than the last change, so opening a page reads it once.
      refreshTrigger: ({ environmentId }, page) =>
        Atom.make((get): number | null => {
          const changed = get(changedRevision(environmentId));
          const read = Option.getOrNull(
            AsyncResult.value(
              get(page) as AsyncResult.AsyncResult<MoorageArtifactsListResult, unknown>,
            ),
          );
          return changed !== null && read !== null && read.revision < changed
            ? changed
            : Option.getOrNull(get.self<number | null>());
        }),
    }),
    artifact: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:moorage-artifacts:get",
      tag: WS_METHODS.moorageArtifactsGet,
      refreshTrigger: ({ environmentId }) => changedRevision(environmentId),
    }),
    addFile: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-artifacts:add-file",
      tag: WS_METHODS.moorageArtifactsAddFile,
    }),
    addNote: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-artifacts:add-note",
      tag: WS_METHODS.moorageArtifactsAddNote,
    }),
    addNotePicture: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-artifacts:add-note-picture",
      tag: WS_METHODS.moorageArtifactsAddNotePicture,
    }),
    update: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-artifacts:update",
      tag: WS_METHODS.moorageArtifactsUpdate,
    }),
    remove: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-artifacts:remove",
      tag: WS_METHODS.moorageArtifactsRemove,
    }),
    bringBack: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-artifacts:bring-back",
      tag: WS_METHODS.moorageArtifactsBringBack,
    }),
    emptyBin: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-artifacts:empty-bin",
      tag: WS_METHODS.moorageArtifactsEmptyBin,
    }),
    addComment: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-artifacts:add-comment",
      tag: WS_METHODS.moorageArtifactsAddComment,
    }),
    resolveComment: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-artifacts:resolve-comment",
      tag: WS_METHODS.moorageArtifactsResolveComment,
    }),
    share: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-artifacts:share",
      tag: WS_METHODS.moorageArtifactsShare,
    }),
    stopSharing: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-artifacts:stop-sharing",
      tag: WS_METHODS.moorageArtifactsStopSharing,
    }),
  };
}
