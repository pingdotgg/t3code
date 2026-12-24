import {
  AuthRelayConfigureScope,
  AuthRelayReadScope,
  AuthRelayWriteScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  connectReachabilityHelpUrl,
  type EnvironmentCloudLinkStateResult,
} from "@t3tools/contracts/environmentHttp";
import {
  allowsPreviewTunnel,
  isManagedSettingPath,
  managedCapabilityDenial,
  type ManagedPolicySummary,
} from "@t3tools/contracts/managedPolicy";
import type { RelayManagedEndpointProviderKind } from "@t3tools/contracts/relay";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { type M, msg, type Msg } from "gt-i18n";

import type { AccessEnvironment } from "./accessMatrix.ts";
import {
  cloudLinkChangeFailure,
  type createCloudLinkCommands,
  reconcileCloudLink,
} from "./cloudLink.ts";
import type { ConnectionCatalogEntry } from "./connection/catalog.ts";
import type { PreparedConnection } from "./connection/model.ts";
import type { EnvironmentPresentation } from "./connection/presentation.ts";
import { connectionRouteId, connectionRoutes, signsInThroughConnect } from "./connection/routes.ts";
import type { RefusedWrite } from "./environmentMatrix.ts";
import { managedRelaySessionAtom } from "./relay/index.ts";
import type { ScopedSwitch, SwitchTarget } from "./scopedSwitch.ts";
import { type AtomCommand, type AtomCommandResult, runAtomCommand } from "./state/runtime.ts";
import { cloudChangeReplacesLink, isManagedTunnelActive } from "./t3ConnectState.ts";

export type AccessSettingId = "approval" | "tunnel" | "preview" | "activity" | "webhooks";

/** The switches of Sharing & access in their order, with one line that says what each is for. */
export const ACCESS_SETTINGS: ReadonlyArray<{
  readonly id: AccessSettingId;
  readonly label: string | Msg;
  readonly description: string | Msg;
}> = [
  {
    id: "approval",
    label: msg("Require approval"),
    description: msg("New T3 Connect devices wait"),
  },
  {
    id: "tunnel",
    label: msg("Managed tunnel"),
    description: msg("Connect from any network"),
  },
  {
    id: "preview",
    label: msg("Preview tunnel"),
    description: msg("Open local servers elsewhere"),
  },
  {
    id: "activity",
    label: msg("Agent activity"),
    description: msg("Send it to your phones"),
  },
  {
    id: "webhooks",
    label: msg("Hold webhooks"),
    description: msg("Deliver them when it's back"),
  },
];

/** What the access settings of one environment are read from. */
export interface AccessSettingsEnvironment {
  readonly environment: AccessEnvironment;
  readonly config: EnvironmentPresentation["serverConfig"];
  /** Null until it has answered, and for a client that may not read it. */
  readonly link: EnvironmentCloudLinkStateResult | null;
  /** The first answer is still on its way. */
  readonly linkPending: boolean;
  readonly linkFailure: { readonly error: unknown; readonly retrying: boolean } | null;
  readonly relayProviderKind: RelayManagedEndpointProviderKind | undefined;
  readonly connection: TunnelUse;
}

/** Whether this client's connection depends on the environment's tunnel. */
export interface TunnelUse {
  /** The connection in use is the tunnel, so it closes with it. */
  readonly throughTunnel: boolean;
  /** This client can't connect, or stay connected, without it. */
  readonly needsTunnel: boolean;
}

export function tunnelUse(
  entry: ConnectionCatalogEntry,
  prepared: Pick<PreparedConnection, "target"> | null,
): TunnelUse {
  if (prepared === null) return { throughTunnel: false, needsTunnel: false };
  if (prepared.target._tag === "RelayConnectionTarget") {
    return { throughTunnel: true, needsTunnel: true };
  }
  const routes = connectionRoutes(entry);
  const activeId = connectionRouteId(prepared.target);
  const active = routes.find(({ target }) => connectionRouteId(target) === activeId);
  // Addresses learned from T3 Connect sign in through it, so they stop working too.
  return {
    throughTunnel: false,
    needsTunnel: signsInThroughConnect(active) && routes.every(signsInThroughConnect),
  };
}

