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
import type { ServerIrohFailure } from "@t3tools/contracts/server";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import { isIrohLocalHost } from "@t3tools/shared/irohUrl";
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
import {
  type EnvironmentWriteOutcome,
  type RefusedWrite,
  writeToEnvironments,
} from "./environmentMatrix.ts";
import { managedRelaySessionAtom } from "./relay/index.ts";
import type { SwitchTarget } from "./scopedSwitch.ts";
import { type AtomCommand, type AtomCommandResult, runAtomCommand } from "./state/runtime.ts";
import { cloudChangeReplacesLink, isManagedTunnelActive } from "./t3ConnectState.ts";

export type AccessSettingId = "approval" | "tunnel" | "iroh" | "preview" | "activity" | "webhooks";

/** Switches that are one server setting. The others are part of the T3 Connect link. */
const SERVER_SETTINGS = {
  approval: "requireConnectDeviceApproval",
  iroh: "irohEnabled",
  preview: "enablePreviewTunnel",
} as const satisfies Partial<Record<AccessSettingId, keyof ServerSettingsPatch>>;

const isServerSetting = (id: AccessSettingId): id is keyof typeof SERVER_SETTINGS =>
  id in SERVER_SETTINGS;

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
    id: "iroh",
    label: msg("Iroh tunnel"),
    description: msg("Any network, no T3 Connect"),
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
  /** Values picked here that the environment hasn't reported back yet. */
  readonly pending?: ReadonlyMap<
    AccessSettingId,
    { readonly on: boolean; readonly saving: boolean }
  >;
}

/** The iroh address an environment reports, once its tunnel is on and running. */
export function irohTunnelAddress(config: AccessSettingsEnvironment["config"]): string | null {
  return config?.directEndpoints?.find((endpoint) => endpoint.kind === "iroh")?.httpBaseUrl ?? null;
}

/** The environments whose iroh tunnel is on and whose pairing link this client may create. */
export function irohTunnelEnvironments(
  environments: ReadonlyArray<AccessSettingsEnvironment>,
): ReadonlyArray<AccessSettingsEnvironment> {
  return environments.filter(
    ({ environment, config }) => environment.canCreateLink && irohTunnelAddress(config) !== null,
  );
}

/**
 * A switch's new value, shown from the tap on. Once saved it applies only while the environment
 * still reports `settledOver`, the state from before, so the row changes once and not twice.
 */
interface PendingAccessChange {
  readonly save: object;
  readonly id: AccessSettingId;
  readonly environmentId: EnvironmentId;
  readonly on: boolean;
  readonly settledOver?: unknown;
}

const pendingAccessChangesAtom = Atom.make<ReadonlyArray<PendingAccessChange>>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("access-settings:pending"),
);

/** What a switch is read from, by identity: it is replaced when the environment reports again. */
const settingSource = (id: AccessSettingId, { config, link }: AccessSettingsEnvironment): unknown =>
  isServerSetting(id) ? (config?.settings ?? null) : link;

function withPendingChanges(
  entry: AccessSettingsEnvironment,
  changes: ReadonlyArray<PendingAccessChange>,
): AccessSettingsEnvironment {
  const pending = changes.flatMap((change) =>
    change.environmentId === entry.environment.environmentId &&
    (!("settledOver" in change) || change.settledOver === settingSource(change.id, entry))
      ? [[change.id, { on: change.on, saving: !("settledOver" in change) }] as const]
      : [],
  );
  return pending.length === 0 ? entry : { ...entry, pending: new Map(pending) };
}

/** What this client's connection depends on. */
export interface TunnelUse {
  readonly throughIroh: boolean;
  /** The connection in use is the tunnel, so it closes with it. */
  readonly throughTunnel: boolean;
  /** This client can't connect, or stay connected, without it. */
  readonly needsTunnel: boolean;
}

