import { errorDisplayMessage } from "./errors/translatable.ts";
import {
  buildSshBridgePathPrefix,
  SSH_BRIDGE_INTERNAL_SCHEME,
  type AuthMcpClientAccess,
  type EnvironmentId,
  type EnvironmentMachineKind,
  type OrchestrationV2TurnItem,
  type PeerLinkRequestAnswerInput,
  type PeerLinkName,
  type PeerLinkSummary,
  type PeerLinkClientPairingResult,
  type SharedSshEnvironmentSummary,
  type SshBridgeId,
  readNoisePin,
  resolveEnvironmentMachineKind,
  type ServerConfig,
} from "@t3tools/contracts";
import { isLocalLoopbackHost, isTailnetHost } from "@t3tools/shared/hostClassification";
import * as Option from "effect/Option";

import {
  connectionErrorText,
  type EnvironmentConnectionPresentation,
  type EnvironmentPresentation,
} from "./connection/presentation.ts";
import { connectionRoutes, routeHttpBaseUrl } from "./connection/routes.ts";
import { environmentEndpointUrl } from "./environment/endpoint.ts";
import type { RelayDiscoveredEnvironment } from "./relay/discovery.ts";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

export type LinkRequestItem = Extract<OrchestrationV2TurnItem, { readonly type: "link_request" }>;

export function linkThroughPairing(
  reply: PeerLinkClientPairingResult,
  target: EnvironmentId,
  acceptsNoiseLink: boolean,
) {
  const [url, ...alternateUrls] = reply.urls;
  if (!url || reply.environmentId !== target) return null;
  if (reply.type !== "credential" && reply.type !== "noise-link") return null;
  if (
    reply.type === "noise-link" &&
    (!acceptsNoiseLink ||
      alternateUrls.length !== 0 ||
      readNoisePin(reply.hostPin)?.environmentId !== target)
  )
    return null;
  return {
    url,
    ...(alternateUrls.length > 0 ? { alternateUrls } : {}),
    expectedEnvironmentId: target,
    expectedLabel: reply.label,
    ...(reply.type === "noise-link" ? { expectedNoisePin: reply.hostPin } : {}),
    pairingCode: reply.credential,
  };
}

/** Whether an environment offers links: it supports them and no managed policy turns them off. */
export const offersLinkedEnvironments = (
  config: Pick<ServerConfig, "environment" | "managedPolicy"> | null | undefined,
): boolean =>
  config?.environment.capabilities.peerLinks === true &&
  config.managedPolicy?.limits?.linkedEnvironments !== false;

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
   * Present when this machine is reached through a relay host's SSH bridge (`C -> A -> B`)
   * or directly over `ssh-bridge://<bridgeId>` from host A itself (`directFromHost: true`).
   */
  readonly bridge?: {
    readonly viaEnvironmentId: EnvironmentId;
    readonly viaLabel: string;
    readonly bridgeId: SshBridgeId;
    readonly directFromHost: boolean;
    readonly viaConnected: boolean;
  };
}

export interface SharedSshLinkCandidate {
  readonly viaEnvironmentId: EnvironmentId;
  readonly viaLabel: string;
  readonly item: SharedSshEnvironmentSummary;
}

/** A loopback address names whichever machine opens it: the linking server, not this one. */
const isLoopbackUrl = (url: string) => {
  const hostname = parsedUrl(url)?.hostname;
  return hostname !== undefined && isLocalLoopbackHost(hostname);
};

const isPeerLinkableDirectUrl = (url: string): boolean => {
  const parsed = URL.parse(url);
  if (parsed === null) return false;
  if (parsed.protocol === "https:") return true;
  return parsed.protocol === "http:" && isTailnetHost(parsed.hostname);
};

