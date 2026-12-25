import type { ArtifactId } from "@t3tools/contracts/artifacts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

const STALE_TIME_MS = 60_000;

export function createArtifactEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const changes = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:artifacts:changes",
    tag: WS_METHODS.artifactsChanges,
  });
  // An agent, another device or this one can change an artifact, so every open read follows the
  // server's changes instead of each command refreshing its own.
  const onChange = ({ environmentId }: { readonly environmentId: EnvironmentId }) =>
    changes({ environmentId, input: {} });
  // One edit at a time per artifact, so a second press waits instead of racing the first.
  const perArtifact = {
    mode: "serial" as const,
    key: ({
      environmentId,
      input,
    }: {
      readonly environmentId: EnvironmentId;
      readonly input: { readonly artifactId: ArtifactId };
    }) => JSON.stringify([environmentId, input.artifactId]),
  };

  return {
    changes,
    list: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:artifacts:list",
      tag: WS_METHODS.artifactsList,
      staleTimeMs: STALE_TIME_MS,
      refreshTrigger: onChange,
    }),
    artifact: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:artifacts:get",
      tag: WS_METHODS.artifactsGet,
      staleTimeMs: STALE_TIME_MS,
      refreshTrigger: onChange,
    }),
    save: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:artifacts:save",
      tag: WS_METHODS.artifactsSave,
      concurrency: perArtifact,
    }),
    restore: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:artifacts:restore",
      tag: WS_METHODS.artifactsRestore,
      concurrency: perArtifact,
    }),
    rename: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:artifacts:rename",
      tag: WS_METHODS.artifactsRename,
      concurrency: perArtifact,
    }),
    keep: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:artifacts:keep",
      tag: WS_METHODS.artifactsKeep,
    }),
    share: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:artifacts:share",
      tag: WS_METHODS.artifactsShare,
      concurrency: perArtifact,
    }),
    // A command, not a query: the link is a credential, so it is asked for and never cached.
    shareLink: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:artifacts:share-link",
      tag: WS_METHODS.artifactsShareLink,
      concurrency: perArtifact,
    }),
    unshare: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:artifacts:unshare",
      tag: WS_METHODS.artifactsUnshare,
      concurrency: perArtifact,
    }),
    remove: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:artifacts:remove",
      tag: WS_METHODS.artifactsRemove,
      concurrency: perArtifact,
    }),
  };
}
