// Which hosts a telemetry choice made in the web or desktop app applies to. Pure planning first,
// then the runner. The rules: a choice lowers every connected host the user can change, raises
// only the hosts the user selected, and a background sync never raises anything.

import {
  AuthSettingsWriteScope,
  sessionGrantsScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  ServerConfig,
  ServerSetTelemetryTierInput,
  ServerTelemetryStatus,
} from "@t3tools/contracts/server";
import {
  isTelemetryTierBelow,
  lowerTelemetryTier,
  type TelemetryTier,
} from "@t3tools/contracts/settings";
import { msg } from "gt-i18n";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { EnvironmentPresentation } from "./connection/presentation.ts";
import { type AtomCommand, runAtomCommand } from "./state/runtime.ts";

export const TIERS = ["off", "minimal", "full"] as const satisfies ReadonlyArray<TelemetryTier>;

export const TIER_LABELS = {
  off: msg({ context: "telemetry level" })`Off`,
  minimal: msg({ context: "telemetry level" })`Minimal`,
  full: msg({ context: "telemetry level" })`Full`,
};

export const TIER_DESCRIPTIONS = {
  off: msg("Sends no usage data, error reports or diagnostics."),
  minimal: msg("Sends basic usage data, such as the providers and models you use."),
  full: msg("Also sends error reports, performance data and custom model names."),
} satisfies Record<TelemetryTier, string>;

/** Shown before telemetry is turned off. */
export const OFF_CONFIRMATION = msg(
  "T3 Code is open source. Telemetry tells us how many people use it and which providers and models they use.",
);

/** A telemetry choice and when the user made it. A default nobody chose has no time. */
export interface TelemetryChoice {
  readonly tier: TelemetryTier;
  readonly updatedAt?: string | undefined;
}

/** This device's saved choice. `null` while it is unknown: not loaded yet, or unreadable. */
export type LocalTelemetryChoice = TelemetryChoice | null;

/**
 * Why a choice can or cannot reach a host. `locked`: a policy or the environment decides its
 * tier. `read_only`: this session cannot change its settings. `offline`: its level is unknown.
 * `unsupported`: a build from before the three tiers, which ignores a saved choice.
 */
export type TelemetryHostState = "editable" | "locked" | "read_only" | "offline" | "unsupported";

export interface TelemetryHost {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly state: TelemetryHostState;
  /**
   * The host's saved choice. Its tier and time come from one settings value, so a push that
   * carries only one of them can never pair a new time with an old tier.
   */
  readonly choice?: TelemetryChoice | undefined;
  /** What the host runs at, with any lock or pause. A push can bring it after `choice`. */
  readonly status?: ServerTelemetryStatus | undefined;
}

/** A host from its connection, its session's write access and its server config. */
export function describeTelemetryHost(input: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connected: boolean;
  readonly writable: boolean;
  readonly serverConfig: Pick<ServerConfig, "environment" | "observability" | "settings"> | null;
}): TelemetryHost {
  const { environmentId, label, serverConfig } = input;
  if (!input.connected || serverConfig === null) return { environmentId, label, state: "offline" };
  const status = serverConfig.observability.telemetry;
  if (status === undefined || serverConfig.environment.capabilities.telemetryTiers !== true) {
    return { environmentId, label, state: "unsupported" };
  }
  const { telemetryTier, telemetryTierUpdatedAt } = serverConfig.settings;
  return {
    environmentId,
    label,
    state: status.lockedBy !== undefined ? "locked" : input.writable ? "editable" : "read_only",
    choice: { tier: telemetryTier, updatedAt: telemetryTierUpdatedAt },
    status,
  };
}

/** The hosts of a client, from its connections and what each session may change. */
export const telemetryHostsAtom = (input: {
  readonly presentationsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, EnvironmentPresentation>>;
  readonly sessionStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<AuthSessionState, unknown>>;
}) =>
  Atom.make((get): ReadonlyArray<TelemetryHost> =>
    [...get(input.presentationsAtom)].map(([environmentId, presentation]) => {
      const session = AsyncResult.getOrElse(get(input.sessionStateAtom(environmentId)), () => null);
      return describeTelemetryHost({
        environmentId,
        label: presentation.entry.target.label,
        connected: presentation.connection.phase === "connected",
        writable: session !== null && sessionGrantsScope(session, AuthSettingsWriteScope),
        serverConfig: presentation.serverConfig,
      });
    }),
  );

