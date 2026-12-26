import type { AuthAccessSnapshot, AuthEnvironmentScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { createdPairingLinkEnded } from "./environmentAccess.ts";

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
 * Keeps a new link's code until `expiresInMs` at the latest, whether or not a page is open. Removing
 * the environment drops it at once.
 */
export function rememberCreatedPairingLink(
  registry: AtomRegistry.AtomRegistry,
  link: CreatedPairingLink,
  expiresInMs: number,
  presentationsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, unknown>>,
): void {
  registry.update(createdPairingLinksAtom, (links) => [...links, link]);
  const forget = () => {
    release();
    registry.update(createdPairingLinksAtom, (links) => links.filter((kept) => kept !== link));
  };
  const release = registry.subscribe(presentationsAtom, (presentations) => {
    if (!presentations.has(link.environmentId)) forget();
  });
  Effect.runFork(Effect.delay(Effect.sync(forget), Math.max(0, expiresInMs)));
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
