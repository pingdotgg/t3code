import {
  createCanShareSnapshotAtom,
  createSharedThreadAtoms,
} from "@t3tools/client-runtime/state/cabricodeSharedThreads";
import * as Atom from "effect/reactivity/Atom";

import * as Runtime from "../../lib/runtime";
import { environmentServerConfigsAtom } from "../../state/server";
import { environmentSession } from "../../state/session";
import { configuredHostedAppUrl, resolveCloudPublicConfig } from "./publicConfig";

const options = {
  label: "mobile:cabricode",
  relayUrl: () => resolveCloudPublicConfig().relay.url ?? "",
};

export const {
  organizationsAtom: sharingOrganizationsAtom,
  snapshotsAtom: sharedSnapshotsAtom,
  publish: publishSharedThread,
  revoke: revokeSharedThread,
} = createSharedThreadAtoms(Atom.runtime(Runtime.layer), options);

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
  new URL(`/shared/${encodeURIComponent(id)}`, configuredHostedAppUrl() ?? "").toString();
