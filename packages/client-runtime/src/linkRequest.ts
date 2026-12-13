import { msg, t } from "@t3tools/shared/i18n";
import { errorDisplayMessage } from "./errors/translatable.ts";
import {
  type AuthMcpClientAccess,
  type EnvironmentId,
  type EnvironmentMachineKind,
  type OrchestrationV2TurnItem,
  type PeerLinkRequestAnswerInput,
  type PeerLinkRequestAnswerResult,
  peerLinkAccessAllowsLinkBack,
  type PeerLinkReverseRequest,
  type PeerLinkName,
  type PeerLinkSummary,
  resolveEnvironmentMachineKind,
  type ServerConfig,
  type SettlementProposal,
} from "@t3tools/contracts";
import { isLocalLoopbackHost, isTailnetHost } from "@t3tools/shared/hostClassification";
import * as Option from "effect/Option";

import type { EnvironmentPresentation } from "./connection/presentation.ts";
import { connectionRoutes, routeHttpBaseUrl } from "./connection/routes.ts";
import type { RelayDiscoveredEnvironment } from "./relay/discovery.ts";

export type LinkRequestItem = Extract<OrchestrationV2TurnItem, { readonly type: "link_request" }>;

/** Whether an environment offers links: it supports them and its Linked environments beta is on. */
export const offersLinkedEnvironments = (
  config: Pick<ServerConfig, "environment" | "settings"> | null | undefined,
): boolean =>
  config?.environment.capabilities.peerLinks === true && config.settings.linkedEnvironmentsEnabled;

/** What a reviewer checks before approving: who asked, and the exact action. */
export const settlementRequestDetails = (request: SettlementProposal) => ({
  caller: [request.callerLabel, request.linkSessionId, request.callerThreadId]
    .filter(Boolean)
    .join(" · "),
  action: JSON.stringify({
    action: "settle",
    threadId: request.threadId,
    environmentId: request.environmentId,
  }),
});

/** Whether an environment's users can review its linked agents' settlement requests. */
export const reviewsSettlementRequests = (
  config: Pick<ServerConfig, "environment" | "settings"> | null | undefined,
): boolean =>
  offersLinkedEnvironments(config) && config?.environment.capabilities.settlementRequests === true;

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
      (link) => [link.environmentId, names.get(link.environmentId) ?? link.label] as const,
    ),
  );
}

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

/** What the card calls the other environment: where the address asked for leads, never a name it answers with. */
export const linkRequestTargetName = (
  item: Pick<LinkRequestItem, "url">,
  resolve: typeof t = t,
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
  /**
   * HTTPS comes first, then Tailscale HTTP. Within each group, prefer reported
   * addresses, then saved routes, then the T3 Connect address. The server
   * keeps only those that answer as this machine. Empty for a machine reached
   * only over SSH or loopback, which name this client's device.
   */
  readonly urls: ReadonlyArray<string>;
}

function peerLinkUrls(urls: ReadonlyArray<string>) {
  const https: Array<string> = [];
  const tailnet: Array<string> = [];
  const other: Array<string> = [];
  for (const url of new Set(urls)) {
    const parsed = parsedUrl(url);
    // Loopback names the linking server itself. Keep other refused addresses for diagnostics.
    if (!parsed || isLocalLoopbackHost(parsed.hostname)) continue;
    if (parsed.protocol === "https:") {
      https.push(url);
    } else if (parsed.protocol === "http:" && isTailnetHost(parsed.hostname)) {
      tailnet.push(url);
    } else {
      other.push(url);
    }
  }
  return [...https, ...tailnet, ...other];
}

function environmentLinkUrls(
  environment: EnvironmentPresentation,
  connect: ReadonlyMap<string, RelayDiscoveredEnvironment>,
  environmentId: EnvironmentId,
): ReadonlyArray<string> {
  const reported = (environment.serverConfig?.directEndpoints ?? []).map(
    (endpoint) => endpoint.httpBaseUrl,
  );
  const routes = connectionRoutes(environment.entry).flatMap((route) => {
    const url = route.target._tag === "RelayConnectionTarget" ? null : routeHttpBaseUrl(route);
    return url === null ? [] : [url];
  });
  const endpoint = connect.get(environmentId)?.environment.endpoint;
  return peerLinkUrls([
    ...reported,
    ...routes,
    ...(endpoint === undefined ? [] : [endpoint.httpBaseUrl]),
  ]);
}

/**
 * How a machine linked for agents gets into this app's machine list, which only saved
 * connections fill: nothing when it is there already, a T3 Connect route when the user's account
 * lists it, otherwise a pairing code redeemed at one of the addresses it was linked at.
 */
export type AddLinkedMachineRoute =
  | { readonly kind: "in-app" }
  | { readonly kind: "connect" }
  | { readonly kind: "pairing"; readonly host: string | null };

export function addLinkedMachineRoute(input: {
  readonly savedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly connect: ReadonlyMap<string, RelayDiscoveredEnvironment>;
  readonly link: Pick<PeerLinkSummary, "environmentId" | "urls">;
}): AddLinkedMachineRoute {
  const { environmentId, urls } = input.link;
  if (input.savedEnvironmentIds.has(environmentId)) return { kind: "in-app" };
  if (input.connect.has(environmentId)) return { kind: "connect" };
  const reachableFromHere = urls.find((url) => {
    const host = URL.parse(url)?.hostname;
    return host !== undefined && !isLocalLoopbackHost(host);
  });
  return { kind: "pairing", host: reachableFromHere ?? urls[0] ?? null };
}

