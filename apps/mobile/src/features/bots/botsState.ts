import { useAtomValue } from "@effect/atom-react";
import { createBotDirectory, createBotsEnvironmentAtoms } from "@t3tools/client-runtime/state/bots";
import { messagingEnvironmentIdAtom, teamRelayEnvironment } from "../messaging/messagingState";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../../connection/runtime";
import { connectedEnvironmentIdsAtom } from "../../state/presentation";

export const botsEnvironment = createBotsEnvironmentAtoms(connectionAtomRuntime);

export const botDirectoryAtom = createBotDirectory(
  connectedEnvironmentIdsAtom,
  messagingEnvironmentIdAtom,
  botsEnvironment,
  teamRelayEnvironment,
);
export const hasBotsAccessAtom = Atom.map(
  botDirectoryAtom,
  (directory) => !directory.groups("").empty,
).pipe(Atom.keepAlive);

export function useHasBotsAccess(): boolean {
  return useAtomValue(hasBotsAccessAtom);
}
