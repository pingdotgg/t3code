import {
  applySlackStreamEvent,
  SLACK_LIST_STALE_MS,
  slackUnseenCount,
  WS_METHODS,
  type EnvironmentId,
  type SlackActivityState,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import * as Stream from "effect/Stream";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

export function createSlackEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const activity = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:slack:activity",
    tag: WS_METHODS.slackSubscribe,
    transform: (events) =>
      events.pipe(
        Stream.scan((): SlackActivityState | undefined => undefined, applySlackStreamEvent),
        Stream.filter((state) => state !== undefined),
      ),
  });
  const activityValue = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      Option.getOrUndefined(AsyncResult.value(get(activity({ environmentId, input: {} })))),
    ),
  );
  const scheduler = createAtomCommandScheduler();
  const concurrency = {
    mode: "serial",
    key: ({ environmentId }: { readonly environmentId: string }) => environmentId,
  } as const;

  return {
    activity,
    unseenCount: Atom.family((environmentId: EnvironmentId) =>
      Atom.make((get) => slackUnseenCount(get(activityValue(environmentId)))).pipe(
        Atom.withLabel("environment-data:slack:unseen-count"),
      ),
    ),
    conversations: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:slack:conversations",
      tag: WS_METHODS.slackListConversations,
      staleTimeMs: SLACK_LIST_STALE_MS,
      refreshTrigger: ({ environmentId, input: { tab } }) =>
        Atom.make((get) => get(activityValue(environmentId))?.listsVersion[tab] ?? 0),
    }),
    search: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:slack:search",
      tag: WS_METHODS.slackSearch,
      staleTimeMs: 300_000,
    }),
    conversation: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:slack:conversation",
      tag: WS_METHODS.slackReadConversation,
      staleTimeMs: 0,
    }),
    refreshStatus: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:slack:refresh-status",
      tag: WS_METHODS.slackRefreshStatus,
    }),
    markSeen: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:slack:mark-seen",
      tag: WS_METHODS.slackMarkSeen,
      scheduler,
      concurrency,
    }),
    markUnseen: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:slack:mark-unseen",
      tag: WS_METHODS.slackMarkUnseen,
      scheduler,
      concurrency,
    }),
    dismiss: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:slack:dismiss",
      tag: WS_METHODS.slackDismiss,
      scheduler,
      concurrency,
    }),
    undismiss: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:slack:undismiss",
      tag: WS_METHODS.slackUndismiss,
      scheduler,
      concurrency,
    }),
  };
}

export type SlackEnvironmentAtoms = ReturnType<typeof createSlackEnvironmentAtoms>;
