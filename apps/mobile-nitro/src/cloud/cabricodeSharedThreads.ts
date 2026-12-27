import {
  createCanShareSnapshotAtom,
  createSharedThreadAtoms,
} from "@t3tools/client-runtime/state/cabricodeSharedThreads";

import { relayAtomRuntime } from "../connection/runtime.ts";
import { environmentSession } from "../state/server.ts";
import { environmentServerConfigsAtom } from "../state/threadList.ts";
import { HOSTED_APP_URL, RELAY_URL } from "./config.ts";

const options = { label: "nitro:cabricode", relayUrl: () => RELAY_URL };

export const {
  organizationsAtom: sharingOrganizationsAtom,
  snapshotsAtom: sharedSnapshotsAtom,
  publish: publishSharedThread,
  revoke: revokeSharedThread,
} = createSharedThreadAtoms(relayAtomRuntime, options);

export const canShareSnapshotAtom = createCanShareSnapshotAtom({
  ...options,
  serverConfigsAtom: environmentServerConfigsAtom,
  sessionStateValueAtom: environmentSession.sessionStateValueAtom,
});

/**
 * The page of a snapshot, which opens in the browser: the app has no reader of its own. A link's
 * secret is never kept, so for one this is the page its organization's members read.
 */
export const sharedSnapshotUrl = (id: string) =>
  new URL(`/shared/${encodeURIComponent(id)}`, HOSTED_APP_URL).toString();
