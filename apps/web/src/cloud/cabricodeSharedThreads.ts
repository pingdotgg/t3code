import {
  createCanShareSnapshotAtom,
  createSharedThreadAtoms,
  fetchSharedThreadSnapshot,
} from "@t3tools/client-runtime/state/cabricodeSharedThreads";
import { managedRelaySessionAtom, ManagedRelaySessionError } from "@t3tools/client-runtime/relay";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "../state/presentation";
import { environmentSession } from "../state/session";
import { cabricodeAccount, cloudHttpAtomRuntime, cloudRelayUrl } from "./cabricodeAccount";
import { cabricodeAuthStore } from "./cabricodeAuth";
import { hasCloudPublicConfig } from "./publicConfig";

const sharing = createSharedThreadAtoms(cloudHttpAtomRuntime, {
  label: "cabricode",
  relayUrl: cloudRelayUrl,
});
export const sharedSnapshotsAtom = sharing.snapshotsAtom;
export const publishSharedThread = sharing.publish;
export const revokeSharedThread = sharing.revoke;

/** The user's organizations, and the one to share with unless they pick another. */
export const sharingOrganizationsAtom = cloudHttpAtomRuntime
  .atom((get) =>
    Effect.all(
      [
        sharing.loadOrganizations(get(managedRelaySessionAtom)),
        // Only a preselection: without it the user names the organization.
        get.result(cabricodeAccount.activeOrgAtom).pipe(
          Effect.map(({ activeOrganizationId }) => activeOrganizationId),
          Effect.orElseSucceed(() => null),
        ),
      ],
      { concurrency: 2 },
    ).pipe(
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
            relayUrl: cloudRelayUrl(),
            snapshotId,
            credential,
          });
        }),
      )
      .pipe(Atom.withLabel(`cabricode:shared-thread:${snapshotId}`)),
);

const canShareSnapshotAtom = createCanShareSnapshotAtom({
  label: "cabricode",
  relayUrl: () => (hasCloudPublicConfig() ? cloudRelayUrl() : ""),
  serverConfigsAtom: environmentPresentations.serverConfigsAtom,
  sessionStateValueAtom: environmentSession.sessionStateValueAtom,
});
export const canShareSnapshot = (environmentId: EnvironmentId): boolean =>
  appAtomRegistry.get(canShareSnapshotAtom(environmentId));
