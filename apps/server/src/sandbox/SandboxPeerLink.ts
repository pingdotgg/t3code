/**
 * Links a sandbox this server opens to it (PeerLinks), from a ticket sbxctl's `[t3_link]` mints
 * (`sbx t3-link ticket`, through the control plane when there is one). A profile without it has no
 * such command, so nothing is linked. Linking runs after opening, and never fails it.
 */
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type PeerLinkSummary } from "@t3tools/contracts/peerLink";
import {
  type SandboxEnsureEvent,
  type SandboxEnsureInput,
  type SandboxRemoveInput,
} from "@t3tools/contracts/sandbox";
import type { SandboxLinkTicket } from "@t3tools/shared/sandbox/controlPlane";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import type { PeerLinks } from "../peer/PeerLinks.ts";
import type { SandboxServiceShape } from "./SandboxService.ts";

/** A link with less left than this is made again when its sandbox is opened. */
const RENEW_BEFORE = Duration.days(7);

/** Is this link good as it is: answering now, and not near its end? */
const stillGood = (link: PeerLinkSummary | undefined, now: DateTime.Utc): boolean =>
  link !== undefined &&
  link.status === "reachable" &&
  DateTime.isGreaterThan(link.expiresAt, DateTime.addDuration(now, RENEW_BEFORE));

/** What PeerLinks needs to link from a ticket. */
const linkInputOf = (ticket: SandboxLinkTicket) => ({
  url: ticket.urls[0]!,
  ...(ticket.urls.length > 1 ? { alternateUrls: ticket.urls.slice(1) } : {}),
  pairingCode: ticket.pairingCode,
  access: ticket.access,
  expectedEnvironmentId: EnvironmentId.make(ticket.environmentId),
  ...(ticket.label ? { expectedLabel: ticket.label } : {}),
});

const where = (input: SandboxEnsureInput, event: SandboxEnsureEvent): SandboxRemoveInput | null => {
  const name = event.sandboxName ?? input.name;
  if (!name) return null;
  const profile = event.profile ?? input.profile;
  return {
    name,
    ...(profile ? { profile } : {}),
    ...(input.projectCwd ? { projectCwd: input.projectCwd } : {}),
    ...(input.controlPlane ? { controlPlane: input.controlPlane } : {}),
  };
};

/** Link the sandbox `event` says is ready, unless a good link to it is here already. */
export const linkOpenedSandbox = Effect.fn("SandboxPeerLink.link")(function* (
  sandboxes: SandboxServiceShape,
  peerLinks: PeerLinks["Service"],
  input: SandboxEnsureInput,
  event: SandboxEnsureEvent,
) {
  if (event.stage !== "ready") return;
  const target = where(input, event);
  if (!target) return;
  // Through S3 Connect the sandbox's environment is known before any ticket: one already
  // linked and answering costs nothing more.
  const known = event.connection?.kind === "relay" ? event.connection.environmentId : undefined;
  if (known !== undefined) {
    const links = yield* peerLinks.list.pipe(Effect.orElseSucceed(() => []));
    if (
      stillGood(
        links.find((link) => link.environmentId === known),
        yield* DateTime.now,
      )
    )
      return;
  }
  const ticket = yield* sandboxes.linkTicket(target);
  if (ticket === null) return;
  if (ticket.urls.length === 0) {
    return yield* Effect.logInfo(
      `Sandbox ${target.name} has no address this server can reach it at (it needs S3 Connect or a tailnet), so it is not linked.`,
    );
  }
  const link = yield* peerLinks.link(linkInputOf(ticket));
  yield* Effect.logInfo(
    `Linked sandbox ${target.name} (${link.environmentId}) with ${link.access} access.`,
  );
});

/** Linking as opening a sandbox does it: in the background, logging what fails. */
export const linkOpenedSandboxInBackground = (
  sandboxes: SandboxServiceShape,
  peerLinks: PeerLinks["Service"],
  input: SandboxEnsureInput,
  event: SandboxEnsureEvent,
) =>
  event.stage === "ready"
    ? linkOpenedSandbox(sandboxes, peerLinks, input, event).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(
            `Could not link sandbox ${event.sandboxName ?? input.name ?? ""}`,
            cause,
          ),
        ),
        Effect.forkDetach,
        Effect.asVoid,
      )
    : Effect.void;

/**
 * The environment a sandbox about to be removed is linked here as, so the link goes with it: its
 * S3 Connect environment (the same id as its T3 server's), when this server has a link to it.
 */
export const linkedEnvironmentOf = Effect.fn("SandboxPeerLink.linkedEnvironmentOf")(function* (
  sandboxes: SandboxServiceShape,
  peerLinks: PeerLinks["Service"],
  input: SandboxRemoveInput,
) {
  const links = yield* peerLinks.list.pipe(Effect.orElseSucceed(() => []));
  if (links.length === 0) return null;
  const status = yield* sandboxes
    .status({
      ...(input.projectCwd ? { projectCwd: input.projectCwd } : {}),
      ...(input.controlPlane ? { controlPlane: input.controlPlane } : {}),
      refresh: false,
    })
    .pipe(Effect.orElseSucceed(() => null));
  const sandbox = status?.sandboxes.find(
    (entry) => entry.name === input.name && (!input.profile || entry.profile === input.profile),
  );
  const id = sandbox?.s3EnvironmentId;
  return id && links.some((link) => link.environmentId === id) ? EnvironmentId.make(id) : null;
});
