import { type EnvironmentId, type ServerSettings, WS_METHODS } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

export function createForkBotsEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  settingsValueAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerSettings | null>,
  /** The environment's assigned bot ids, sorted and joined, so a newly written bot file is fetched. */
  botIdsKeyAtom: (environmentId: EnvironmentId) => Atom.Atom<string>,
  /** Changes whenever a bot thread reports, is archived, or is settled, so the queue refetches. */
  botReportsKeyAtom: (environmentId: EnvironmentId) => Atom.Atom<string>,
  /** Changes whenever a bot thread's open picker changes, so new pickers stream into the view. */
  botPickersKeyAtom: (environmentId: EnvironmentId) => Atom.Atom<string>,
) {
  const refreshKeyAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const directory = get(settingsValueAtom(environmentId))?.forkBotsDirectory ?? "";
      return `${directory}\n${get(botIdsKeyAtom(environmentId))}`;
    }).pipe(Atom.withLabel(`environment-data:fork-bots:refresh-key:${environmentId}`)),
  );
  return {
    list: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:fork-bots:list",
      tag: WS_METHODS.forkBotsList,
      refreshTrigger: ({ environmentId }) => refreshKeyAtom(environmentId),
    }),
    queue: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:fork-bots:queue",
      tag: WS_METHODS.forkBotQueue,
      refreshTrigger: ({ environmentId }) => botReportsKeyAtom(environmentId),
    }),
    questions: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:fork-bots:questions",
      tag: WS_METHODS.forkBotQuestions,
      refreshTrigger: ({ environmentId }) => botPickersKeyAtom(environmentId),
    }),
  };
}
