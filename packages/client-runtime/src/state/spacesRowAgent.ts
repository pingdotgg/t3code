import { msg } from "gt-i18n";
import { WS_METHODS } from "@t2code/contracts/rpc";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import {
  SpacesUnavailableError,
  type SpaceCapability,
  type SpaceDataSourceId,
  type SpaceRowAgentRunsInput,
} from "@t2code/contracts/spaces";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { translatableMessage } from "../errors/translatable.ts";
import { EnvironmentRpcUnavailableError, requestGuarded } from "../rpc/client.ts";
import { createEnvironmentQueryAtomFamily, createEnvironmentRpcCommand } from "./runtime.ts";
import { spacesFeature } from "./spacesLibrary.ts";

const keyOf = (environmentId: EnvironmentId, dataSourceId: SpaceDataSourceId) =>
  JSON.stringify([environmentId, dataSourceId]);

/**
 * The latest agent run per row and button, and the write that starts one. Both wait for the
 * `databaseAgentButtons` flag. The list refreshes with its data source and after this client's run.
 */
export function createSpacesRowAgentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  options: {
    readonly capabilityAtom?: (
      environmentId: EnvironmentId,
    ) => Atom.Atom<SpaceCapability | undefined>;
    readonly dataSourceLive: (
      environmentId: EnvironmentId,
      dataSourceId: SpaceDataSourceId,
    ) => Atom.Atom<number>;
  },
) {
  const capabilityOf = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) =>
    options.capabilityAtom ? registry.get(options.capabilityAtom(environmentId)) : undefined;
  const localBump = Atom.family((_key: string) => Atom.make(0));
  const trigger = Atom.family((key: string) => {
    const [environmentId, dataSourceId] = JSON.parse(key) as [EnvironmentId, SpaceDataSourceId];
    return Atom.make(
      (get) => get(options.dataSourceLive(environmentId, dataSourceId)) + get(localBump(key)),
    );
  });

  return {
    rowAgentRuns: createEnvironmentQueryAtomFamily(runtime, {
      idleTtlMs: 0,
      staleTimeMs: 0,
      label: "environment-data:spaces:rowAgentRuns",
      refreshTrigger: ({
        environmentId,
        input,
      }: {
        environmentId: EnvironmentId;
        input: SpaceRowAgentRunsInput;
      }) => trigger(keyOf(environmentId, input.dataSourceId)),
      execute: Effect.fn("SpacesRowAgent.rowAgentRuns")(function* (input: SpaceRowAgentRunsInput) {
        const registry = yield* AtomRegistry.AtomRegistry;
        if (!spacesFeature(capabilityOf(registry, input.environmentId), "databaseAgentButtons"))
          return yield* new SpacesUnavailableError({ stage: "settings" });
        return yield* requestGuarded(WS_METHODS.spacesDatabasesRowsAgentRuns, input);
      }),
    }),
    runRowAgent: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:spaces:run-row-agent",
      tag: WS_METHODS.spacesAgentRunRow,
      execute: (input, registry, environmentId) =>
        Effect.suspend(() =>
          spacesFeature(capabilityOf(registry, environmentId), "databaseAgentButtons")
            ? requestGuarded(WS_METHODS.spacesAgentRunRow, input)
            : Effect.fail(
                new EnvironmentRpcUnavailableError({
                  environmentId,
                  ...translatableMessage(msg("This server can't run agents on rows.")),
                }),
              ),
        ),
      onSuccess: (target, registry) =>
        Effect.sync(() =>
          registry.update(
            localBump(keyOf(target.environmentId, target.input.dataSourceId)),
            (count) => count + 1,
          ),
        ),
    }),
  };
}
