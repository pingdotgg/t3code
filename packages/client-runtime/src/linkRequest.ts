import { errorDisplayMessage } from "./errors/translatable.ts";
import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import type {
  PeerLinkRequestAnswerInput,
  PeerLinkName,
  PeerLinkSummary,
} from "@t3tools/contracts/peerLink";
import { resolveEnvironmentMachineKind, type ServerConfig } from "@t3tools/contracts/server";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import {
  getPairingPinFromUrl,
  getPairingTokenFromUrl,
  readHostedPairingRequest,
} from "@t3tools/shared/remote";
import * as Option from "effect/Option";

import {
  connectionErrorText,
  type EnvironmentConnectionPresentation,
  type EnvironmentPresentation,
} from "./connection/presentation.ts";
import { connectionRoutes, routeHttpBaseUrl } from "./connection/routes.ts";
import type { RelayDiscoveredEnvironment } from "./relay/discovery.ts";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

export type LinkRequestItem = Extract<OrchestrationV2TurnItem, { readonly type: "link_request" }>;

/** Whether an environment offers links: it supports them and no managed policy turns them off. */
export const offersLinkedEnvironments = (
  config: Pick<ServerConfig, "environment" | "managedPolicy"> | null | undefined,
): boolean =>
  config?.environment.capabilities.peerLinks === true &&
  config.managedPolicy?.limits?.linkedEnvironments !== false;

/** Why an environment's links can't be shown, or null when they can. */
export function linkedEnvironmentsUnavailable(
  input: {
    /** False once the environment was removed from this device. */
    readonly saved: boolean;
    readonly connected: boolean;
    readonly canRead: boolean;
    readonly config: Parameters<typeof offersLinkedEnvironments>[0];
  },
  resolve: M = mSource,
): string | null {
  if (!input.saved) return resolve(msg("This environment is no longer saved on this device."));
  if (!input.connected) return resolve(msg("Connect this environment to manage it."));
  if (!input.canRead) {
    return resolve(msg("This connection does not have permission to manage the environment."));
  }
  return offersLinkedEnvironments(input.config)
    ? null
    : resolve(msg("Linked environments are not available on this environment."));
}

/**
 * The machines an environment's agents can work on, by name: its unexpired links (the server
 * leaves out expired ones), named as this client names them, else as the link does.
 */
export function linkedEnvironmentNames(input: {
  readonly links: ReadonlyArray<PeerLinkName>;
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
}): ReadonlyMap<EnvironmentId, string> {
  const names = new Map(
    input.environments.map((environment) => [environment.environmentId, environment.label]),
  );
  return new Map(
    input.links.map(
      (link) => [link.environmentId, linkName(link, names.get(link.environmentId))] as const,
    ),
  );
}

/** `linkedEnvironmentNames` for one machine, for callers that watch only that machine's local label. */
export function linkedEnvironmentName(input: {
  readonly links: ReadonlyArray<PeerLinkName>;
  readonly environmentId: EnvironmentId;
  readonly localLabel: string | null;
}): string | undefined {
  const link = input.links.findLast((entry) => entry.environmentId === input.environmentId);
  return link === undefined ? undefined : linkName(link, input.localLabel);
}

const linkName = (link: PeerLinkName, localLabel: string | null | undefined): string =>
  localLabel ?? link.label;

/** The access a request opens with: the agent's suggestion, else supervised. */
export const linkRequestDefaultAccess = (
  item: Pick<LinkRequestItem, "requestedAccess">,
): AuthMcpClientAccess => item.requestedAccess ?? "approval-required";

const parsedUrl = (url: string) => {
  try {
    return new URL(url);
  } catch {
    return undefined;
  }
};

/** The http or https origin of an address: what the server links, and nothing else in it. */
const originOf = (url: string) => {
  const parsed = parsedUrl(url);
  return parsed?.protocol === "http:" || parsed?.protocol === "https:" ? parsed.origin : undefined;
};