/** Writes a tier to a host and answers the tier the host then has saved, or undefined on failure. */
export const telemetryHostWriter =
  (
    registry: AtomRegistry.AtomRegistry,
    command: AtomCommand<
      { readonly environmentId: EnvironmentId; readonly input: ServerSetTelemetryTierInput },
      ServerTelemetryStatus,
      unknown
    >,
  ) =>
  (environmentId: EnvironmentId, input: ServerSetTelemetryTierInput) =>
    runAtomCommand(registry, command, { environmentId, input }, { reportFailure: false }).then(
      (result) => (AsyncResult.isSuccess(result) ? result.value.configuredTier : undefined),
      () => undefined,
    );

/** Editable hosts where `tier` collects more than their saved choice. Each needs the user's yes. */
function hostsRaisedBy(
  tier: TelemetryTier,
  hosts: ReadonlyArray<TelemetryHost>,
): ReadonlyArray<TelemetryHost> {
  return hosts.filter(
    (host) =>
      host.state === "editable" &&
      host.choice !== undefined &&
      isTelemetryTierBelow(host.choice.tier, tier),
  );
}

/**
 * The hosts that choosing Full raises with this device. Full has no review unless one of them is
 * Off. A paused host is never one: its login shell can still opt it out.
 */
export const fullTelemetryTargets = (hosts: ReadonlyArray<TelemetryHost>) =>
  hostsRaisedBy("full", hosts).filter((host) => host.status?.paused !== true);

/** The hosts a review of `tier` offers to raise. Full never raises a paused host. */
export const reviewedRaises = (tier: TelemetryTier, hosts: ReadonlyArray<TelemetryHost>) =>
  tier === "full" ? fullTelemetryTargets(hosts) : hostsRaisedBy(tier, hosts);

/**
 * The raised hosts a review selects at first. None when the user lowers this device, because a
 * reduction must not raise anything by default. A paused host is never selected: its login shell
 * can still opt it out, so the user must name it.
 */
export function initialRaiseSelection(
  tier: TelemetryTier,
  local: TelemetryTier | null,
  hosts: ReadonlyArray<TelemetryHost>,
): ReadonlySet<EnvironmentId> {
  if (local !== null && isTelemetryTierBelow(tier, local)) return new Set();
  return new Set(
    hostsRaisedBy(tier, hosts)
      .filter((host) => host.status?.paused !== true)
      .map((host) => host.environmentId),
  );
}

export type TelemetryUnchangedReason =
  | Exclude<TelemetryHostState, "editable">
  /** Already at the chosen level. */
  | "same"
  /** The change would raise it and the user did not select it. */
  | "not_selected";

export interface TelemetryChangePlan {
  readonly tier: TelemetryTier;
  readonly writes: ReadonlyArray<{
    readonly host: TelemetryHost;
    /** The user selected this host to send more. The server refuses any other raise. */
    readonly raise: boolean;
  }>;
  readonly unchanged: ReadonlyArray<{
    readonly host: TelemetryHost;
    readonly reason: TelemetryUnchangedReason;
  }>;
}

/**
 * Plans an explicit choice. Every editable host follows it, except that a host it would raise is
 * written only when the user selected it.
 */
