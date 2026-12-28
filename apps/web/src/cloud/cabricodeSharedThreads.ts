import {
  createCanShareSnapshotAtom,
  createSharedThreadAtoms,
  fetchSharedThreadSnapshot,
} from "@t3tools/client-runtime/state/cabricodeSharedThreads";
import { managedRelaySessionAtom, ManagedRelaySessionError } from "@t3tools/client-runtime/relay";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as Atom from "effect/reactivity/Atom";

import { runtime } from "../lib/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "../state/presentation";
import { environmentSession } from "../state/session";
import { cabricodeAuthStore, loadCabriCodeAuthClient } from "./cabricodeAuth";
import { hasCloudPublicConfig, resolveCloudPublicConfig } from "./publicConfig";

const cloudHttpAtomRuntime = Atom.runtime(
  Layer.effect(
    HttpClient.HttpClient,
    runtime.contextEffect.pipe(
      Effect.map((context) => Context.get(context, HttpClient.HttpClient)),
    ),
  ),
);

const relayUrl = () => resolveCloudPublicConfig().relayUrl ?? "";

const sharing = createSharedThreadAtoms(cloudHttpAtomRuntime, { label: "cabricode", relayUrl });
export const sharedSnapshotsAtom = sharing.snapshotsAtom;
export const publishSharedThread = sharing.publish;
export const revokeSharedThread = sharing.revoke;

/** The desktop app has no Better Auth client, so there the user names the organization. */
const readActiveOrgId = Effect.promise(async () => {
  if (window.desktopBridge) return null;
  const client = await loadCabriCodeAuthClient();
  const { data } = await client.getSession();
  return data?.session.activeOrganizationId ?? null;
});

/** The user's organizations, and the one to share with unless they pick another. */
export const sharingOrganizationsAtom = cloudHttpAtomRuntime
  .atom((get) =>
    Effect.all([sharing.loadOrganizations(get(managedRelaySessionAtom)), readActiveOrgId], {
      concurrency: 2,
    }).pipe(
      Effect.map(([orgs, activeId]) => {
        const preferred =
          orgs.find((org) => org.id === activeId) ?? (orgs.length === 1 ? orgs[0] : undefined);
        return { orgs, defaultOrgId: preferred?.id ?? null };
      }),
    ),
  )
  .pipe(Atom.withLabel("cabricode:sharing-organizations"));

/** The secret of a link, which travels in the fragment so that no server ever logs it. */
export const readSharedThreadToken = (hash: string) => /cabshare_[\w-]+/.exec(hash)?.[0] ?? null;

/** One shared copy. The label leaves out the fragment, which holds the link's secret. */
export const sharedThreadAtom = Atom.family(
  ({ snapshotId, hash }: { readonly snapshotId: string; readonly hash: string }) =>
    cloudHttpAtomRuntime
      .atom(
        Effect.gen(function* () {
          const credential =
            readSharedThreadToken(hash) ??
            (yield* Effect.tryPromise({
              try: cabricodeAuthStore.getJwt,
              catch: (cause) =>
                new ManagedRelaySessionError({ message: "Could not read the session.", cause }),
            }));
          return yield* fetchSharedThreadSnapshot({
            relayUrl: relayUrl(),
            snapshotId,
            credential,
          });
        }),
      )
      .pipe(Atom.withLabel(`cabricode:shared-thread:${snapshotId}`)),
);

const canShareSnapshotAtom = createCanShareSnapshotAtom({
  label: "cabricode",
  relayUrl: () => (hasCloudPublicConfig() ? relayUrl() : ""),
  serverConfigsAtom: environmentPresentations.serverConfigsAtom,
  sessionStateValueAtom: environmentSession.sessionStateValueAtom,
});
export const canShareSnapshot = (environmentId: EnvironmentId): boolean =>
  appAtomRegistry.get(canShareSnapshotAtom(environmentId));
