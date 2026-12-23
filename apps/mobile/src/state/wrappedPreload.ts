import { preloadWrapped } from "@t3tools/client-runtime/state/wrapped-preload";

import { appAtomRegistry } from "./atom-registry";
import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";
import { environmentSession } from "./session";

export const wrappedSources = {
  presentationsAtom: environmentPresentations.presentationsAtom,
  sessionStateAtom: environmentSession.sessionStateAtom,
  server: serverEnvironment,
};

export const startWrappedPreload = () =>
  preloadWrapped(appAtomRegistry, { ...wrappedSources, olderServers: false });