export function tunnelUse(
  entry: ConnectionCatalogEntry,
  prepared: Pick<PreparedConnection, "target" | "httpBaseUrl" | "routeKind"> | null,
): TunnelUse {
  if (prepared === null) return { throughIroh: false, throughTunnel: false, needsTunnel: false };
  if (prepared.target._tag === "RelayConnectionTarget") {
    return { throughIroh: false, throughTunnel: true, needsTunnel: true };
  }
  const routes = connectionRoutes(entry);
  const activeId = connectionRouteId(prepared.target);
  const active = routes.find(({ target }) => connectionRouteId(target) === activeId);
  // Addresses learned from T3 Connect sign in through it, so they stop working too.
  return {
    // `t3 iroh connect` serves a browser from `<start of the key>.localhost`.
    throughIroh:
      prepared.routeKind === "iroh" || isIrohLocalHost(new URL(prepared.httpBaseUrl).hostname),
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
    const changes = get(pendingAccessChangesAtom);
    return get(input.accessEnvironmentsAtom).flatMap((environment): AccessSettingsEnvironment[] => {
      const { environmentId, online, scopes } = environment;
      const presentation = get(input.presentationsAtom).get(environmentId);
      if (!online || presentation === undefined) return [];
      const result =
        input.cloudConfigured() && scopes?.includes(AuthRelayReadScope)
          ? get(input.linkStateAtom(environmentId))
          : null;
      return [
        withPendingChanges(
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
          changes,
        ),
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
  const target = reportedTarget(id, input);
  const picked = input.pending?.get(id);
  return target === null || picked === undefined ? target : { ...target, on: picked.on };
}

export const isAccessSettingSaving = (
  id: AccessSettingId,
  settings: ReadonlyArray<AccessSettingsEnvironment>,
): boolean => settings.some(({ pending }) => pending?.get(id)?.saving === true);

function reportedTarget(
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
  if (id === "iroh") {
    return config?.environment.capabilities.irohSetting === true
      ? both(
          config.settings.irohEnabled,
          policyLock(config.managedPolicy, "remoteClients", "irohEnabled") ??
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

/** Asked before a switch goes off that this client is connected through, or null. */
export function accessSettingOffQuestion(
  id: AccessSettingId,
  environments: ReadonlyArray<AccessSettingsEnvironment>,
  resolve: M,
): ReturnType<typeof tunnelOffQuestion> {
  if (id === "tunnel") return tunnelOffQuestion(environments, resolve);
  if (id !== "iroh") return null;
  const lost = environments.filter(({ connection }) => connection.throughIroh);
  if (lost.length === 0) return null;
  const names = lost.map(({ environment }) => environment.label).join(", ");
  return {
    title: resolve(msg("Turn off the iroh tunnel?")),
    message: resolve(
      msg`You're connected to ${{ environments: names }} this way, so this device will disconnect.`,
    ),
    confirm: resolve(msg("Turn off")),
  };
}

/** Why a switch that is on does nothing, or null while it works. */
export function accessSettingProblem(
  id: AccessSettingId,
  environments: ReadonlyArray<AccessSettingsEnvironment>,
  resolve: M,
): string | null {
  if (id !== "iroh") return null;
  const failed = (reason: ServerIrohFailure) =>
    environments
      .filter(
        (entry) =>
          entry.config?.irohFailure === reason && accessSettingTarget("iroh", entry)?.on === true,
      )
      .map(({ environment }) => environment.label)
      .join(", ");
  const start = failed("start");
  const settings = failed("settings");
  const lines = [
    ...(start === ""
      ? []
      : [
          resolve(
            msg`Couldn't start on ${{ environments: start }}. Trying again every 30 seconds.`,
          ),
        ]),
    ...(settings === ""
      ? []
      : [
          resolve(
            msg`Couldn't start on ${{ environments: settings }}. Check irohRelayUrls in the settings file there.`,
          ),
        ]),
  ];
  return lines.length === 0 ? null : lines.join("\n");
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
    isServerSetting(id)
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
    if (isServerSetting(id)) {
      return runAtomCommand(
        registry,
        app.updateSettings,
        {
          environmentId,
          input: {
            patch: { [SERVER_SETTINGS[id]]: on },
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
  /** Shows the new value at once, saves it, and settles all environments in one step. */
  const save = async (
    id: AccessSettingId,
    environments: ReadonlyArray<AccessEnvironment>,
    on: boolean,
    resolve: M,
  ): Promise<EnvironmentWriteOutcome<AccessEnvironment>> => {
    const key = {};
    const ids = new Set(environments.map(({ environmentId }) => environmentId));
    registry.update(pendingAccessChangesAtom, (changes) => [
      ...changes.filter((change) => change.id !== id || !ids.has(change.environmentId)),
      ...[...ids].map((environmentId) => ({ save: key, id, environmentId, on })),
    ]);
    // One that reported the new value meanwhile is done: what it reports after that is newer.
    const reported = new Set<EnvironmentId>();
    const release = registry.subscribe(app.settingsAtom, (entries) => {
      for (const entry of entries) {
        if (reportedTarget(id, entry)?.on === on) reported.add(entry.environment.environmentId);
      }
    });
    let saved: ReadonlyArray<AccessEnvironment> = [];
    try {
      const outcome = await writeToEnvironments(environments, (environment) =>
        write(id, environment, on, resolve),
      );
      ({ saved } = outcome);
      return outcome;
    } finally {
      release();
      registry.update(pendingAccessChangesAtom, (changes) =>
        changes.flatMap((change) => {
          if (change.save !== key) return [change];
          const entry = read(change.environmentId);
          return entry === undefined ||
            reported.has(change.environmentId) ||
            !saved.some(({ environmentId }) => environmentId === change.environmentId) ||
            reportedTarget(id, entry)?.on === on
            ? []
            : [{ ...change, settledOver: settingSource(id, entry) }];
        }),
      );
    }
  };
  return { save, refreshLink, refreshLinks };
}
