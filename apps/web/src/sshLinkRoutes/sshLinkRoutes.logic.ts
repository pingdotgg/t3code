import { sshTargetKey } from "@t3tools/client-runtime/connection";
import type {
  AuthMcpClientAccess,
  DesktopSshEnvironmentTarget,
  EnvironmentId,
  PeerLinkSummary,
  SshLinkRoute,
  SshLinkRouteReason,
} from "@t3tools/contracts";

type SshLinkPlanEnvironment = {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connected: boolean;
  readonly offersLinkedEnvironments: boolean;
  readonly sshTargetKey: string | null;
  readonly canLink: boolean;
};

type SshLinkPlanLink = Pick<PeerLinkSummary, "environmentId" | "urls" | "status" | "access">;

type SshLinkPlanInput = {
  readonly enabled: boolean;
  readonly routes: ReadonlyArray<SshLinkRoute>;
  readonly localEnvironmentId: EnvironmentId | null;
  readonly environments: ReadonlyArray<SshLinkPlanEnvironment>;
  readonly links: ReadonlyMap<EnvironmentId, ReadonlyArray<SshLinkPlanLink> | "loading">;
  readonly inFlight: ReadonlySet<string>;
  readonly failures: ReadonlyMap<string, string>;
};

export type SshLinkPair = {
  readonly routeKey: string;
  readonly holder: EnvironmentId;
  readonly peer: EnvironmentId;
  readonly url: string;
};

export type SshLinkAction =
  | { readonly _tag: "Link"; readonly pair: SshLinkPair }
  | { readonly _tag: "Replace"; readonly pair: SshLinkPair; readonly access: AuthMcpClientAccess };

export type SshMachineLinkStatus = {
  readonly routeKey: string;
  readonly environmentId: EnvironmentId | null;
  readonly label: string;
  readonly state:
    | "route-unavailable"
    | "route-starting"
    | "no-route"
    | "not-connected"
    | "linked-environments-off"
    | "no-permission"
    | "linking"
    | "linked"
    | "failed";
  readonly reason?: SshLinkRouteReason;
  readonly failedMessage?: string;
};

export const routeLinkUrl = (port: number): string => `http://127.0.0.1:${port}`;

export const pairKey = (pair: SshLinkPair): string =>
  JSON.stringify([pair.routeKey, pair.holder, pair.peer, pair.url]);

const withoutTrailingSlashes = (url: string) => url.replace(/\/+$/, "");

type PairState = "linked" | "loading" | "in-flight" | "failed" | SshLinkAction;

function evaluatePair(
  pair: SshLinkPair,
  previousPorts: ReadonlyArray<number>,
  input: SshLinkPlanInput,
): PairState {
  const key = pairKey(pair);
  if (input.failures.has(key)) return "failed";
  const links = input.links.get(pair.holder);
  if (links === undefined || links === "loading") return "loading";
  const live = links.filter(
    (link) => link.environmentId === pair.peer && link.status !== "expired",
  );
  const firstLive = live[0];
  const wanted = withoutTrailingSlashes(pair.url);
  const urls = live.flatMap((link) => link.urls.map(withoutTrailingSlashes));
  if (urls.includes(wanted)) return "linked";
  const previous = new Set(previousPorts.map((port) => routeLinkUrl(port)));
  const replaceable = urls.length > 0 && urls.every((url) => previous.has(url));
  if (firstLive !== undefined && !replaceable) return "linked";
  if (input.inFlight.has(key)) return "in-flight";
  return firstLive === undefined
    ? { _tag: "Link", pair }
    : { _tag: "Replace", pair, access: firstLive.access };
}

const routeLabel = (target: DesktopSshEnvironmentTarget) =>
  target.alias.trim() || target.hostname.trim();

export function planSshLinks(input: SshLinkPlanInput): {
  readonly actions: ReadonlyArray<SshLinkAction>;
  readonly machines: ReadonlyArray<SshMachineLinkStatus>;
} {
  const actions: Array<SshLinkAction> = [];
  const machines: Array<SshMachineLinkStatus> = [];
  const local =
    input.localEnvironmentId === null
      ? undefined
      : input.environments.find(
          (environment) => environment.environmentId === input.localEnvironmentId,
        );
  const inactiveReason: SshLinkRouteReason | null = !input.enabled
    ? "disabled"
    : input.localEnvironmentId === null
      ? "no-local-server"
      : null;
  const routeTargetKeys = new Set<string>();

  for (const route of input.routes) {
    const targetKey = sshTargetKey(route.target);
    routeTargetKeys.add(targetKey);
    const matches = input.environments.filter(
      (environment) => environment.sshTargetKey === targetKey,
    );
    const environment = matches.find((match) => match.connected) ?? matches[0];
    const machine = {
      routeKey: route.key,
      environmentId: environment?.environmentId ?? null,
      label: environment?.label ?? routeLabel(route.target),
    };

    if (inactiveReason !== null) {
      machines.push({ ...machine, state: "route-unavailable", reason: inactiveReason });
      continue;
    }
    if (route.status === "starting") {
      machines.push({ ...machine, state: "route-starting" });
      continue;
    }
    if (route.status === "unavailable") {
      machines.push({ ...machine, state: "route-unavailable", reason: route.reason });
      continue;
    }
    if (environment === undefined || !environment.connected || !local?.connected) {
      machines.push({ ...machine, state: "not-connected" });
      continue;
    }
    if (!environment.offersLinkedEnvironments || !local.offersLinkedEnvironments) {
      machines.push({ ...machine, state: "linked-environments-off" });
      continue;
    }
    if (!environment.canLink || !local.canLink) {
      machines.push({ ...machine, state: "no-permission" });
      continue;
    }

    const pairs: ReadonlyArray<readonly [SshLinkPair, ReadonlyArray<number>]> = [
      [
        {
          routeKey: route.key,
          holder: local.environmentId,
          peer: environment.environmentId,
          url: routeLinkUrl(route.localPort),
        },
        route.previousLocalPorts,
      ],
      [
        {
          routeKey: route.key,
          holder: environment.environmentId,
          peer: local.environmentId,
          url: routeLinkUrl(route.remotePort),
        },
        route.previousRemotePorts,
      ],
    ];
    const states = pairs.map(([pair, previousPorts]) => evaluatePair(pair, previousPorts, input));
    for (const state of states) {
      if (typeof state !== "string") actions.push(state);
    }

    const failedIndex = states.indexOf("failed");
    if (failedIndex !== -1) {
      const failedMessage = input.failures.get(pairKey(pairs[failedIndex]![0]));
      machines.push({
        ...machine,
        state: "failed",
        ...(failedMessage === undefined ? {} : { failedMessage }),
      });
    } else {
      machines.push({
        ...machine,
        state: states.every((state) => state === "linked") ? "linked" : "linking",
      });
    }
  }

  for (const environment of input.environments) {
    if (
      !environment.connected ||
      environment.sshTargetKey === null ||
      routeTargetKeys.has(environment.sshTargetKey)
    ) {
      continue;
    }
    machines.push({
      routeKey: environment.sshTargetKey,
      environmentId: environment.environmentId,
      label: environment.label,
      state: inactiveReason === null ? "no-route" : "route-unavailable",
      ...(inactiveReason === null ? {} : { reason: inactiveReason }),
    });
  }

  return { actions, machines };
}