function environmentReachableUrls(
  environment: EnvironmentPresentation & { readonly environmentId: EnvironmentId },
  connect: ReadonlyMap<string, RelayDiscoveredEnvironment>,
): ReadonlyArray<string> {
  const reported = (environment.serverConfig?.directEndpoints ?? []).map(
    (endpoint) => endpoint.httpBaseUrl,
  );
  const routes = connectionRoutes(environment.entry).flatMap((route) => {
    const url = route.target._tag === "RelayConnectionTarget" ? null : routeHttpBaseUrl(route);
    return url === null ? [] : [url];
  });
  const relay = connect.get(environment.environmentId)?.environment.endpoint;
  return [
    ...new Set([...reported, ...routes, ...(relay === undefined ? [] : [relay.httpBaseUrl])]),
  ].filter((url) => !isLoopbackUrl(url));
}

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
  readonly sharedSsh?: ReadonlyArray<SharedSshLinkCandidate>;
}): ReadonlyArray<LinkableMachine> {
  const linkedIds = new Set(
    input.links.flatMap((link) => (link.status === "expired" ? [] : [link.environmentId])),
  );
  const envById = new Map(input.environments.map((env) => [env.environmentId, env]));
  const bridgeUrlsFor = (viaEnvironmentId: EnvironmentId, bridgeId: SshBridgeId) => {
    if (input.threadEnvironmentId === viaEnvironmentId) {
      return [`${SSH_BRIDGE_INTERNAL_SCHEME}${bridgeId}`];
    }
    const viaEnv = envById.get(viaEnvironmentId);
    const viaUrls = (
      viaEnv !== undefined
        ? environmentReachableUrls(viaEnv, input.connect)
        : (() => {
            const relay = input.connect.get(viaEnvironmentId)?.environment.endpoint;
            return relay !== undefined && !isLoopbackUrl(relay.httpBaseUrl)
              ? [relay.httpBaseUrl]
              : [];
          })()
    ).filter(isPeerLinkableDirectUrl);
    const prefix = buildSshBridgePathPrefix(bridgeId);
    return viaUrls.map((url) => environmentEndpointUrl(url, prefix));
  };

  const scoreBridgeOption = (option: {
    readonly viaEnvironmentId: EnvironmentId;
    readonly viaLabel: string;
    readonly bridgeId: SshBridgeId;
  }) => {
    const urls = bridgeUrlsFor(option.viaEnvironmentId, option.bridgeId);
    const directFromHost = input.threadEnvironmentId === option.viaEnvironmentId;
    const viaConnected = input.environments.some(
      (env) =>
        env.environmentId === option.viaEnvironmentId && env.connection.phase === "connected",
    );
    // Prefer local host (`ssh-bridge://`), then connected relays with peer-linkable URLs.
    const score = (urls.length > 0 ? 4 : 0) + (directFromHost ? 2 : 0) + (viaConnected ? 1 : 0);
    return { ...option, urls, directFromHost, viaConnected, score };
  };

  const bestSharedByEnvId = new Map<
    EnvironmentId,
    ReturnType<typeof scoreBridgeOption> & { readonly candidate: SharedSshLinkCandidate }
  >();
  for (const candidate of input.sharedSsh ?? []) {
    const envId = candidate.item.environmentId;
    if (envId === null || envId === input.threadEnvironmentId) continue;
    const ranked = {
      ...scoreBridgeOption({
        viaEnvironmentId: candidate.viaEnvironmentId,
        viaLabel: candidate.viaLabel,
        bridgeId: candidate.item.bridgeId,
      }),
      candidate,
    };
    const prev = bestSharedByEnvId.get(envId);
    if (prev === undefined || ranked.score > prev.score) {
      bestSharedByEnvId.set(envId, ranked);
    }
  }

  const saved = input.environments
    .filter((environment) => environment.environmentId !== input.threadEnvironmentId)
    .map((environment) => {
      const directUrls = environmentReachableUrls(environment, input.connect);
      const savedBridgeOptions = connectionRoutes(environment.entry).flatMap((route) =>
        Option.isSome(route.profile) && route.profile.value._tag === "BridgedConnectionProfile"
          ? [
              scoreBridgeOption({
                viaEnvironmentId: route.profile.value.viaEnvironmentId,
                viaLabel: route.profile.value.viaLabel,
                bridgeId: route.profile.value.bridgeId,
              }),
            ]
          : [],
      );
      const sharedBest = bestSharedByEnvId.get(environment.environmentId);
      const allBridgeOptions =
        sharedBest === undefined ? savedBridgeOptions : [...savedBridgeOptions, sharedBest];
      let bestBridge: ReturnType<typeof scoreBridgeOption> | null = null;
      for (const option of allBridgeOptions) {
        if (bestBridge === null || option.score > bestBridge.score) {
          bestBridge = option;
        }
      }
      // PeerLinks refuses plain-HTTP LAN endpoints, so ignore non-HTTPS/non-Tailscale
      // directEndpoints when deciding whether to route peer links over the SSH bridge.
      const linkableDirectUrls =
        bestBridge !== null ? directUrls.filter(isPeerLinkableDirectUrl) : directUrls;
      const chosenBridge = linkableDirectUrls.length === 0 ? bestBridge : null;
      return {
        environmentId: environment.environmentId,
        label: environment.entry.target.label,
        machine: resolveEnvironmentMachineKind(environment.serverConfig),
        connected: environment.connection.phase === "connected",
        connectOnly: false,
        linked: linkedIds.has(environment.environmentId),
        saved: { enabled: environment.entry.enabled, connection: environment.connection },
        urls: chosenBridge !== null ? chosenBridge.urls : directUrls,
        ...(chosenBridge !== null
          ? {
              bridge: {
                viaEnvironmentId: chosenBridge.viaEnvironmentId,
                viaLabel: chosenBridge.viaLabel,
                bridgeId: chosenBridge.bridgeId,
                directFromHost: chosenBridge.directFromHost,
                viaConnected: chosenBridge.viaConnected,
              },
            }
          : {}),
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
  const knownIds = new Set<string>([
    ...savedIds,
    ...connectOnly.map((machine) => machine.environmentId),
  ]);
  const sharedOnly: Array<LinkableMachine> = [];
  for (const [envId, { candidate, urls, viaConnected }] of bestSharedByEnvId) {
    if (knownIds.has(envId) || urls.length === 0) {
      continue;
    }
    knownIds.add(envId);
    sharedOnly.push({
      environmentId: envId,
      label: candidate.item.label,
      machine: candidate.item.machine ?? "linux",
      connected: false,
      connectOnly: false,
      linked: linkedIds.has(envId),
      saved: null,
      urls,
      bridge: {
        viaEnvironmentId: candidate.viaEnvironmentId,
        viaLabel: candidate.viaLabel,
        bridgeId: candidate.item.bridgeId,
        directFromHost: input.threadEnvironmentId === candidate.viaEnvironmentId,
        viaConnected,
      },
    });
  }
  return [...saved, ...connectOnly, ...sharedOnly];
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
    linked: machine?.linked ?? false,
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
          : connection.phase === "error" || connection.phase === "unsupported"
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
          | Pick<LinkableMachine, "environmentId" | "label" | "urls">
          | { readonly url: string };
        readonly access: AuthMcpClientAccess;
        readonly pairingCode: string;
        readonly bridgeToken?: string;
      }
    | { readonly type: "use-existing"; readonly environmentId: EnvironmentId }
    | { readonly type: "decline" },
): PeerLinkRequestAnswerInput | null {
  const base = { threadId: item.threadId, turnItemId: item.id };
  if (answer.type !== "link") return { ...base, answer };
  const pairingCode = answer.pairingCode.trim();
  if (pairingCode.length === 0) return null;
  const bridgeToken = answer.bridgeToken?.trim();
  const { target } = answer;
  if ("url" in target) {
    const url = target.url.trim();
    if (url.length === 0) return null;
    return {
      ...base,
      answer: {
        type: "link",
        urls: [url],
        access: answer.access,
        pairingCode,
        ...(bridgeToken ? { bridgeToken } : {}),
      },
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
      ...(bridgeToken ? { bridgeToken } : {}),
    },
  };
}

/** Failures whose message is written for the user and never echoes the request payload. */
const USER_FACING_FAILURE_TAGS = new Set([
  "PeerLinkRequestError",
  "PeerLinkError",
  "SshEnvironmentError",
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
