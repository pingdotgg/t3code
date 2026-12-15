import {
  type EnvironmentId,
  type MoorageArtifactsListInput,
  type MoorageArtifactsListResult,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { request } from "../rpc/client.ts";
import {
  createEnvironmentQueryAtomFamily,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

/** The changes so far: the lists' revision, and when each single artifact last changed alone. */
interface Seen {
  /** Which subscription saw them: a change of one artifact made while away is not sent again. */
  readonly subscription: number;
  /** The highest seen: a change of one artifact can arrive after a later list change. */
  readonly revision: number;
  readonly count: number;
  /** The last event that named no artifact: a list change, or the start of a stream. */
  readonly listed: number;
  readonly artifacts: ReadonlyMap<number, number>;
}

/**
 * The artifacts an environment keeps. Use them only where the environment's
 * `capabilities.moorageArtifacts` is set: other servers do not know these calls.
 */
export function createMoorageArtifactsEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  let subscriptions = 0;
  // Folded, so that no change of one artifact is lost when several arrive at once.
  const changes = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:moorage-artifacts:changes",
    tag: WS_METHODS.moorageArtifactsSubscribe,
    transform: (stream) =>
      stream.pipe(
        Stream.scan(
          (): Seen => ({
            subscription: ++subscriptions,
            revision: 0,
            count: 0,
            listed: 0,
            artifacts: new Map(),
          }),
          (seen, change): Seen => {
            const count = seen.count + 1;
            const revision = Math.max(seen.revision, change.revision);
            if (change.artifacts === undefined) return { ...seen, revision, count, listed: count };
            const artifacts = new Map(seen.artifacts);
            for (const number of change.artifacts) artifacts.set(number, count);
            return { ...seen, revision, count, artifacts };
          },
        ),
        Stream.drop(1),
      ),
  });
  const seenOf = <A>(
    environmentId: EnvironmentId,
    get: Atom.AtomContext,
    read: (seen: Seen) => A,
  ) =>
    Option.match(AsyncResult.value(get(changes({ environmentId, input: {} }))), {
      onNone: () => null,
      onSome: read,
    });
  const changedRevision = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => seenOf(environmentId, get, (seen) => seen.revision)),
  );
  /**
   * Moves when the lists change, when this artifact alone did, and when a stream starts again:
   * the server resubscribes within one subscription, and a comment made meanwhile is not sent.
   */
  const changedArtifact = Atom.family((key: string) => {
    const [environmentId, number] = JSON.parse(key) as [EnvironmentId, number];
    return Atom.make((get) =>
      seenOf(
        environmentId,
        get,
        (seen) => `${seen.subscription}:${seen.listed}:${seen.artifacts.get(number) ?? 0}`,
      ),
    );
  });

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
      refreshTrigger: ({ environmentId, input }) =>
        changedArtifact(JSON.stringify([environmentId, input.number])),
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
