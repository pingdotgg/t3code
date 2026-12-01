import { createKinWaitingWatcher } from "@t3tools/client-runtime/kin/kinWaitingWatcher";
import { EnvironmentId, KinChatId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "../state/presentation";
import { kinClient } from "./kinClient";
import { deliverKinOutbox, kinOutbox } from "./kinOutbox";
import { kinWaiting } from "./kinWaiting";

const connectedAtom = Atom.family((environmentId: string) =>
  Atom.make(
    (get) =>
      get(environmentPresentations.presentationsAtom).get(EnvironmentId.make(environmentId))
        ?.connection.phase === "connected",
  ),
);

/** Sends what waits once its run ends, wherever this tab is; it watches the Chats list it holds. */
export const kinWaitingWatcher = createKinWaitingWatcher({
  store: kinWaiting,
  registry: appAtomRegistry,
  inbox: (environmentId) =>
    kinClient.inbox({ environmentId: EnvironmentId.make(environmentId), input: {} }),
  connected: connectedAtom,
  send: async (key, body) => {
    const queued = await kinOutbox.enqueue({
      environmentId: EnvironmentId.make(key.environmentId),
      chatId: KinChatId.make(key.chatId),
      body,
    });
    if (queued._tag === "queued") void deliverKinOutbox();
    return queued._tag;
  },
});