/** Where a link to `address` sends its pairing code, which a username or path in it can hide. */
export const linkDestination = (address: string): string => originOf(address) ?? address.trim();

/**
 * A pairing link pasted where an address goes: the address it pairs with, its code, and the host
 * key it names. Null for anything without a code, which stays a typed address.
 */
export const readLinkPairingUrl = (
  text: string,
): { readonly address: string; readonly pairingCode: string; readonly pin?: string } | null => {
  const parsed = parsedUrl(text.trim());
  if (parsed === undefined) return null;
  const hosted = readHostedPairingRequest(parsed);
  // A hosted link can name its host without a scheme, which means https.
  const address =
    hosted === null
      ? originOf(parsed.href)
      : (originOf(hosted.host) ?? originOf(`https://${hosted.host}`));
  const pairingCode = hosted?.token ?? getPairingTokenFromUrl(parsed);
  if (address === undefined || pairingCode === null) return null;
  const pin = hosted === null ? getPairingPinFromUrl(parsed) : hosted.e2eeTunnelPin;
  return { address, pairingCode, ...(pin === undefined ? {} : { pin }) };
};

/** What the card calls the other environment: where the address asked for leads, never a name it answers with. */
export const linkRequestTargetName = (
  item: Pick<LinkRequestItem, "url">,
  resolve: M = mSource,
): string => (item.url === undefined ? resolve(msg("a machine")) : linkDestination(item.url));

/** A machine the user could link a thread's environment to. */
export interface LinkableMachine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly machine: EnvironmentMachineKind;
  readonly connected: boolean;
  /** Found on the user's T3 Connect account rather than saved in this client. */
  readonly connectOnly: boolean;
  /** Whether the thread's environment already has a link to it. */
  readonly linked: boolean;
  /** This client's saved connection to it; null when it has none (T3 Connect only, link-through). */
  readonly saved: {
    readonly enabled: boolean;
    readonly connection: EnvironmentConnectionPresentation;
  } | null;
  /**
   * Where the client knows it answers, most preferred first: the addresses it
   * reports, then its saved routes, then its T3 Connect address. The server
   * keeps only those that answer as this machine. Empty for a machine reached
   * only over SSH or loopback, which name this client's device.
   */
  readonly urls: ReadonlyArray<string>;
  /**
   * Its host key as this client trusts it, from this client's encrypted connection to it.
   * Linking hands it along, so the linking server trusts the same key rather than whatever the
   * machine's descriptor says at the time.
   */
  readonly e2eeTunnelPin?: string;
}

/** A loopback address names whichever machine opens it: the linking server, not this one. */
const isLoopbackUrl = (url: string) => {
  const hostname = parsedUrl(url)?.hostname;
  return hostname !== undefined && isLocalLoopbackHost(hostname);
};

/**
 * The catalog's machines other than the thread's own, in catalog order, then those only T3
 * Connect knows. `links` are the thread environment's; an expired one no longer counts as
 * linked. `connect` is what relay discovery found, and a server reaches a machine there as a
 * browser does, so its Connect address is usable.
 */
