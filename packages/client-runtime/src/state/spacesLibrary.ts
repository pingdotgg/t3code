import { msg } from "gt-i18n";
import { WS_METHODS } from "@t2code/contracts/rpc";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { SpaceFormLinkGetInput } from "@t2code/contracts/spaceFormLink";
import {
  SpacesUnavailableError,
  type SpaceAllPagesInput,
  type SpaceCapability,
  type SpaceSearchInput,
  type SpaceTemplateListInput,
} from "@t2code/contracts/spaces";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import { translatableMessage } from "../errors/translatable.ts";
import {
  EnvironmentRpcUnavailableError,
  request,
  requestGuarded,
  type EnvironmentRpcInput,
} from "../rpc/client.ts";
import { createEnvironmentQueryAtomFamily, createEnvironmentRpcCommand } from "./runtime.ts";

type SpacesFeature = keyof NonNullable<SpaceCapability["features"]>;

/** True when the environment's server advertises the capability flag; older servers decode strictly. */
export const spacesFeature = (capability: SpaceCapability | undefined, feature: SpacesFeature) =>
  capability?.version === 2 && capability.features?.[feature] === true;

const unavailable = () => new SpacesUnavailableError({ stage: "settings" });
const formLinksUnavailable = (environmentId: EnvironmentId) =>
  new EnvironmentRpcUnavailableError({
    environmentId,
    ...translatableMessage(msg("This server does not support form links.")),
  });
const queryOptions = { idleTtlMs: 0, staleTimeMs: 0 } as const;

/** What a query sends: the library keys only reach a server that knows them. */
const allPagesRequest = (
  input: SpaceAllPagesInput,
  capability: SpaceCapability | undefined,
): SpaceAllPagesInput => {
  if (spacesFeature(capability, "pageLibrary")) return input;
  const { spaceId: _spaceId, sort: _sort, ...rest } = input;
  return rest;
};

/** `prefix` only reaches a server that knows it. */
export const searchRequest = (
  input: SpaceSearchInput,
  capability: SpaceCapability | undefined,
): SpaceSearchInput => {
  if (input.prefix === undefined || spacesFeature(capability, "pageLibrary")) return input;
  const { prefix: _prefix, ...rest } = input;
  return rest;
};

