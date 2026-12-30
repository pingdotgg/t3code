import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import type * as Persistence from "../platform/persistence.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  type AtomCommandScheduler,
} from "./runtime.ts";

/** Ping files, links, pins and channel bookmarks atoms per environment (flag `files`). */
export function createPingFilesAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | Persistence.EnvironmentCacheStore | R, E>,
  scheduler: AtomCommandScheduler,
) {
  const pingFilesList = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:team-relay:ping-files-list",
    tag: WS_METHODS.teamRelayPingFilesList,
    staleTimeMs: 30_000,
  });
  const pingLinksList = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:team-relay:ping-links-list",
    tag: WS_METHODS.teamRelayPingLinksList,
    staleTimeMs: 30_000,
  });
  const pingPinsList = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:team-relay:ping-pins-list",
    tag: WS_METHODS.teamRelayPingPinsList,
    staleTimeMs: 30_000,
  });
  const pingBookmarksList = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:team-relay:ping-bookmarks-list",
    tag: WS_METHODS.teamRelayPingBookmarksList,
    staleTimeMs: 30_000,
  });

  return {
    pingFilesList,
    pingFilesPage: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:team-relay:ping-files-page",
      tag: WS_METHODS.teamRelayPingFilesList,
      scheduler,
    }),
    pingLinksList,
    pingLinksPage: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:team-relay:ping-links-page",
      tag: WS_METHODS.teamRelayPingLinksList,
      scheduler,
    }),
    pingPinsList,
    pingBookmarksList,
    pingPinsSet: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:team-relay:ping-pins-set",
      tag: WS_METHODS.teamRelayPingPinsSet,
      scheduler,
      onSuccess: ({ environmentId, input }, registry) =>
        Effect.sync(() => {
          registry.refresh(pingPinsList({ environmentId, input: { groupId: input.groupId } }));
        }),
    }),
    pingBookmarkAction: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:team-relay:ping-bookmark-action",
      tag: WS_METHODS.teamRelayPingBookmarkAction,
      scheduler,
      onSuccess: ({ environmentId, input }, registry) =>
        Effect.sync(() => {
          registry.refresh(pingBookmarksList({ environmentId, input: { groupId: input.groupId } }));
        }),
    }),
    pingFileUploadUrl: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:team-relay:ping-file-upload-url",
      tag: WS_METHODS.teamRelayPingFileUploadUrl,
      scheduler,
    }),
    pingFileDownloadUrl: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:team-relay:ping-file-download-url",
      tag: WS_METHODS.teamRelayPingFileDownloadUrl,
      scheduler,
    }),
    pingFileShare: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:team-relay:ping-file-share",
      tag: WS_METHODS.teamRelayPingFileShare,
      scheduler,
      onSuccess: ({ environmentId, input }, registry) =>
        Effect.sync(() => {
          registry.refresh(
            pingFilesList({ environmentId, input: { groupId: input.destinationGroupId } }),
          );
          registry.refresh(pingFilesList({ environmentId, input: {} }));
        }),
    }),
  };
}
