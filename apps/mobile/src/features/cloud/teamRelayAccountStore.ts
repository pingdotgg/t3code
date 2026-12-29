import {
  TeamRelayAccountJson,
  type TeamRelayAccount,
} from "@t3tools/client-runtime/team-relay-account";
import * as Atom from "effect/reactivity/Atom";
import * as Schema from "effect/Schema";
import * as SecureStore from "expo-secure-store";

import { appAtomRegistry } from "../../state/atom-registry";

const TEAM_RELAY_ACCOUNT_STORAGE_KEY = "t3code.teamRelay.account.v1";
const DATA_OWNER_STORAGE_KEY = "t3code.teamRelay.data-owner.v1";

const decodeStoredAccount = Schema.decodeUnknownSync(TeamRelayAccountJson);
const encodeStoredAccount = Schema.encodeSync(TeamRelayAccountJson);

const secureStoreOptions = (): SecureStore.SecureStoreOptions => ({
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
});

/** The signed-in TruSphere / Team Relay account on this phone, or null when signed out. */
export const teamRelayAccountAtom = Atom.make<TeamRelayAccount | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:team-relay-account"),
);

/** False until startup has checked secure storage for a saved Team Relay account. */
export const teamRelayAccountLoadedAtom = Atom.make(false).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:team-relay-account-loaded"),
);

export function getTeamRelayAccount(): TeamRelayAccount | null {
  return appAtomRegistry.get(teamRelayAccountAtom);
}

export function setTeamRelayAccountState(account: TeamRelayAccount | null): void {
  appAtomRegistry.set(teamRelayAccountAtom, account);
}

export function setTeamRelayAccountLoaded(loaded: boolean): void {
  appAtomRegistry.set(teamRelayAccountLoadedAtom, loaded);
}

export async function loadStoredTeamRelayAccount(): Promise<TeamRelayAccount | null> {
  const raw = await SecureStore.getItemAsync(TEAM_RELAY_ACCOUNT_STORAGE_KEY, secureStoreOptions());
  if (!raw) return null;
  try {
    return decodeStoredAccount(raw);
  } catch {
    return null;
  }
}

export async function saveStoredTeamRelayAccount(account: TeamRelayAccount): Promise<void> {
  await SecureStore.setItemAsync(
    TEAM_RELAY_ACCOUNT_STORAGE_KEY,
    encodeStoredAccount(account),
    secureStoreOptions(),
  );
}

export async function deleteStoredTeamRelayAccount(): Promise<void> {
  await SecureStore.deleteItemAsync(TEAM_RELAY_ACCOUNT_STORAGE_KEY, secureStoreOptions());
}

/** The person whose computers, threads and messages are on this phone, signed in or not. */
export async function loadTeamRelayDataOwner(): Promise<string | null> {
  return (await SecureStore.getItemAsync(DATA_OWNER_STORAGE_KEY, secureStoreOptions())) || null;
}

export async function saveTeamRelayDataOwner(personId: string | null): Promise<void> {
  if (personId === null) {
    await SecureStore.deleteItemAsync(DATA_OWNER_STORAGE_KEY, secureStoreOptions());
  } else {
    await SecureStore.setItemAsync(DATA_OWNER_STORAGE_KEY, personId, secureStoreOptions());
  }
}

type InactiveHandler = (account: TeamRelayAccount) => void;
let inactiveHandler: InactiveHandler | null = null;

export function registerTeamRelayInactiveHandler(handler: InactiveHandler): void {
  inactiveHandler = handler;
}

export function notifyTeamRelayKeyInactive(account: TeamRelayAccount): void {
  inactiveHandler?.(account);
}