export function planTelemetryChange(
  tier: TelemetryTier,
  hosts: ReadonlyArray<TelemetryHost>,
  selectedRaises: ReadonlySet<EnvironmentId> = new Set(),
): TelemetryChangePlan {
  const writes: Array<TelemetryChangePlan["writes"][number]> = [];
  const unchanged: Array<TelemetryChangePlan["unchanged"][number]> = [];
  for (const host of hosts) {
    if (host.state !== "editable" || host.choice === undefined) {
      unchanged.push({ host, reason: host.state === "editable" ? "unsupported" : host.state });
      continue;
    }
    if (host.choice.tier === tier) {
      unchanged.push({ host, reason: "same" });
      continue;
    }
    const raise = isTelemetryTierBelow(host.choice.tier, tier);
    // Full never raises a paused host, so the preview and the write agree on it.
    const fullWhilePaused = tier === "full" && host.status?.paused === true;
    if (raise && (fullWhilePaused || !selectedRaises.has(host.environmentId))) {
      unchanged.push({ host, reason: "not_selected" });
      continue;
    }
    writes.push({ host, raise });
  }
  return { tier, writes, unchanged };
}

/**
 * What choosing `tier` needs, also when this device already has it: a host can still differ.
 * Off asks once when it stops anything. Full applies at once to this device and its targets,
 * and asks first when a target is Off. Minimal asks with the hosts listed when it sends more
 * from this device or from any host. A plain reduction applies at once.
 */
export function telemetryChangeStep(
  tier: TelemetryTier,
  local: TelemetryTier | null,
  hosts: ReadonlyArray<TelemetryHost>,
  /** This device runs at `local` but could not save it, so choosing it again saves it. */
  unsaved = false,
): "none" | "confirm_off" | "review" | "apply" {
  const lowersHosts = planTelemetryChange(tier, hosts).writes.length > 0;
  const changes = local !== tier || lowersHosts || unsaved;
  if (tier === "off") return changes ? "confirm_off" : "none";
  if (tier === "full") {
    const targets = fullTelemetryTargets(hosts);
    // A computer the user turned off is never turned on without a question.
    if (targets.some((host) => host.choice?.tier === "off")) return "review";
    return changes || targets.length > 0 ? "apply" : "none";
  }
  const raisesLocal = local === null || isTelemetryTierBelow(local, tier);
  if (raisesLocal || hostsRaisedBy(tier, hosts).length > 0) return "review";
  return changes ? "apply" : "none";
}

/** A choice the user made, as opposed to a default. */
type TimedTelemetryChoice = Required<TelemetryChoice> & { readonly updatedAt: string };

const madeAt = (choice: TelemetryChoice) => Date.parse(choice.updatedAt ?? "");
const isTimed = (choice: TelemetryChoice): choice is TimedTelemetryChoice =>
  Number.isFinite(madeAt(choice));

/**
 * What a background sync lowers. A stricter choice the user made spreads to this device and to
 * editable hosts, unless the target has a newer choice. A default nobody chose spreads nothing.
 * Device clocks differ, so a tie goes to the more private tier. Servers apply the same rule.
 */
export function planTelemetrySync(
  local: TelemetryChoice,
  hosts: ReadonlyArray<TelemetryHost>,
): {
  readonly local: TimedTelemetryChoice | undefined;
  readonly writes: ReadonlyArray<{
    readonly host: TelemetryHost;
    readonly choice: TimedTelemetryChoice;
  }>;
} {
  const editable = hosts.flatMap((host) =>
    host.state === "editable" && host.choice !== undefined ? [{ host, choice: host.choice }] : [],
  );
  const sources = [local, ...editable.map(({ choice }) => choice)].filter(isTimed);
  const lowerFor = (target: TelemetryChoice): TimedTelemetryChoice | undefined =>
    sources
      .filter(
        (source) =>
          isTelemetryTierBelow(source.tier, target.tier) && !(madeAt(source) < madeAt(target)),
      )
      .reduce<TimedTelemetryChoice | undefined>(
        // Of two equal levels the newer one is kept, so it still outranks a choice made between.
        (strictest, source) =>
          strictest === undefined ||
          isTelemetryTierBelow(source.tier, strictest.tier) ||
          (source.tier === strictest.tier && madeAt(source) > madeAt(strictest))
            ? source
            : strictest,
        undefined,
      );
  return {
    local: lowerFor(local),
    writes: editable.flatMap(({ host, choice }) => {
      const lower = lowerFor(choice);
      return lower === undefined ? [] : [{ host, choice: lower }];
    }),
  };
}

