import {
  linkOriginIsFenced,
  type OrchestrationV2LinkOrigin,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import { assertFullAccess, type Caller } from "./threadAccess.ts";

/**
 * Below full access, work a link starts here (all of it carries that session in `linkOrigin`)
 * may change only work from the same link: not the user's threads, projects or settings, nor
 * this environment's links. Reads are not fenced. It is a routing rule for T3's tools; agents
 * still run as this environment's user, so a full-access link is not fenced at all.
 */

type LinkCaller = Pick<Caller, "scope"> & {
  readonly caller: Pick<OrchestrationV2ThreadShell, "linkOrigin"> | undefined;
};

/** The link a caller acts for: its own session, or the link that started its thread. */
export const callerLinkOrigin = (caller: LinkCaller): OrchestrationV2LinkOrigin | undefined =>
  caller.caller?.linkOrigin ??
  (caller.scope.client?.linked === true
    ? {
        sessionId: caller.scope.client.sessionId,
        label: caller.scope.client.label,
        access: caller.scope.client.access,
      }
    : undefined);

/** The link that fences a caller, if any: one paired below full access. */
export const fencingLinkOrigin = (caller: LinkCaller) => {
  const origin = callerLinkOrigin(caller);
  return origin !== undefined && linkOriginIsFenced(origin) ? origin : undefined;
};

const outsideLinkMessage = (origin: OrchestrationV2LinkOrigin, message: string) =>
  `This work was started from ${origin.label} through a linked environment, so ${message} A link paired with full access is not limited this way.`;

const outsideLink = (origin: OrchestrationV2LinkOrigin, message: string) =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message: outsideLinkMessage(origin, message),
  });

/** A thread a fenced caller may change: one its own link started. */
export const assertSameLink = (
  caller: LinkCaller,
  target: Pick<OrchestrationV2ThreadShell, "id" | "linkOrigin">,
) => {
  const origin = fencingLinkOrigin(caller);
  return origin === undefined || target.linkOrigin?.sessionId === origin.sessionId
    ? Effect.void
    : Effect.fail(outsideLink(origin, `it may change only threads that link started.`));
};

/** Fenced work never changes what the environment already has: projects, settings, scheduled runs. */
export const assertNotLinked = (caller: LinkCaller, what: string) => {
  const origin = fencingLinkOrigin(caller);
  return origin === undefined
    ? Effect.void
    : Effect.fail(outsideLink(origin, `it cannot ${what}.`));
};

/** A fenced caller is held below full access by its link, not its thread, so the refusal names the link. */
export const assertFullAccessNamingLink = (caller: Caller, message: string, what: string) => {
  const origin = fencingLinkOrigin(caller);
  return assertFullAccess(
    caller,
    origin === undefined
      ? message
      : outsideLinkMessage(
          origin,
          `it has that link's ${origin.access === undefined ? "" : `${origin.access} `}access, which is below the full access needed to ${what}.`,
        ),
  );
};