export function createAccessSettingsAtom(input: {
  readonly accessEnvironmentsAtom: Atom.Atom<ReadonlyArray<AccessEnvironment>>;
  readonly presentationsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, EnvironmentPresentation>>;
  readonly preparedConnectionValueAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<Option.Option<PreparedConnection>>;
  readonly linkStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<EnvironmentCloudLinkStateResult, unknown>>;
  readonly relayDiscoveryAtom: Atom.Atom<{
    readonly environments: ReadonlyMap<
      string,
      {
        readonly environment: {
          readonly endpoint: { readonly providerKind: RelayManagedEndpointProviderKind };
        };
      }
    >;
  }>;
  /** False in a build without T3 Connect. */
  readonly cloudConfigured: () => boolean;
}): Atom.Atom<ReadonlyArray<AccessSettingsEnvironment>> {
  return Atom.make((get) => {
    const discovery = get(input.relayDiscoveryAtom).environments;
    return get(input.accessEnvironmentsAtom).flatMap((environment): AccessSettingsEnvironment[] => {
      const { environmentId, online, scopes } = environment;
      const presentation = get(input.presentationsAtom).get(environmentId);
      if (!online || presentation === undefined) return [];
      const result =
        input.cloudConfigured() && scopes?.includes(AuthRelayReadScope)
          ? get(input.linkStateAtom(environmentId))
          : null;
      return [
        {
          environment,
          config: presentation.serverConfig,
          link:
            result === null || result._tag === "Failure"
              ? null
              : AsyncResult.getOrElse(result, () => null),
          linkPending: result?._tag === "Initial",
          linkFailure:
            result?._tag === "Failure"
              ? { error: Cause.squash(result.cause), retrying: result.waiting }
              : null,
          relayProviderKind: discovery.get(environmentId)?.environment.endpoint.providerKind,
          connection: tunnelUse(
            presentation.entry,
            Option.getOrNull(get(input.preparedConnectionValueAtom(environmentId))),
          ),
        },
      ];
    });
  }).pipe(Atom.withLabel("access-settings"));
}

const policyLock = (
  policy: ManagedPolicySummary | undefined,
  capability: Parameters<typeof managedCapabilityDenial>[1],
  setting?: keyof ServerSettingsPatch,
): string | Msg | null =>
  policy !== undefined &&
  (managedCapabilityDenial(policy, capability) !== undefined ||
    (setting !== undefined && isManagedSettingPath(policy, setting)))
    ? msg`Managed by ${{ organization: policy.organization }}.`
    : null;

const NOT_YOURS = msg("You don't have permission");
const HOST_ONLY = msg("Turn it on at the computer");

/**
 * An environment's value for a switch, or null where the switch means nothing: an older server
 * without the setting, no tunnel to approve devices or hold webhooks for, or no answer yet.
 */
export function accessSettingTarget(
  id: AccessSettingId,
  input: AccessSettingsEnvironment,
): SwitchTarget<AccessEnvironment> | null {
  const { environment, config, link, relayProviderKind } = input;
  const scopes = environment.scopes ?? [];
  const both = (on: boolean, blocked: string | Msg | null) => ({
    environment,
    on,
    blocked: { on: blocked, off: blocked },
  });
  if (id === "preview") {
    return config?.environment.capabilities.previewTunnelSetting === true
      ? both(
          allowsPreviewTunnel(config),
          policyLock(config.managedPolicy, "previewTunnel", "enablePreviewTunnel") ??
            (environment.canWrite ? null : NOT_YOURS),
        )
      : null;
  }
  if (link === null) return null;
  const denied = policyLock(config?.managedPolicy, "connect");
  const tunnel = isManagedTunnelActive(link, relayProviderKind);
  const publish = link.publishAgentActivity;
  const relay = scopes.includes(AuthRelayWriteScope) ? null : NOT_YOURS;
  // Only a session with the relay configuration permission can link, and phones rarely have it.
  const relinks = (desired: { readonly managedTunnel: boolean; readonly publish: boolean }) =>
    !scopes.includes(AuthRelayConfigureScope) &&
    cloudChangeReplacesLink(link, relayProviderKind, desired);
  switch (id) {
    case "approval": {
      const on = config?.settings.requireConnectDeviceApproval;
      // Older servers list no devices and can't hold one back.
      if (on === undefined || !tunnel || environment.lists?.connectDevices === null) return null;
      return both(
        on,
        policyLock(config?.managedPolicy, "connect", "requireConnectDeviceApproval") ??
          (environment.canWrite ? null : NOT_YOURS),
      );
    }
    case "tunnel":
      return {
        environment,
        on: tunnel,
        blocked: {
          on: denied ?? relay ?? (relinks({ managedTunnel: true, publish }) ? HOST_ONLY : null),
          // Keeping activity on means a new link, which can't be finished through the old tunnel.
          off:
            relay ??
            (publish && denied !== null
              ? denied
              : publish &&
                  (input.connection.throughTunnel || relinks({ managedTunnel: false, publish }))
                ? msg("Turn off Agent activity first")
                : null),
        },
      };
    case "activity":
      return {
        environment,
        on: publish,
        blocked: {
          on:
            denied ??
            relay ??
            (relinks({ managedTunnel: tunnel, publish: true }) ? HOST_ONLY : null),
          off: denied ?? relay,
        },
      };
    case "webhooks":
      return tunnel && link.holdWebhooksWhileOffline !== undefined
        ? both(link.holdWebhooksWhileOffline, denied ?? relay)
        : null;
  }
}