/** Library, duplicate, template and form-link state; each call or key waits for its capability flag. */
export function createSpacesLibraryAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  options: {
    readonly capabilityAtom?: (
      environmentId: EnvironmentId,
    ) => Atom.Atom<SpaceCapability | undefined>;
    readonly changed: (environmentId: EnvironmentId) => Atom.Writable<number>;
    readonly libraryChanged: (environmentId: EnvironmentId) => Atom.Writable<number>;
    readonly libraryRefresh: (environmentId: EnvironmentId) => Atom.Atom<number>;
  },
) {
  const capabilityOf = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) =>
    options.capabilityAtom ? registry.get(options.capabilityAtom(environmentId)) : undefined;
  const bumpLibrary = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) => {
    registry.update(options.changed(environmentId), (count) => count + 1);
    registry.update(options.libraryChanged(environmentId), (count) => count + 1);
  };
  const formLinkKey = (environmentId: EnvironmentId, blockId: string, viewId: string) =>
    `${environmentId}:${blockId}:${viewId}`;
  const formLinkChanged = Atom.family((_key: string) => Atom.make(0));
  const bumpFormLink = (
    registry: AtomRegistry.AtomRegistry,
    target: { readonly environmentId: EnvironmentId },
    input: { readonly blockId: string; readonly viewId: string },
  ) =>
    registry.update(
      formLinkChanged(formLinkKey(target.environmentId, input.blockId, input.viewId)),
      (count) => count + 1,
    );

  return {
    duplicatePage: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:spaces:duplicate-page",
      tag: WS_METHODS.spacesPagesDuplicate,
      execute: (input, registry) =>
        Effect.suspend(() =>
          spacesFeature(capabilityOf(registry, input.environmentId), "pageDuplicate")
            ? requestGuarded(WS_METHODS.spacesPagesDuplicate, input)
            : Effect.fail(unavailable()),
        ),
      onSuccess: (target, registry, result) =>
        Effect.sync(() => {
          if (result.status === "saved") bumpLibrary(registry, target.environmentId);
        }),
    }),
    setPageTemplate: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:spaces:set-page-template",
      tag: WS_METHODS.spacesTemplatesSet,
      execute: (input, registry) =>
        Effect.suspend(() =>
          spacesFeature(capabilityOf(registry, input.environmentId), "pageDuplicate")
            ? requestGuarded(WS_METHODS.spacesTemplatesSet, input)
            : Effect.fail(unavailable()),
        ),
      onSuccess: (target, registry) =>
        Effect.sync(() => bumpLibrary(registry, target.environmentId)),
    }),
    templates: createEnvironmentQueryAtomFamily(runtime, {
      ...queryOptions,
      label: "environment-data:spaces:templates",
      refreshTrigger: ({ environmentId }: { environmentId: EnvironmentId }) =>
        options.libraryRefresh(environmentId),
      execute: Effect.fn("SpacesLibrary.templates")(function* (input: SpaceTemplateListInput) {
        const registry = yield* AtomRegistry.AtomRegistry;
        if (!spacesFeature(capabilityOf(registry, input.environmentId), "pageDuplicate"))
          return yield* unavailable();
        return yield* request(WS_METHODS.spacesTemplatesList, input);
      }),
    }),
    allPages: createEnvironmentQueryAtomFamily(runtime, {
      ...queryOptions,
      label: "environment-data:spaces:allPages",
      refreshTrigger: ({ environmentId }: { environmentId: EnvironmentId }) =>
        options.libraryRefresh(environmentId),
      execute: Effect.fn("SpacesLibrary.allPages")(function* (
        input: EnvironmentRpcInput<typeof WS_METHODS.spacesPagesListAll>,
      ) {
        const registry = yield* AtomRegistry.AtomRegistry;
        return yield* request(
          WS_METHODS.spacesPagesListAll,
          allPagesRequest(input, capabilityOf(registry, input.environmentId)),
        );
      }),
    }),
    /** The form's current link, null once stopped; refreshes after this client creates or stops it. */
    formLink: createEnvironmentQueryAtomFamily(runtime, {
      ...queryOptions,
      label: "environment-data:spaces:formLink",
      refreshTrigger: ({
        environmentId,
        input,
      }: {
        environmentId: EnvironmentId;
        input: SpaceFormLinkGetInput;
      }) => formLinkChanged(formLinkKey(environmentId, input.blockId, input.viewId)),
      execute: Effect.fn("SpacesLibrary.formLink")(function* (
        input: EnvironmentRpcInput<typeof WS_METHODS.spacesFormLinksGet>,
      ) {
        const registry = yield* AtomRegistry.AtomRegistry;
        const supervisor = yield* EnvironmentSupervisor;
        if (!spacesFeature(capabilityOf(registry, supervisor.target.environmentId), "formLinks"))
          return yield* formLinksUnavailable(supervisor.target.environmentId);
        return yield* requestGuarded(WS_METHODS.spacesFormLinksGet, input);
      }),
    }),
    createFormLink: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:spaces:create-form-link",
      tag: WS_METHODS.spacesFormLinksCreate,
      execute: (input, registry, environmentId) =>
        Effect.suspend(() =>
          spacesFeature(capabilityOf(registry, environmentId), "formLinks")
            ? requestGuarded(WS_METHODS.spacesFormLinksCreate, input)
            : Effect.fail(formLinksUnavailable(environmentId)),
        ),
      onSuccess: (target, registry) =>
        Effect.sync(() => bumpFormLink(registry, target, target.input)),
    }),
    stopFormLink: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:spaces:stop-form-link",
      tag: WS_METHODS.spacesFormLinksStop,
      execute: (input, registry, environmentId) =>
        Effect.suspend(() =>
          spacesFeature(capabilityOf(registry, environmentId), "formLinks")
            ? requestGuarded(WS_METHODS.spacesFormLinksStop, input)
            : Effect.fail(formLinksUnavailable(environmentId)),
        ),
      onSuccess: (target, registry) =>
        Effect.sync(() => bumpFormLink(registry, target, target.input)),
    }),
  };
}