export function linkableMachines(input: {
  readonly environments: ReadonlyArray<
    EnvironmentPresentation & { readonly environmentId: EnvironmentId }
  >;
  /** Null lists every machine, for a view that is not about one environment. */
  readonly threadEnvironmentId: EnvironmentId | null;
  readonly links: ReadonlyArray<Pick<PeerLinkSummary, "environmentId" | "status">>;
  readonly connect: ReadonlyMap<string, RelayDiscoveredEnvironment>;
  /** The host key each machine's connection from this client trusts, where it has one. */
  readonly trustedPins?: ReadonlyMap<EnvironmentId, string>;
}): ReadonlyArray<LinkableMachine> {
  const linkedIds = new Set(
    input.links.flatMap((link) => (link.status === "expired" ? [] : [link.environmentId])),
  );
  const saved = input.environments
    .filter((environment) => environment.environmentId !== input.threadEnvironmentId)
    .map((environment) => {
      const reported = (environment.serverConfig?.directEndpoints ?? []).map(
        (endpoint) => endpoint.httpBaseUrl,
      );
      const routes = connectionRoutes(environment.entry).flatMap((route) => {
        const url = route.target._tag === "RelayConnectionTarget" ? null : routeHttpBaseUrl(route);
        return url === null ? [] : [url];
      });
      const connect = input.connect.get(environment.environmentId)?.environment.endpoint;
      const pin = input.trustedPins?.get(environment.environmentId);
      return {
        environmentId: environment.environmentId,
        label: environment.entry.target.label,
        machine: resolveEnvironmentMachineKind(environment.serverConfig),
        connected: environment.connection.phase === "connected",
        connectOnly: false,
        linked: linkedIds.has(environment.environmentId),
        saved: { enabled: environment.entry.enabled, connection: environment.connection },
        urls: [
          ...new Set([
            ...reported,
            ...routes,
            ...(connect === undefined ? [] : [connect.httpBaseUrl]),
          ]),
        ].filter((url) => !isLoopbackUrl(url)),
        ...(pin === undefined ? {} : { e2eeTunnelPin: pin }),
      };
    });
  const savedIds = new Set<string>(saved.map((machine) => machine.environmentId));
  const connectOnly = [...input.connect.values()]
    .filter(
      ({ environment }) =>
        environment.environmentId !== input.threadEnvironmentId &&
        !savedIds.has(environment.environmentId),
    )
    .map(({ environment, status }) => {
      const descriptor = Option.getOrUndefined(status)?.descriptor;
      return {
        environmentId: environment.environmentId,
        label: environment.label,
        machine: resolveEnvironmentMachineKind(
          descriptor === undefined ? null : { environment: descriptor },
        ),
        connected: false,
        connectOnly: true,
        linked: linkedIds.has(environment.environmentId),
        saved: null,
        urls: [environment.endpoint.httpBaseUrl].filter((url) => !isLoopbackUrl(url)),
      };
    });
  return [...saved, ...connectOnly];
}

const words = (text: string) =>
  ` ${text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .join(" ")
    .trim()} `;
const NO_MATCH = 4;

/**
 * How well a machine's name matches the agent's hint, which is often the
 * user's own words ("my box"): exact, prefix, substring, then a hint that
 * names it among other words ("the box on hetzner").
 */
const hintRank = (label: string, hint: string) => {
  const name = label.trim().toLowerCase();
  const wanted = hint
    .trim()
    .toLowerCase()
    .replace(/^(?:my|our|the)\s+/, "");
  if (name === wanted) return 0;
  if (name.startsWith(wanted)) return 1;
  if (name.includes(wanted)) return 2;
  if (words(wanted).includes(words(name))) return 3;
  return NO_MATCH;
};

