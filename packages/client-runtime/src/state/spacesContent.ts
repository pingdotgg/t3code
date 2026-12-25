import { msg } from "gt-i18n";
import type { Marked } from "../errors/translatable.ts";
import { WS_METHODS } from "@t2code/contracts/rpc";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import {
  SpacesUnavailableError,
  type SpaceCapability,
  type SpacePageBacklinksInput,
  type SpacePageId,
  type SpacePageRevisionDiffInput,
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
const keyOf = (environmentId: EnvironmentId, pageId: SpacePageId) =>
  JSON.stringify([environmentId, pageId]);

const unavailable = (environmentId: EnvironmentId, message: Marked) =>
  new EnvironmentRpcUnavailableError({ environmentId, ...translatableMessage(message) });

/**
 * Backlinks, version comparison and restore, and bookmark previews. Each call waits for its
 * capability flag. Page reads refresh on that page's own live signal and on this client's restore,
 * never on other pages: links added elsewhere show up the next time the page opens.
 */
export function createSpacesContentAtoms<R, E>(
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
  const triggers = Atom.family((key: string) => {
    const [environmentId, pageId] = JSON.parse(key) as [EnvironmentId, SpacePageId];
    return Atom.make((get) => {
      const live = get(options.pageLive(environmentId, pageId));
      return live.changeSeq + live.resyncSeq + get(localBump(key));
    });
  });
  const triggerOf = (environmentId: EnvironmentId, pageId: SpacePageId) =>
    triggers(keyOf(environmentId, pageId));

  return {
    pageBacklinks: createEnvironmentQueryAtomFamily(runtime, {
      ...queryOptions,
      label: "environment-data:spaces:pageBacklinks",
      refreshTrigger: ({
        environmentId,
        input,
      }: {
        environmentId: EnvironmentId;
        input: SpacePageBacklinksInput;
      }) => triggerOf(environmentId, input.pageId),
      execute: Effect.fn("SpacesContent.pageBacklinks")(function* (input: SpacePageBacklinksInput) {
        const registry = yield* AtomRegistry.AtomRegistry;
        if (!spacesFeature(capabilityOf(registry, input.environmentId), "backlinks"))
          return yield* new SpacesUnavailableError({ stage: "settings" });
        return yield* requestGuarded(WS_METHODS.spacesPagesBacklinks, input);
      }),
    }),
    pageRevisionDiff: createEnvironmentQueryAtomFamily(runtime, {
      ...queryOptions,
      label: "environment-data:spaces:pageRevisionDiff",
      refreshTrigger: ({
        environmentId,
        input,
      }: {
        environmentId: EnvironmentId;
        input: SpacePageRevisionDiffInput;
      }) => triggerOf(environmentId, input.pageId),
      execute: Effect.fn("SpacesContent.pageRevisionDiff")(function* (
        input: SpacePageRevisionDiffInput,
      ) {
        const registry = yield* AtomRegistry.AtomRegistry;
        if (!spacesFeature(capabilityOf(registry, input.environmentId), "pageHistory"))
          return yield* new SpacesUnavailableError({ stage: "settings" });
        return yield* requestGuarded(WS_METHODS.spacesPagesRevisionDiff, input);
      }),
    }),
    restorePageRevision: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:spaces:restore-page-revision",
      tag: WS_METHODS.spacesPagesRestoreRevision,
      execute: (input, registry, environmentId) =>
        Effect.suspend(() => {
          const capability = capabilityOf(registry, environmentId);
          if (!spacesFeature(capability, "pageHistory"))
            return Effect.fail(
              unavailable(environmentId, msg("This server can't restore earlier versions.")),
            );
          const partial = input.throughRevision !== undefined || input.blockIds !== undefined;
          return partial && !spacesFeature(capability, "agentReview")
            ? Effect.fail(
                unavailable(environmentId, msg("This server can't review agent changes.")),
              )
            : requestGuarded(WS_METHODS.spacesPagesRestoreRevision, input);
        }),
      onSuccess: (target, registry) =>
        Effect.sync(() =>
          registry.update(
            localBump(keyOf(target.environmentId, target.input.pageId)),
            (count) => count + 1,
          ),
        ),
    }),
    previewBookmark: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:spaces:preview-bookmark",
      tag: WS_METHODS.spacesBookmarksPreview,
      execute: (input, registry, environmentId) =>
        Effect.suspend(() =>
          spacesFeature(capabilityOf(registry, environmentId), "bookmarks")
            ? requestGuarded(WS_METHODS.spacesBookmarksPreview, input)
            : Effect.fail(unavailable(environmentId, msg("This server can't preview bookmarks."))),
        ),
    }),
  };
}