export interface TelemetryChangeResult {
  readonly plan: TelemetryChangePlan;
  /** False when this device could not save the choice. No host is raised then. */
  readonly localSaved: boolean;
  /** Hosts that did not take the change: the write failed, or the host kept another tier. */
  readonly failed: ReadonlyArray<TelemetryHost>;
}

/** What a client supplies to keep its telemetry choice in step with its hosts. */
export interface TelemetryFleetPlatform {
  readonly registry: AtomRegistry.AtomRegistry;
  /** See `telemetryHostsAtom`. */
  readonly hostsAtom: Atom.Atom<ReadonlyArray<TelemetryHost>>;
  /** See `telemetryHostWriter`. */
  readonly writeHost: (
    environmentId: EnvironmentId,
    input: ServerSetTelemetryTierInput,
  ) => Promise<TelemetryTier | undefined>;
  readonly readLocal: () => LocalTelemetryChoice;
  readonly subscribeLocal: (listener: () => void) => () => void;
  /** Resolves true once the choice is saved on this device. */
  readonly saveLocal: (choice: TimedTelemetryChoice) => Promise<boolean>;
  /**
   * Sets what this device itself sends, such as its relay traces. `null` while the choice is
   * unknown: nothing is sent, and nothing is recorded as a choice.
   */
  readonly applyLocalEffects: (tier: TelemetryTier | null) => void;
}

/**
 * One client's telemetry fleet. `start` keeps this device's own sends at its choice and lowers
 * hosts that reconnect with a less private one. `apply` runs an explicit choice.
 */