/** The machines best match for the agent's hint first, each rank in catalog order. */
export function rankMachinesByHint<T extends { readonly label: string }>(
  machines: ReadonlyArray<T>,
  hint: string | undefined,
): ReadonlyArray<T> {
  if (hint === undefined || hint.trim().length === 0) return machines;
  return machines
    .map((machine, index) => ({ machine, index, rank: hintRank(machine.label, hint) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(({ machine }) => machine);
}

/** The machine a card opens on: the one it names, else the hint's best match. */
export function linkRequestInitialMachine(
  item: Pick<LinkRequestItem, "environmentId" | "hint">,
  machines: ReadonlyArray<LinkableMachine>,
): EnvironmentId | null {
  if (item.environmentId !== undefined) return item.environmentId;
  if (item.hint === undefined) return null;
  const [best] = rankMachinesByHint(machines, item.hint);
  return best !== undefined && hintRank(best.label, item.hint) < NO_MATCH
    ? best.environmentId
    : null;
}

/** The machine choice for linking by an address typed in. */
export const ANOTHER_ADDRESS = "another-address";

/**
 * What a link request links: a machine from the client's catalog, or an address.
 * `urls` is empty when the client knows no direct address for the machine,
 * so the user types one.
 */
export type LinkRequestTarget =
  | { readonly kind: "none" }
  | {
      readonly kind: "machine";
      readonly environmentId: EnvironmentId;
      readonly label: string;
      readonly urls: ReadonlyArray<string>;
      readonly linked: boolean;
      readonly e2eeTunnelPin?: string;
    }
  | { readonly kind: "address" };

/**
 * Anything can answer at an address as any machine, so an address the agent
 * gave is a machine only where this client already reaches that machine. Its
 * pairing code is minted for, and sent to, the client's own addresses alone.
 */
export function linkRequestTarget(
  item: Pick<LinkRequestItem, "environmentId" | "url">,
  machines: ReadonlyArray<LinkableMachine>,
  choice: string | null,
  resolve: M = mSource,
): LinkRequestTarget {
  const asked = item.url === undefined ? undefined : originOf(item.url);
  // Two machines on separate networks can share a private address.
  const [reached, ...others] =
    asked === undefined
      ? []
      : machines.filter((machine) => machine.urls.some((url) => originOf(url) === asked));
  const chosen =
    item.url === undefined
      ? (item.environmentId ?? choice)
      : reached !== undefined && others.length === 0
        ? reached.environmentId
        : ANOTHER_ADDRESS;
  if (chosen === null) return { kind: "none" };
  if (chosen === ANOTHER_ADDRESS) return { kind: "address" };
  const machine = machines.find((candidate) => candidate.environmentId === chosen);
  return {
    kind: "machine",
    environmentId: machine?.environmentId ?? (chosen as EnvironmentId),
    label: machine?.label ?? linkRequestTargetName(item, resolve),
    urls: machine?.urls ?? [],
    // A card naming a machine exists because its link is gone or allows less than the agent
    // asks, so it links again (which replaces the link) even if this app still lists the old one.
    linked: item.environmentId === undefined && (machine?.linked ?? false),
    ...(machine?.e2eeTunnelPin === undefined ? {} : { e2eeTunnelPin: machine.e2eeTunnelPin }),
  };
}

/** Whether this client's session on a machine may create pairing codes there. */
export type LinkMintAccess = "granted" | "denied" | "pending";

/**
 * How a link gets its pairing code. `mint`: this client creates it. `checking`: connected, still
 * asking the machine what this session may do. `unavailable`: a saved machine this client is not
 * connected to, so it cannot create one yet. `manual`: the user pastes one.
 */
export type LinkPairing =
  | { readonly kind: "mint" }
  | { readonly kind: "checking" }
  | {
      readonly kind: "unavailable";
      readonly reason: "disabled" | "connecting" | "approval" | "failed" | "offline";
    }
  | { readonly kind: "manual"; readonly denied: boolean };

/** What decides how a link gets its pairing code. */
export interface LinkPairingInput {
  /** The picked machine, or undefined for an address or a machine not in the list. */
  readonly machine: Pick<LinkableMachine, "saved"> | undefined;
  readonly needsAddress: boolean;
  readonly prepared: boolean;
  readonly access: LinkMintAccess;
  /** Creating a code failed while connected; ignored while the machine is unavailable. */
  readonly mintFailed: boolean;
  /** A code is typed for this target. */
  readonly pasted: boolean;
  /** The user asked to paste a code for this target. */
  readonly pasteChosen: boolean;
}

/**
 * Codes are created only on a saved machine at this client's own addresses: anything can
 * answer as that machine at an address typed in, so that one gets a code the user fetched.
 * A code typed for the target is always used; asking to paste one counts only until minting can.
 */
export function linkPairing(input: LinkPairingInput): LinkPairing {
  const pairing = automaticPairing(input);
  return pairing.kind !== "manual" &&
    (input.pasted || (input.pasteChosen && pairing.kind !== "mint"))
    ? { kind: "manual", denied: false }
    : pairing;
}

/**
 * The choices a link dialog drops as its saved machine comes and goes: a failed code once the
 * machine is unavailable, so it tries again once back, and a choice to paste once codes can be
 * created again, so a later outage offers Reconnect.
 */
export function staleLinkChoices(input: LinkPairingInput): {
  readonly mintFailed: boolean;
  readonly pasteChosen: boolean;
} {
  const pairing = automaticPairing(input);
  return {
    mintFailed: input.mintFailed && pairing.kind === "unavailable",
    pasteChosen: input.pasteChosen && pairing.kind === "mint",
  };
}

// A saved machine's outage shows even without an address for it; once connected, a typed
// address still gets a pasted code.
const automaticPairing = (input: LinkPairingInput): LinkPairing => {
  const saved = input.machine?.saved ?? null;
  if (saved === null) return { kind: "manual", denied: false };
  if (!saved.enabled) return { kind: "unavailable", reason: "disabled" };
  const { connection } = saved;
  if (connection.phase !== "connected") {
    return {
      kind: "unavailable",
      reason: connection.awaitingApproval
        ? "approval"
        : connection.phase === "connecting"
          ? "connecting"
          : connection.phase === "error" ||
              connection.phase === "unsupported" ||
              connection.signInMissing
            ? "failed"
            : "offline",
    };
  }
  if (input.needsAddress || input.mintFailed) return { kind: "manual", denied: false };
  if (!input.prepared || input.access === "pending") return { kind: "checking" };
  return input.access === "granted" ? { kind: "mint" } : { kind: "manual", denied: true };
};

/** What a link dialog says about a saved machine it cannot create a code on yet. */
export function linkPairingNotice(
  pairing: Extract<LinkPairing, { kind: "checking" | "unavailable" }>,
  machine: Pick<LinkableMachine, "label" | "saved">,
  resolve: M = mSource,
): { readonly title: string; readonly detail: string | null; readonly reconnect: boolean } {
  const target = machine.label;
  const error =
    machine.saved === null ? null : connectionErrorText(machine.saved.connection, resolve);
  if (pairing.kind === "checking") {
    return {
      title: resolve(msg`Checking access on ${{ target }}…`),
      detail: null,
      reconnect: false,
    };
  }
  switch (pairing.reason) {
    case "disabled":
      return {
        title: resolve(msg`${{ target }} is turned off in this app.`),
        detail: resolve(msg("Turn it on to link without a pairing code.")),
        reconnect: true,
      };
    case "connecting":
      return { title: resolve(msg`Connecting to ${{ target }}…`), detail: null, reconnect: false };
    case "approval":
      return {
        title: resolve(msg`${{ target }} has not approved this device yet.`),
        detail: error,
        reconnect: false,
      };
    case "failed":
      return {
        title: resolve(msg`Could not connect to ${{ target }}.`),
        detail: error,
        reconnect: true,
      };
    case "offline":
      return {
        title: resolve(msg`${{ target }} is not online in T3 Code.`),
        detail: resolve(msg("Start T3 Code there, then reconnect to link without a pairing code.")),
        reconnect: true,
      };
  }
}

/** What a link request card shows: the actions while pending, otherwise a one-line outcome. */
export type LinkRequestDisplay =
  | { readonly kind: "pending" }
  | { readonly kind: "pending-elsewhere"; readonly label: string }
  | {
      readonly kind: "answered";
      readonly outcome: "linked" | "declined" | "ended" | "failed";
      readonly label: string;
    };

/**
 * `visibility` is the projected row's: a request inherited from another
 * thread (a fork) can only be answered where it was asked. `accessLabel`
 * names an access level the way the client's access picker does.
 */
export function linkRequestDisplay(
  item: Pick<LinkRequestItem, "linkStatus" | "url" | "linkedLabel" | "linkedAccess" | "failure">,
  visibility: "local" | "inherited" | "synthetic",
  accessLabel: (access: AuthMcpClientAccess) => string,
  resolve: M = mSource,
): LinkRequestDisplay {
  switch (item.linkStatus) {
    case "pending":
      return visibility === "local"
        ? { kind: "pending" }
        : {
            kind: "pending-elsewhere",
            label: resolve(msg("Waiting for an answer in the original thread")),
          };
    case "linked": {
      const target =
        item.linkedLabel ?? (item.url === undefined ? undefined : linkDestination(item.url));
      const access = item.linkedAccess === undefined ? undefined : accessLabel(item.linkedAccess);
      return {
        kind: "answered",
        outcome: "linked",
        label:
          access === undefined
            ? target === undefined
              ? resolve(msg("Linked a machine"))
              : resolve(msg`Linked ${{ target }}`)
            : target === undefined
              ? resolve(msg`Linked a machine · ${{ access }}`)
              : resolve(msg`Linked ${{ target }} · ${{ access }}`),
      };
    }
    case "declined":
      return { kind: "answered", outcome: "declined", label: resolve(msg("Declined")) };
    case "failed":
      return {
        kind: "answered",
        outcome: "failed",
        label:
          item.failure === undefined
            ? resolve(msg("Could not link: the other environment refused"))
            : resolve(msg`Could not link: ${{ failure: item.failure }}`),
      };
    case "cancelled":
      return { kind: "answered", outcome: "ended", label: resolve(msg("Request ended")) };
  }
}

/**
 * Builds the RPC payload for an answer. A link with a blank code returns null,
 * since the server rejects it; callers keep Link disabled instead.
 */
export function linkRequestAnswerInput(
  item: Pick<LinkRequestItem, "id" | "threadId">,
  answer:
    | {
        readonly type: "link";
        /** The machine picked, or an address typed in its place. */
        readonly target:
          | Pick<LinkableMachine, "environmentId" | "label" | "urls" | "e2eeTunnelPin">
          | { readonly url: string };
        readonly access: AuthMcpClientAccess;
        readonly pairingCode: string;
      }
    | { readonly type: "use-existing"; readonly environmentId: EnvironmentId }
    | { readonly type: "decline" },
): PeerLinkRequestAnswerInput | null {
  const base = { threadId: item.threadId, turnItemId: item.id };
  if (answer.type !== "link") return { ...base, answer };
  const pairingCode = answer.pairingCode.trim();
  if (pairingCode.length === 0) return null;
  const { target } = answer;
  if ("url" in target) {
    const url = target.url.trim();
    if (url.length === 0) return null;
    return { ...base, answer: { type: "link", urls: [url], access: answer.access, pairingCode } };
  }
  const [first, ...rest] = target.urls;
  if (first === undefined) return null;
  return {
    ...base,
    answer: {
      type: "link",
      environmentId: target.environmentId,
      label: target.label,
      urls: [first, ...rest],
      access: answer.access,
      pairingCode,
      ...(target.e2eeTunnelPin === undefined ? {} : { e2eeTunnelPin: target.e2eeTunnelPin }),
    },
  };
}

/** Failures whose message is written for the user and never echoes the request payload. */
const USER_FACING_FAILURE_TAGS = new Set([
  "PeerLinkRequestError",
  "EnvironmentAuthorizationError",
  "PeerPairingCodeError",
]);

/**
 * Inline error copy for a failed answer. Only known errors pass their message
 * through: anything else (transport or encoding failures) gets the generic
 * copy, so the pairing code can never surface in the UI.
 */
export function linkRequestFailureMessage(failure: unknown, resolve: M = mSource): string {
  if (
    typeof failure === "object" &&
    failure !== null &&
    "_tag" in failure &&
    typeof failure._tag === "string" &&
    USER_FACING_FAILURE_TAGS.has(failure._tag) &&
    "message" in failure &&
    typeof failure.message === "string" &&
    failure.message.trim().length > 0
  ) {
    return errorDisplayMessage(failure, resolve) ?? failure.message;
  }
  return resolve(msg("Could not answer the request. Try again."));
}
