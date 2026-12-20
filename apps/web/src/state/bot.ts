import { createBotTargetAtom } from "@t3tools/client-runtime/state/bot";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { getClientSettings, subscribeClientSettings } from "../hooks/useSettings";
import { botSync } from "./botSync";
import { serverEnvironment } from "./server";

const botEnvironmentIdAtom = Atom.make((get) => {
  get.addFinalizer(
    subscribeClientSettings(() => get.setSelf(getClientSettings().botEnvironmentId)),
  );
  return getClientSettings().botEnvironmentId;
}).pipe(Atom.withLabel("web-bot-environment-id"));

/** The bot this device shows: its machine and thread, or null when no machine offers one. */
export const botTargetAtom = createBotTargetAtom({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  serverConfigValueAtom: serverEnvironment.configValueAtom,
  botEnvironmentIdAtom,
  connectionStateAtom: environmentCatalog.stateAtom,
  botSyncStatusValueAtom: botSync.statusValueAtom,
});

/** The folder a machine's bot works in, or null while it offers no bot. */
export const botWorkspaceRootAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) => get(serverEnvironment.configValueAtom(environmentId))?.bot?.workspaceRoot ?? null,
  ).pipe(Atom.withLabel(`web-bot-workspace-root:${environmentId}`)),
);

/** Every machine that offers a bot, for choosing which one this device shows. */
export const botEnvironmentIdsAtom = Atom.make((get): ReadonlyArray<EnvironmentId> => {
  const next = [...enabledEnvironmentIds(get(environmentCatalog.catalogValueAtom))].filter(
    (environmentId) => get(serverEnvironment.configValueAtom(environmentId))?.bot !== undefined,
  );
  const previous = Option.getOrNull(get.self<ReadonlyArray<EnvironmentId>>());
  return previous !== null &&
    previous.length === next.length &&
    previous.every((environmentId, index) => environmentId === next[index])
    ? previous
    : next;
}).pipe(Atom.withLabel("web-bot-environment-ids"));
