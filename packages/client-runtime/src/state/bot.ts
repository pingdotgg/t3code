import type { EnvironmentId, ServerConfig, ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { type EnvironmentCatalogState, enabledEnvironmentIds } from "./connections.ts";

export interface BotTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

/** The chosen environment's bot, else the primary environment's, else the first known one's. */
export function resolveBotTarget(input: {
  readonly chosenEnvironmentId: EnvironmentId | null;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly botOf: (environmentId: EnvironmentId) => ServerConfig["bot"];
}): BotTarget | null {
  const candidates = [
    input.chosenEnvironmentId,
    input.primaryEnvironmentId,
    ...input.environmentIds,
  ];
  for (const environmentId of candidates) {
    if (environmentId === null || !input.environmentIds.includes(environmentId)) continue;
    const bot = input.botOf(environmentId);
    if (bot !== undefined) return { environmentId, threadId: bot.threadId };
  }
  return null;
}

/** Which machine's bot this device shows, following the `botEnvironmentId` client setting. */
export function createBotTargetAtom(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly serverConfigValueAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<Pick<ServerConfig, "bot"> | null>;
  readonly botEnvironmentIdAtom: Atom.Atom<EnvironmentId | null>;
}) {
  let previous: BotTarget | null = null;
  return Atom.make((get) => {
    const catalog = get(input.catalogValueAtom);
    let primaryEnvironmentId: EnvironmentId | null = null;
    for (const [environmentId, entry] of catalog.entries) {
      if (entry.target._tag === "PrimaryConnectionTarget") primaryEnvironmentId = environmentId;
    }
    const next = resolveBotTarget({
      chosenEnvironmentId: get(input.botEnvironmentIdAtom),
      primaryEnvironmentId,
      environmentIds: [...enabledEnvironmentIds(catalog)],
      botOf: (environmentId) => get(input.serverConfigValueAtom(environmentId))?.bot,
    });
    if (next?.environmentId !== previous?.environmentId || next?.threadId !== previous?.threadId) {
      previous = next;
    }
    return previous;
  }).pipe(Atom.withLabel("environment-bot-target"));
}
