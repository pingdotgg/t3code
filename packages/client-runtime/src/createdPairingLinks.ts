import type {
  AuthAccessSnapshot,
  AuthAccessStreamEvent,
  AuthEnvironmentScope,
  AuthPairingCredentialResult,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { toServerClock } from "./clock.ts";
import { createdPairingLinkEnded } from "./environmentAccess.ts";
import { rereadAuthAccess } from "./state/auth.ts";

/** A pairing link made on this device, with the code its server never shows again. */
export interface CreatedPairingLink {
  readonly id: string;
  readonly environmentId: EnvironmentId;
  readonly credential: string;
  readonly label: string | undefined;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly expiresAt: string;
  /** See `createdPairingLinkEnded`. */
  readonly staleSnapshot: AuthAccessSnapshot | null;
}

/**
 * The links whose code can still be shown here. The codes are credentials: they stay in this atom,
 * so in memory only, and leave it once a link is used, revoked or expired.
 */
export const createdPairingLinksAtom = Atom.make<ReadonlyArray<CreatedPairingLink>>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("created-pairing-links"),
);

/**
 * Keeps a new link's code until it expires at the latest, whether or not a page is open. Removing
 * the environment drops it at once.
 */
export function rememberCreatedPairingLink(
  registry: AtomRegistry.AtomRegistry,
  reads: {
    readonly accessChanges: (target: {
      readonly environmentId: EnvironmentId;
      readonly input: null;
    }) => Atom.Atom<AsyncResult.AsyncResult<AuthAccessStreamEvent, unknown>>;
    readonly presentationsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, unknown>>;
  },
  created: Pick<AuthPairingCredentialResult, "id" | "credential" | "expiresAt"> & {
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
    /** Whether this client may list the environment's links. */
    readonly canRead: boolean;
  },
): void {
  const { id, credential, environmentId, label, scopes, expiresAt, canRead } = created;
  const link: CreatedPairingLink = {
    id,
    environmentId,
    credential,
    label: label || undefined,
    scopes,
    expiresAt: DateTime.formatIso(expiresAt),
    staleSnapshot: canRead
      ? rereadAuthAccess(registry, reads.accessChanges({ environmentId, input: null }))
      : null,
  };
  registry.update(createdPairingLinksAtom, (links) => [...links, link]);
  const forget = () => {
    release();
    registry.update(createdPairingLinksAtom, (links) => links.filter((kept) => kept !== link));
  };
  const release = registry.subscribe(reads.presentationsAtom, (presentations) => {
    if (!presentations.has(link.environmentId)) forget();
  });
  Effect.runFork(
    Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
      Effect.delay(
        Effect.sync(forget),
        Math.max(0, DateTime.toEpochMillis(expiresAt) - toServerClock(environmentId, nowMs)),
      ),
    ),
  );
}

/** Drops the codes of links that ended. `serverNowMs` is the environment's clock. */
export function forgetEndedPairingLinks(
  registry: AtomRegistry.AtomRegistry,
  state: (environmentId: EnvironmentId) => {
    readonly snapshot: AuthAccessSnapshot | null;
    readonly serverNowMs: number;
  },
): void {
  const links = registry.get(createdPairingLinksAtom);
  const open = links.filter((link) => {
    const { snapshot, serverNowMs } = state(link.environmentId);
    return !createdPairingLinkEnded(link, snapshot, serverNowMs);
  });
  if (open.length < links.length) registry.set(createdPairingLinksAtom, open);
}
