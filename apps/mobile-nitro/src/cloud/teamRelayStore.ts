import {
  TeamRelayAccountJson,
  type TeamRelayAccount,
} from "@t3tools/client-runtime/team-relay-account";
import * as Atom from "effect/reactivity/Atom";
import * as Schema from "effect/Schema";

import { t3Platform } from "../platform/native.ts";
import { appAtomRegistry } from "../state/registry.ts";

const TEAM_RELAY_ACCOUNT_STORAGE_KEY = "t3code.teamRelay.account.v1";
const DATA_OWNER_STORAGE_KEY = "t3code.teamRelay.data-owner.v1";

const decodeStoredAccount = Schema.decodeUnknownSync(TeamRelayAccountJson);
const encodeStoredAccount = Schema.encodeSync(TeamRelayAccountJson);

export const teamRelayAccountAtom = Atom.make<TeamRelayAccount | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:team-relay-account"),
);

export function getTeamRelayAccount(): TeamRelayAccount | null {
  return appAtomRegistry.get(teamRelayAccountAtom);
}

export function setTeamRelayAccountState(account: TeamRelayAccount | null): void {
  appAtomRegistry.set(teamRelayAccountAtom, account);
}

export function loadStoredTeamRelayAccount(): TeamRelayAccount | null {
  const raw = t3Platform().getSecureItem(TEAM_RELAY_ACCOUNT_STORAGE_KEY);
  if (!raw) return null;
  try {
    return decodeStoredAccount(raw);
  } catch {
    return null;
  }
}

export function saveStoredTeamRelayAccount(account: TeamRelayAccount): void {
  t3Platform().setSecureItem(TEAM_RELAY_ACCOUNT_STORAGE_KEY, encodeStoredAccount(account));
}

export function deleteStoredTeamRelayAccount(): void {
  t3Platform().removeSecureItem(TEAM_RELAY_ACCOUNT_STORAGE_KEY);
}

/** The person whose computers, threads and messages are on this phone, signed in or not. */
export function loadTeamRelayDataOwner(): string | null {
  return t3Platform().getSecureItem(DATA_OWNER_STORAGE_KEY) || null;
}

export function saveTeamRelayDataOwner(personId: string | null): void {
  if (personId === null) t3Platform().removeSecureItem(DATA_OWNER_STORAGE_KEY);
  else t3Platform().setSecureItem(DATA_OWNER_STORAGE_KEY, personId);
}

type InactiveHandler = (account: TeamRelayAccount) => void;
let inactiveHandler: InactiveHandler | null = null;

export function registerTeamRelayInactiveHandler(handler: InactiveHandler): void {
  inactiveHandler = handler;
}

export function notifyTeamRelayKeyInactive(account: TeamRelayAccount): void {
  inactiveHandler?.(account);
}