export function createTelemetryFleet(platform: TelemetryFleetPlatform) {
  const { registry, hostsAtom } = platform;

  // A lower tier this session chose or synced but could not save. Sends stay at or below it until
  // a choice saves, so a failed save never turns sending back on.
  let ceiling: TelemetryTier | undefined;
  const capped = (tier: TelemetryTier) =>
    ceiling === undefined ? tier : lowerTelemetryTier(tier, ceiling);
  // Told when the ceiling changes, so a view shows the level this device sends at now.
  const ceilingListeners = new Set<() => void>();
  const setCeiling = (next: TelemetryTier | undefined) => {
    if (ceiling === next) return;
    ceiling = next;
    for (const listener of ceilingListeners) listener();
  };

  const writeHost = (host: TelemetryHost, input: ServerSetTelemetryTierInput) =>
    platform.writeHost(host.environmentId, input).then(
      (saved) => saved === input.tier,
      () => false,
    );

  let applying = 0;
  // Counts explicit choices, so a save that an explicit choice made since replaced is known.
  let applied = 0;
  // The last background write tried on each connected host. One try per connection: a host that
  // refuses is not asked in a loop, and it is asked again after it reconnects.
  const attempts = new Map<EnvironmentId, Set<string>>();
  // The synced choice being saved here, and a stricter one that came during that save. The
  // saved value is still the old one while a save runs, so only a stricter choice is taken then.
  let saving: TimedTelemetryChoice | undefined;
  let queued: TimedTelemetryChoice | undefined;
  const saveSynced = (choice: TimedTelemetryChoice): void => {
    saving = choice;
    void platform
      .saveLocal(choice)
      .then(
        (saved) => saved,
        () => false,
      )
      .then((saved) => {
        saving = undefined;
        // The cap goes, and sync plans again, only once the store shows the saved choice. A
        // failed save waits for a change.
        const local = platform.readLocal();
        const shown = saved && local?.tier === choice.tier && local.updatedAt === choice.updatedAt;
        if (shown && ceiling === choice.tier) setCeiling(undefined);
        const next = queued;
        queued = undefined;
        // The queued choice is saved only when the choice saved since is not newer.
        if (next !== undefined && !(local && madeAt(next) < madeAt(local))) {
          return saveSynced(next);
        }
        if (shown) sync();
      });
  };

  const sync = () => {
    const hosts = registry.get(hostsAtom);
    const connected = new Set(
      hosts.filter((host) => host.state !== "offline").map((host) => host.environmentId),
    );
    // Also during an explicit change, so a host that reconnects then is asked again after it.
    for (const environmentId of attempts.keys()) {
      if (!connected.has(environmentId)) attempts.delete(environmentId);
    }
    // An explicit change decides everything itself.
    if (applying > 0) return;
    const local = platform.readLocal();
    if (local === null) {
      platform.applyLocalEffects(ceiling === "off" ? "off" : null);
      return;
    }
    const plan = planTelemetrySync(local, hosts);
    const pending = queued ?? saving;
    // A choice older than the one being saved lost to it already.
    if (plan.local !== undefined && !(pending && madeAt(plan.local) < madeAt(pending))) {
      setCeiling(capped(plan.local.tier));
      if (pending === undefined) saveSynced(plan.local);
      // Stricter, or the same level chosen later: its time outranks a choice made between.
      else if (
        isTelemetryTierBelow(plan.local.tier, pending.tier) ||
        (plan.local.tier === pending.tier && madeAt(plan.local) > madeAt(pending))
      ) {
        queued = plan.local;
      }
    }
    platform.applyLocalEffects(capped(local.tier));
    for (const { host, choice } of plan.writes) {
      const key = `${choice.tier}:${choice.updatedAt}`;
      const tried = attempts.get(host.environmentId) ?? new Set<string>();
      if (tried.has(key)) continue;
      attempts.set(host.environmentId, tried.add(key));
      void writeHost(host, { ...choice, source: "fleet_sync" });
    }
  };

  const localTier = (): TelemetryTier | null => {
    const local = platform.readLocal();
    return local === null ? null : capped(local.tier);
  };
  const hasUnsavedReduction = (): boolean => {
    const local = platform.readLocal();
    return ceiling !== undefined && (local === null || isTelemetryTierBelow(ceiling, local.tier));
  };

  return {
    hostsAtom,
    /**
     * Applies an explicit choice to this device, then to the hosts it covers. A choice that does
     * not raise this device applies here before it is saved, so Off stops sends even when the
     * save fails. A raise saves first and changes nothing when that fails.
     */
    async apply(
      tier: TelemetryTier,
      options: {
        /**
         * The hosts the user checked in the review, or for Full the targets the UI showed
         * before the click. No other host is raised.
         */
        readonly selectedRaises?: ReadonlySet<EnvironmentId>;
      } = {},
    ): Promise<TelemetryChangeResult> {
      applying += 1;
      const choice = ++applied;
      // The explicit choice is the newest one here, so a synced choice still waiting gives way
      // to it. It comes back when the explicit choice cannot be saved.
      const waiting = queued;
      queued = undefined;
      try {
        const hosts = registry.get(hostsAtom);
        // Full has no review. It raises a host only when the UI showed it as a target and it
        // still is one: a host that came back or left its pause after the render is not raised.
        const selected =
          tier === "full"
            ? new Set(
                fullTelemetryTargets(hosts)
                  .map((host) => host.environmentId)
                  .filter((id) => options.selectedRaises?.has(id)),
              )
            : options.selectedRaises;
        const plan = planTelemetryChange(tier, hosts, selected);
        const local = platform.readLocal();
        // A choice made before this device's level is known counts as a raise, so it sends
        // nothing until it is saved.
        const raisesLocal =
          local === null ? tier !== "off" : isTelemetryTierBelow(capped(local.tier), tier);
        if (!raisesLocal) {
          const lowered = capped(tier);
          setCeiling(lowered);
          platform.applyLocalEffects(lowered);
        }
        const updatedAt = DateTime.formatIso(DateTime.nowUnsafe());
        const localSaved = await platform.saveLocal({ tier, updatedAt }).catch(() => false);
        if (!localSaved) {
          if (waiting !== undefined && queued === undefined) {
            if (saving === undefined) saveSynced(waiting);
            else queued = waiting;
          }
          // A newer explicit choice owns the cap. Its own save decides when the cap goes.
        } else if (choice === applied) {
          setCeiling(undefined);
          // The saved level takes effect here, not after the hosts answer.
          platform.applyLocalEffects(tier);
        }

        // Reductions go out even when this device could not save. No host is raised then, and
        // each one is reported as not changed.
        // A newer explicit choice replaced this one, so that choice writes the hosts. A write
        // from here could arrive after it and undo it.
        const replaced = choice !== applied;
        // A host is not raised when it went to Off or to a pause during the save: it was not so
        // when the user chose.
        const current = new Map(registry.get(hostsAtom).map((host) => [host.environmentId, host]));
        const noLongerRaised = (host: TelemetryHost) => {
          const now = current.get(host.environmentId);
          return (
            (host.choice?.tier !== "off" && now?.choice?.tier === "off") ||
            (tier === "full" && now?.status?.paused === true)
          );
        };
        const written = await Promise.all(
          plan.writes.map(({ host, raise }) =>
            replaced || (raise && (!localSaved || noLongerRaised(host)))
              ? false
              : writeHost(host, {
                  tier,
                  updatedAt,
                  ...(raise ? { raise } : {}),
                }),
          ),
        );
        return {
          plan,
          localSaved,
          failed: plan.writes.flatMap(({ host }, index) => (written[index] ? [] : [host])),
        };
      } finally {
        applying -= 1;
        sync();
      }
    },
    /** The level this device sends at now: its saved choice, capped by an unsaved lower one. */
    localTier,
    /** Calls `listener` when `localTier` can have changed. */
    subscribeLocalTier(listener: () => void): () => void {
      ceilingListeners.add(listener);
      const stop = platform.subscribeLocal(listener);
      return () => {
        ceilingListeners.delete(listener);
        stop();
      };
    },
    /** True while this device runs below its saved choice because a reduction did not save. */
    hasUnsavedReduction,
    /**
     * What choosing `tier` needs now: see `telemetryChangeStep`. A reduction that did not save
     * can be chosen again, so the user can retry it.
     */
    changeStep: (tier: TelemetryTier) =>
      telemetryChangeStep(tier, localTier(), registry.get(hostsAtom), hasUnsavedReduction()),
    start(): () => void {
      const stops = [
        registry.subscribe(hostsAtom, sync, { immediate: true }),
        platform.subscribeLocal(sync),
      ];
      return () => stops.forEach((stop) => stop());
    },
  };
}

