import { preloadWrapped } from "@t3tools/client-runtime/state/wrapped-preload";

import { appAtomRegistry } from "./registry.ts";
import { environmentPresentations } from "./environments.ts";
import { environmentSession, serverEnvironment } from "./server.ts";

export const wrappedSources = {
  presentationsAtom: environmentPresentations.presentationsAtom,
  sessionStateAtom: environmentSession.sessionStateAtom,
  server: serverEnvironment,
};

export const startWrappedPreload = () =>
  preloadWrapped(appAtomRegistry, { ...wrappedSources, olderServers: false });
