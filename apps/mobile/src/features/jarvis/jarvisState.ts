import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import { WS_METHODS } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { environmentCatalog } from "../../connection/catalog";
import { connectionAtomRuntime } from "../../connection/runtime";
import { primaryJarvisEnvironmentId } from "./jarvisEntry.logic";

export const jarvisPrimaryEnvironmentIdAtom = environmentCatalog.catalogValueAtom.pipe(
  Atom.map((catalog) => primaryJarvisEnvironmentId(catalog.entries)),
);

export const jarvisTodayAtomFamily = createEnvironmentRpcSubscriptionAtomFamily(
  connectionAtomRuntime,
  { label: "mobile:jarvis-today", tag: WS_METHODS.jarvisSubscribeToday },
);

export const startJarvisToday = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "mobile:start-jarvis-today",
  tag: WS_METHODS.jarvisStartToday,
});

export const jarvisThreadCardsAtomFamily = createEnvironmentRpcSubscriptionAtomFamily(
  connectionAtomRuntime,
  { label: "mobile:jarvis-thread-cards", tag: WS_METHODS.pluginCardsSubscribeThread },
);
