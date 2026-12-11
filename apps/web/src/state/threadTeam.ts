import type { EnvironmentId, ThreadTeam } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { environmentPresentations } from "./presentation";

/** Whether `environmentId` keeps thread teams; older servers would drop one. */
export const canUseThreadTeamAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(environmentPresentations.serverConfigsAtom).get(environmentId)?.environment.capabilities
        .threadTeam === true,
  ).pipe(Atom.withLabel(`thread-team:available:${environmentId}`)),
);

const EMPTY_TEAM: ThreadTeam = [];

// Kept per route, like the multiple-model selections, so the team a new thread will start with
// survives ChatView remounting. A sent draft's thread reads its team from the server instead.
export const draftTeamAtom = Atom.family((_routeKey: string) =>
  Atom.make<ThreadTeam>(EMPTY_TEAM).pipe(Atom.keepAlive),
);
