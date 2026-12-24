import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "../../rpc/atomRegistry";

export interface PendingChatProviderSignIn {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: ProviderInstanceId;
  readonly providerName: string;
  readonly queuedPrompt: boolean;
}

const EMPTY_PENDING_SIGN_INS: ReadonlyMap<string, PendingChatProviderSignIn> = new Map();

const pendingChatProviderSignInsAtom = Atom.make<ReadonlyMap<string, PendingChatProviderSignIn>>(
  EMPTY_PENDING_SIGN_INS,
).pipe(Atom.keepAlive, Atom.withLabel("provider:pending-chat-sign-ins"));

export function setPendingChatProviderSignIn(
  ownerKey: string,
  entry: PendingChatProviderSignIn | null,
): void {
  const states = appAtomRegistry.get(pendingChatProviderSignInsAtom);
  const currentMap = states instanceof Map ? states : EMPTY_PENDING_SIGN_INS;
  const previous = currentMap.get(ownerKey) ?? null;
  if (entry === null && previous === null) return;
  if (
    entry !== null &&
    previous !== null &&
    previous.environmentId === entry.environmentId &&
    previous.environmentLabel === entry.environmentLabel &&
    previous.instanceId === entry.instanceId &&
    previous.providerName === entry.providerName &&
    previous.queuedPrompt === entry.queuedPrompt
  ) {
    return;
  }

  const nextMap = new Map(currentMap);
  if (entry === null) {
    nextMap.delete(ownerKey);
  } else {
    nextMap.set(ownerKey, entry);
  }
  appAtomRegistry.set(pendingChatProviderSignInsAtom, nextMap);
}

export function usePendingChatProviderSignIns(): ReadonlyMap<string, PendingChatProviderSignIn> {
  return useAtomValue(pendingChatProviderSignInsAtom);
}
