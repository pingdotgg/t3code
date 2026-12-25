import { msg } from "gt-i18n";
import type { Marked } from "../errors/translatable.ts";
import { WS_METHODS } from "@t2code/contracts/rpc";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import {
  SpacesUnavailableError,
  type SpaceCapability,
  type SpacePageId,
  type SpacePageRevisionsInput,
  type SpacePageSessionsInput,
} from "@t2code/contracts/spaces";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { translatableMessage } from "../errors/translatable.ts";
import { EnvironmentRpcUnavailableError, requestGuarded } from "../rpc/client.ts";
import type { SpacePageLiveSignal } from "../spaces/livePage.ts";
import { createEnvironmentQueryAtomFamily, createEnvironmentRpcCommand } from "./runtime.ts";
import { spacesFeature } from "./spacesLibrary.ts";

const queryOptions = { idleTtlMs: 0, staleTimeMs: 0 } as const;
const keyOf = (environmentId: EnvironmentId, id: string) => JSON.stringify([environmentId, id]);

const unavailable = (environmentId: EnvironmentId, message: Marked) =>
  new EnvironmentRpcUnavailableError({ environmentId, ...translatableMessage(message) });

/**
 * Who changed a page, which sessions used it, and the writes that start or end an agent's work
 * on it. Each call waits for its capability flag. Reads refresh on the page's own live signal
 * and on this client's writes, never on other pages.
 */
export function createSpacesAgentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  options: {
    readonly capabilityAtom?: (
      environmentId: EnvironmentId,
    ) => Atom.Atom<SpaceCapability | undefined>;
    readonly pageLive: (
      environmentId: EnvironmentId,
      pageId: SpacePageId,
    ) => Atom.Atom<SpacePageLiveSignal>;
  },
) {
  const capabilityOf = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) =>
    options.capabilityAtom ? registry.get(options.capabilityAtom(environmentId)) : undefined;
  const localBump = Atom.family((_key: string) => Atom.make(0));
  const liveTrigger = Atom.family((key: string) => {
    const [environmentId, pageId] = JSON.parse(key) as [EnvironmentId, SpacePageId];
    return Atom.make((get) => {
      const live = get(options.pageLive(environmentId, pageId));
      return live.changeSeq + live.resyncSeq + get(localBump(key));
    });
  });
  const sessionsTrigger = (environmentId: EnvironmentId, input: SpacePageSessionsInput) =>
    "pageId" in input
      ? liveTrigger(keyOf(environmentId, input.pageId))
      : localBump(keyOf(environmentId, input.threadId));

  return {
    pageRevisions: createEnvironmentQueryAtomFamily(runtime, {
      ...queryOptions,
      label: "environment-data:spaces:pageRevisions",
      refreshTrigger: ({
        environmentId,
        input,
      }: {
        environmentId: EnvironmentId;
        input: SpacePageRevisionsInput;
      }) => liveTrigger(keyOf(environmentId, input.pageId)),
      execute: Effect.fn("SpacesAgent.pageRevisions")(function* (input: SpacePageRevisionsInput) {
        const registry = yield* AtomRegistry.AtomRegistry;
        if (!spacesFeature(capabilityOf(registry, input.environmentId), "revisionActors"))
          return yield* new SpacesUnavailableError({ stage: "settings" });
        return yield* requestGuarded(WS_METHODS.spacesPagesRevisions, input);
      }),
    }),
    pageSessions: createEnvironmentQueryAtomFamily(runtime, {
      ...queryOptions,
      label: "environment-data:spaces:pageSessions",
      refreshTrigger: ({
        environmentId,
        input,
      }: {
        environmentId: EnvironmentId;
        input: SpacePageSessionsInput;
      }) => sessionsTrigger(environmentId, input),
      execute: Effect.fn("SpacesAgent.pageSessions")(function* (input: SpacePageSessionsInput) {
        const registry = yield* AtomRegistry.AtomRegistry;
        if (!spacesFeature(capabilityOf(registry, input.environmentId), "pageSessions"))
          return yield* new SpacesUnavailableError({ stage: "settings" });
        return yield* requestGuarded(WS_METHODS.spacesPageSessionsList, input);
      }),
    }),
    askAgent: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:spaces:ask-agent",
      tag: WS_METHODS.spacesAgentAsk,
      execute: (input, registry, environmentId) =>
        Effect.suspend(() =>
          spacesFeature(capabilityOf(registry, environmentId), "agentAsk")
            ? requestGuarded(WS_METHODS.spacesAgentAsk, input)
            : Effect.fail(
                unavailable(environmentId, msg("This server can't ask agents about pages.")),
              ),
        ),
      onSuccess: (target, registry, result) =>
        Effect.sync(() => {
          for (const id of [target.input.pageId, result.threadId])
            registry.update(localBump(keyOf(target.environmentId, id)), (count) => count + 1);
        }),
    }),
    appendBlocks: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:spaces:append-blocks",
      tag: WS_METHODS.spacesBlocksAppend,
      execute: (input, registry, environmentId) =>
        Effect.suspend(() =>
          spacesFeature(capabilityOf(registry, environmentId), "appendBlocks")
            ? requestGuarded(WS_METHODS.spacesBlocksAppend, input)
            : Effect.fail(
                unavailable(environmentId, msg("This server can't add blocks to a page.")),
              ),
        ),
    }),
  };
}
