/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { brandProviderInstanceEntries, deriveProviderInstanceEntries } from "~/providerInstances";
import { serverEnvironment } from "~/state/server";
import type { Artifact } from "./kinds";

const namesAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): ReadonlyMap<string, string> => {
    const entries = deriveProviderInstanceEntries(
      get(serverEnvironment.providersValueAtom(environmentId)) ?? [],
    );
    const settings = get(serverEnvironment.settingsValueAtom(environmentId));
    const branded = settings ? brandProviderInstanceEntries(entries, settings) : entries;
    return new Map(branded.map((entry) => [entry.instanceId, entry.displayName]));
  }),
);

/** Who made it: "You", the agent by the name T3 Code gives it, or just "Agent". */
export function useMakerName(environmentId: EnvironmentId, { madeBy }: Pick<Artifact, "madeBy">) {
  const instanceId = madeBy.type === "agent" ? madeBy.providerInstanceId : null;
  const name = useAtomValue(namesAtom(environmentId), (names) =>
    instanceId === null ? undefined : names.get(instanceId),
  );
  return madeBy.type === "person" ? "You" : (name ?? "Agent");
}
