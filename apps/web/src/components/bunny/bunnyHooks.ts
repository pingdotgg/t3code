import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BunnySnapshot } from "@t3tools/contracts/bunny";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

const NULL_BUNNY_ATOM = Atom.make<null>(null);
export const EMPTY_PROVIDERS_ATOM = Atom.make<ReadonlyArray<ServerProvider>>([]);

export interface BunnyModelOption {
  readonly key: string;
  readonly label: string;
  readonly selection: ModelSelection;
}

export function selectionKey(selection: ModelSelection | null | undefined): string {
  if (!selection) return "";
  return `${selection.instanceId}::${selection.model}`;
}

export function collectBunnyModelOptions(
  providers: ReadonlyArray<ServerProvider>,
): ReadonlyArray<BunnyModelOption> {
  const options: BunnyModelOption[] = [];
  for (const provider of providers) {
    if (!provider.enabled) continue;
    for (const model of provider.models) {
      const label = `${provider.displayName ?? provider.driver} · ${model.name || model.slug}`;
      options.push({
        key: `${provider.instanceId}::${model.slug}`,
        label,
        selection: {
          instanceId: provider.instanceId,
          model: model.slug,
        },
      });
    }
  }
  return options;
}

export function useBunnySnapshot(environmentId: EnvironmentId | null): BunnySnapshot | null {
  const result = useAtomValue(
    environmentId === null
      ? NULL_BUNNY_ATOM
      : serverEnvironment.bunnyLive({ environmentId, input: {} }),
  );
  if (environmentId === null || result === null || result === undefined) return null;
  return AsyncResult.getOrElse(
    result as AsyncResult.AsyncResult<BunnySnapshot, unknown>,
    () => null,
  );
}

export function useBunnyCommands() {
  const initialize = useAtomCommand(serverEnvironment.bunnyInitialize, {
    label: "bunny initialize",
  });
  const updateRouting = useAtomCommand(serverEnvironment.bunnyUpdateRouting, {
    label: "bunny update routing",
  });
  const upsertSpace = useAtomCommand(serverEnvironment.bunnyUpsertSpace, {
    label: "bunny upsert space",
  });
  const archiveSpace = useAtomCommand(serverEnvironment.bunnyArchiveSpace, {
    label: "bunny archive space",
  });
  const upsertWorkingState = useAtomCommand(serverEnvironment.bunnyUpsertWorkingState, {
    label: "bunny upsert working state",
  });
  const resolveWorkingState = useAtomCommand(serverEnvironment.bunnyResolveWorkingState, {
    label: "bunny resolve working state",
  });
  const decideClaim = useAtomCommand(serverEnvironment.bunnyDecideClaim, {
    label: "bunny decide claim",
  });
  const resolveInboxItem = useAtomCommand(serverEnvironment.bunnyResolveInboxItem, {
    label: "bunny resolve inbox item",
  });

  return {
    initialize,
    updateRouting,
    upsertSpace,
    archiveSpace,
    upsertWorkingState,
    resolveWorkingState,
    decideClaim,
    resolveInboxItem,
  };
}