/** Whether a switch has something to show; "checking" keeps its place until that is known. */
export function accessSettingPresence(
  id: AccessSettingId,
  settings: ReadonlyArray<AccessSettingsEnvironment>,
): "hidden" | "checking" | "shown" {
  if (settings.some((entry) => accessSettingTarget(id, entry) !== null)) return "shown";
  return (id === "tunnel" || id === "activity") && settings.some(({ linkPending }) => linkPending)
    ? "checking"
    : "hidden";
}

/** Asked before a tunnel goes away that this client needs or can't turn on again, or null. */
export function tunnelOffQuestion(
  environments: ReadonlyArray<AccessSettingsEnvironment>,
  resolve: M,
): { readonly title: string; readonly message: string; readonly confirm: string } | null {
  const names = (list: ReadonlyArray<AccessSettingsEnvironment>) =>
    list.map(({ environment }) => environment.label).join(", ");
  const lost = environments.filter(({ connection }) => connection.needsTunnel);
  const final = environments.filter(
    ({ environment }) => !environment.scopes?.includes(AuthRelayConfigureScope),
  );
  if (lost.length === 0 && final.length === 0) return null;
  return {
    title: resolve(msg("Turn off the managed tunnel?")),
    message: [
      ...(lost.length === 0
        ? []
        : [resolve(msg`This device loses its connection to ${{ environments: names(lost) }}.`)]),
      ...(final.length === 0
        ? []
        : [
            resolve(
              msg`You can't turn it back on from here for ${{ environments: names(final) }}.`,
            ),
          ]),
    ].join(" "),
    confirm: resolve(msg("Turn off")),
  };
}

/** Tunnels that are on but that other devices can't get through. */
export const tunnelProblems = (
  environments: ReadonlyArray<AccessSettingsEnvironment>,
  resolve: M,
): ReadonlyArray<{
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly message: string;
  readonly helpUrl: string;
}> =>
  environments.flatMap(({ environment: { environmentId, label }, link, relayProviderKind }) => {
    const found = link?.reachability;
    if (
      !link ||
      found?.status !== "unreachable" ||
      !isManagedTunnelActive(link, relayProviderKind)
    ) {
      return [];
    }
    return [
      {
        environmentId,
        label,
        message: [found.reason, found.hint, resolve(msg`Fix: ${{ fix: found.fix }}`)]
          .filter(Boolean)
          .join("\n\n"),
        helpUrl: connectReachabilityHelpUrl(found.cause),
      },
    ];
  });

/** A switch being saved, or saved and not reported back by every environment yet. */
export interface PendingAccessSwitch {
  readonly on: boolean;
  readonly busy: boolean;
  readonly environments: ReadonlyArray<AccessEnvironment>;
}

/**
 * Where a tap writes. An environment that was just saved can still report its old value, so undoing
 * the pick includes it.
 */
export function accessSwitchWrites(
  state: ScopedSwitch<AccessEnvironment>,
  pending: PendingAccessSwitch | null,
  on: boolean,
): ReadonlyArray<AccessEnvironment> {
  const writes = state.writes(on);
  if (pending === null || pending.on === on) return writes;
  const ids = new Set(writes.map(({ environmentId }) => environmentId));
  return [
    ...writes,
    ...pending.environments.filter(({ environmentId }) => !ids.has(environmentId)),
  ];
}

const quiet = { reportFailure: false } as const;

/** Resolves once the atom is no longer reading, whether that worked or not. */
const settled = <A, E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
) => Effect.runPromiseExit(AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true }));