export type TelemetryFleet = ReturnType<typeof createTelemetryFleet>;

/** A host whose level an environment variable or a managed policy decides. */
export type PrimaryTelemetryLock = TelemetryHost & { readonly status: ServerTelemetryStatus };

/**
 * The lock of this device's own computer: the desktop app's server, or the server the page was
 * opened from. `previous` stays while that computer reports no status, so a disconnect does not
 * let this device send what the lock held back. Undefined until it first reports.
 */
export function nextPrimaryTelemetryLock(
  hosts: ReadonlyArray<TelemetryHost>,
  primary: EnvironmentId | null,
  previous: PrimaryTelemetryLock | null | undefined,
): PrimaryTelemetryLock | null | undefined {
  const host = hosts.find((candidate) => candidate.environmentId === primary);
  if (host?.status === undefined) return previous;
  return host.status.lockedBy === undefined ? null : { ...host, status: host.status };
}

/**
 * Where a client keeps its own computer's lock level from the last session, for the time before
 * that computer reports again: a saved remote computer can connect first.
 */
export const TELEMETRY_PRIMARY_LOCK_STORAGE_KEY = "t3code:telemetry-primary-lock";

/**
 * What this device sends at: its choice, capped by a lock on its own computer. A person who set
 * DO_NOT_TRACK there does not expect this device to give its IDs to other computers. The cap only
 * lowers, and it is never saved as a choice.
 */
export const deviceTelemetryTier = (
  chosen: TelemetryTier | null,
  lock: TelemetryTier | undefined,
): TelemetryTier | null =>
  chosen !== null && lock !== undefined && isTelemetryTierBelow(lock, chosen) ? lock : chosen;
