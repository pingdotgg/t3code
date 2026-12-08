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

/** The bot T3 opens to at launch when no thread was asked for. */
const FORK_LAUNCH_BOT_ID = "chief-of-staff";

/** The launch bot's thread, preferring the primary environment's. */
export function forkLaunchBotThread<
  T extends { readonly environmentId: EnvironmentId; readonly botId: string | null },
>(threads: ReadonlyArray<T>, primaryEnvironmentId: EnvironmentId | null): T | null {
  const own = threads.filter((thread) => thread.botId === FORK_LAUNCH_BOT_ID);
  return own.find((thread) => thread.environmentId === primaryEnvironmentId) ?? own[0] ?? null;
}

export type ForkLaunchBotPhase = "pending" | "opening" | "done";

/**
 * Open the chief thread, give up, or keep waiting. An empty catalog still reports shells
 * bootstrapped, because there is no environment left to wait on. That is not a settled list.
 */
export function decideForkLaunchBot(input: {
  readonly phase: ForkLaunchBotPhase;
  readonly bootstrapped: boolean;
  readonly catalogSettled: boolean;
  readonly hasTarget: boolean;
}): ForkLaunchBotPhase {
  if (input.phase !== "pending" || !input.bootstrapped || !input.catalogSettled) return input.phase;
  return input.hasTarget ? "opening" : "done";
}

/** Hold the index draft while this launch might still open the chief thread. */
export function forkLaunchBotHold(input: {
  readonly phase: ForkLaunchBotPhase;
  readonly bootstrapped: boolean;
  readonly catalogSettled: boolean;
  readonly hasTarget: boolean;
}): boolean {
  if (input.phase !== "pending") return input.phase === "opening";
  if (!input.bootstrapped || !input.catalogSettled) return true;
  return input.hasTarget;
}