/** The writes behind the switches, each for one environment. */
export function createAccessSettingWriter(app: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly settingsAtom: Atom.Atom<ReadonlyArray<AccessSettingsEnvironment>>;
  readonly linkStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<EnvironmentCloudLinkStateResult, unknown>>;
  readonly commands: Pick<
    ReturnType<typeof createCloudLinkCommands>,
    "link" | "unlink" | "updatePreferences"
  >;
  readonly updateSettings: AtomCommand<
    {
      readonly environmentId: EnvironmentId;
      readonly input: { readonly patch: ServerSettingsPatch };
    },
    unknown,
    unknown
  >;
  readonly refreshRelayEnvironments: AtomCommand<void, unknown, unknown>;
  readonly onTunnelsChanged: () => void;
}) {
  const { registry, commands } = app;
  const read = (environmentId: EnvironmentId) =>
    registry
      .get(app.settingsAtom)
      .find(({ environment }) => environment.environmentId === environmentId);
  const refreshLink = (environmentId: EnvironmentId) =>
    registry.refresh(app.linkStateAtom(environmentId));
  /** Reads the links again when the page is shown, unless a read is still on its way. */
  const refreshLinks = () => {
    for (const { environment, link, linkFailure } of registry.get(app.settingsAtom)) {
      const { environmentId } = environment;
      if (link === null && linkFailure === null) continue;
      if (!registry.get(app.linkStateAtom(environmentId)).waiting) refreshLink(environmentId);
    }
  };
  const linkWrites = new Map<EnvironmentId, Promise<unknown>>();
  /**
   * A link write sends the settings it doesn't change too, so it waits for the one before it and
   * then for a fresh read. Otherwise it could put back what another switch or device changed.
   */
  const withFreshLink = <A>(environmentId: EnvironmentId, run: () => Promise<A>): Promise<A> => {
    const next = (linkWrites.get(environmentId) ?? Promise.resolve()).then(async () => {
      const atom = app.linkStateAtom(environmentId);
      const release = registry.mount(atom);
      try {
        registry.refresh(atom);
        await settled(registry, atom);
        return await run();
      } finally {
        release();
      }
    });
    linkWrites.set(
      environmentId,
      next.catch(() => undefined),
    );
    return next;
  };
  const write = (
    id: AccessSettingId,
    environment: Pick<AccessEnvironment, "environmentId" | "label">,
    on: boolean,
    resolve: M,
  ) =>
    id === "approval" || id === "preview"
      ? writeNow(id, environment, on, resolve)
      : withFreshLink(environment.environmentId, () => writeNow(id, environment, on, resolve));
  const writeNow = async (
    id: AccessSettingId,
    { environmentId, label }: Pick<AccessEnvironment, "environmentId" | "label">,
    on: boolean,
    resolve: M,
  ): Promise<AtomCommandResult<unknown, unknown> | RefusedWrite> => {
    const current = read(environmentId);
    if (current === undefined) return { refused: msg`${{ environment: label }} isn't connected.` };
    const target = accessSettingTarget(id, current);
    const blocked = on ? target?.blocked.on : target?.blocked.off;
    if (blocked != null) return { refused: blocked };
    if (id === "approval" || id === "preview") {
      return runAtomCommand(
        registry,
        app.updateSettings,
        {
          environmentId,
          input: {
            patch:
              id === "approval"
                ? { requireConnectDeviceApproval: on }
                : { enablePreviewTunnel: on },
          },
        },
        quiet,
      );
    }
    const { link, relayProviderKind } = current;
    if (link === null) {
      return { refused: msg("Wait until the current T3 Connect settings can be read.") };
    }
    const hasScope = (scope: NonNullable<AccessEnvironment["scopes"]>[number]) =>
      read(environmentId)?.environment.scopes?.includes(scope) === true;
    const change = await reconcileCloudLink(
      {
        environmentId,
        desired: {
          managedTunnel: id === "tunnel" ? on : isManagedTunnelActive(link, relayProviderKind),
          publish: id === "activity" ? on : link.publishAgentActivity,
          ...(id === "webhooks" ? { holdWebhooksWhileOffline: on } : {}),
        },
        relayProviderKind,
        throughTunnel: id === "tunnel" && !on && current.connection.throughTunnel,
      },
      {
        resolve,
        hasScope,
        canConfigureRelay: () => hasScope(AuthRelayConfigureScope),
        readState: () =>
          AsyncResult.getOrElse(registry.get(app.linkStateAtom(environmentId)), () => null),
        refreshState: () => refreshLink(environmentId),
        readClerkToken: async () => {
          const session = registry.get(managedRelaySessionAtom);
          return session === null ? null : Effect.runPromise(session.readClerkToken());
        },
        link: (input) => runAtomCommand(registry, commands.link, input, quiet),
        unlink: (input) => runAtomCommand(registry, commands.unlink, input, quiet),
        updatePreferences: (input) =>
          runAtomCommand(registry, commands.updatePreferences, input, quiet),
        refreshRelayEnvironments: () =>
          runAtomCommand(registry, app.refreshRelayEnvironments, undefined, quiet),
        onTunnelsChanged: app.onTunnelsChanged,
      },
    );
    const failure = cloudLinkChangeFailure(change, resolve);
    return failure === null ? AsyncResult.success(true) : { refused: failure };
  };
  return { write, refreshLink, refreshLinks };
}