/**
 * Where another machine may reach `environment`, for its link back: what
 * `linkableMachines` knows of a machine, without addresses that only mean something on this
 * client's own machine.
 */
export function ownLinkUrls(input: {
  readonly environment:
    | (EnvironmentPresentation & { readonly environmentId: EnvironmentId })
    | undefined;
  readonly connect: ReadonlyMap<string, RelayDiscoveredEnvironment>;
}): ReadonlyArray<string> {
  if (input.environment === undefined) return [];
  return environmentLinkUrls(input.environment, input.connect, input.environment.environmentId);
}

/**
 * What the other machine's agents may do here when linking both ways: what this machine's agents
 * get there, and never more than auto unless the user picks full access.
 */
export const defaultReverseLinkAccess = (forward: AuthMcpClientAccess): AuthMcpClientAccess =>
  forward === "full-access" ? "auto" : forward;

/**
 * The request to link back, or nothing unless the user wants it and the link's access allows the
 * other machine to be asked (`peerLinkAccessAllowsLinkBack`). `urls` are this machine's own
 * addresses, as `ownLinkUrls` found them.
 */
export const linkReverseRequest = (input: {
  readonly wanted: boolean;
  readonly forward: AuthMcpClientAccess;
  /** What the other machine's agents may do here. */
  readonly access: AuthMcpClientAccess;
  readonly urls: ReadonlyArray<string>;
}): PeerLinkReverseRequest | undefined =>
  input.wanted && peerLinkAccessAllowsLinkBack(input.forward)
    ? { access: input.access, ...(input.urls.length > 0 ? { urls: input.urls } : {}) }
    : undefined;

/** Saved machines in catalog order, followed by those only T3 Connect knows. */
export function linkableMachines(input: {
  readonly environments: ReadonlyArray<
    EnvironmentPresentation & { readonly environmentId: EnvironmentId }
  >;
  /** Null lists every machine, for a view that is not about one environment. */
  readonly threadEnvironmentId: EnvironmentId | null;
  readonly links: ReadonlyArray<Pick<PeerLinkSummary, "environmentId" | "status">>;
  readonly connect: ReadonlyMap<string, RelayDiscoveredEnvironment>;
}): ReadonlyArray<LinkableMachine> {
  const linkedIds = new Set(
    input.links.flatMap((link) =>
      link.status === "expired" || link.status === "rejected" ? [] : [link.environmentId],
    ),
  );
  const saved = input.environments
    .filter((environment) => environment.environmentId !== input.threadEnvironmentId)
    .map((environment) => ({
      environmentId: environment.environmentId,
      label: environment.entry.target.label,
      machine: resolveEnvironmentMachineKind(environment.serverConfig),
      connected: environment.connection.phase === "connected",
      connectOnly: false,
      linked: linkedIds.has(environment.environmentId),
      urls: environmentLinkUrls(environment, input.connect, environment.environmentId),
    }));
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
        urls: peerLinkUrls([environment.endpoint.httpBaseUrl]),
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
  resolve: typeof t = t,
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
    linked: machine?.linked ?? false,
  };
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
  resolve: typeof t = t,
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
              : resolve(msg("Linked {target}"), { target })
            : target === undefined
              ? resolve(msg("Linked a machine · {access}"), { access })
              : resolve(msg("Linked {target} · {access}"), { target, access }),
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
            : resolve(msg("Could not link: {failure}"), { failure: item.failure }),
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
          | Pick<LinkableMachine, "environmentId" | "label" | "urls">
          | { readonly url: string };
        readonly access: AuthMcpClientAccess;
        readonly pairingCode: string;
        /** Also let that machine reach this one, as `PeerLinkCreateInput` says. */
        readonly reverse?: PeerLinkReverseRequest;
      }
    | { readonly type: "use-existing"; readonly environmentId: EnvironmentId }
    | { readonly type: "decline" },
): PeerLinkRequestAnswerInput | null {
  const base = { threadId: item.threadId, turnItemId: item.id };
  if (answer.type !== "link") return { ...base, answer };
  const pairingCode = answer.pairingCode.trim();
  if (pairingCode.length === 0) return null;
  const { target } = answer;
  const reverse = answer.reverse === undefined ? {} : { reverse: answer.reverse };
  if ("url" in target) {
    const url = target.url.trim();
    if (url.length === 0) return null;
    return {
      ...base,
      answer: { type: "link", urls: [url], access: answer.access, pairingCode, ...reverse },
    };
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
      ...reverse,
    },
  };
}

/**
 * Whether the user asked to link back and the other machine still cannot reach this one, after
 * the answer returned. The link itself stands: it is not made at all only when the card records
 * it failed, which the card shows by itself.
 */
export const linkedWithoutLinkBack = (
  asked: boolean,
  result: PeerLinkRequestAnswerResult,
): boolean => asked && result?.linked !== false && result?.back?.status !== "linked";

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
export function linkRequestFailureMessage(failure: unknown, resolve: typeof t = t): string {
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
