import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { environmentCatalog } from "./environments.ts";
import { workspaceConnections } from "./threadList.ts";

/** Every enabled environment, as apps/mobile's new task offers; an offline one queues the thread. */
export const newChatTargetsAtom = Atom.make((get) => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  const targets = get(workspaceConnections.environmentsAtom).flatMap((environment) =>
    environment.isEnabled
      ? [
          {
            environmentId: environment.environmentId,
            label: environment.environmentLabel,
            connected: environment.connectionState === "connected",
            pinned: environment.isPinned,
          },
        ]
      : [],
  );
  const targetById = new Map(targets.map((entry) => [entry.environmentId, entry]));
  const defaultTargets = [...catalog.entries.keys()].flatMap((id) => {
    const entry = targetById.get(id);
    return entry !== undefined ? [entry] : [];
  });
  const fallback = defaultTargets.find((entry) => entry.connected) ?? defaultTargets[0] ?? null;
  return {
    targets,
    resolve: (environmentId: EnvironmentId | null) =>
      (environmentId === null ? undefined : targetById.get(environmentId)) ?? fallback,
  };
}).pipe(Atom.withLabel("nitro:new-chat-targets"));
