import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  DEFAULT_WEEKLY_MOVE_SLACK_SESSIONS,
  isPlacementProfileEntry,
  PLACEMENT_DRIVER_KIND,
  PLACEMENT_INSTANCE_ID,
  PLACEMENT_TAG_PREFIX,
  type PlacementActiveHours,
  type PlacementEntry,
  type PlacementPolicy,
  type PlacementProfileId,
  type PlacementRule,
  type ResolvedPlacementProfile,
} from "@t3tools/contracts/placement";
import type {
  ProviderConsumeResetCreditInput,
  ServerProviderResetCredits,
  ServerProviderUsageWindow,
  UsageLimitSourceSnapshot,
} from "@t3tools/contracts/providerUsageLimits";
import { isProviderAvailable, type ServerProvider } from "@t3tools/contracts/server";
import {
  resolveProjectProviderInstanceEnabled,
  type ServerSettings,
} from "@t3tools/contracts/settings";

import * as DateTime from "effect/DateTime";

import {
  type AccountIdentity,
  accountIdentity,
  hubModelSlug,
  instanceHubs,
  API_CREDIT_WITHOUT_CLAUDE_CODE_WINDOW_ID,
  isCreditWindow,
  isModelScopedWindow,
  isUsageSpent,
  modelUsageWindows,
  nativeReport,
} from "./usageLimits.ts";

const HOUR = 3_600_000;
const SESSION_HOURS = 5;

type PlacementEntryState =
  | "ok"
  | "promoted"
  | "full"
  | "over_threshold"
  | "exhausted"
  | "disabled"
  | "unavailable";

interface PlacementWindowReading {
  readonly usedPercent: number;
  readonly resetsAt?: string;
}

/** One entry of a profile as the scheduler sees it now. */
export interface PlacementEntryDecision {
  readonly selection: ModelSelection;
  readonly state: PlacementEntryState;
  readonly reason: string;
  readonly session?: PlacementWindowReading;
  readonly weekly?: PlacementWindowReading;
  /** The prepaid credit of an API key. */
  readonly credit?: PlacementWindowReading;
  /** For an exhausted entry: when the window that spent it resets, which may be neither above. */
  readonly resetsAt?: string;
  /** Session windows to spare before the weekly reset; absent without a weekly reset time. */
  readonly weeklySlackSessions?: number;
  readonly runningThreads: number;
  /** A live run may stay on an entry that has too little headroom for a new run. */
  readonly acceptsNewWork?: boolean;
  /**
   * The account's rule keeps the rest of a window unused, so it takes no new turn before
   * `resetsAt`. State "over_threshold" with it means the threads running there leave too.
   */
  readonly keepsMinimum?: { readonly reason: string; readonly resetsAt?: string };
  /** Local ranking may compact in place before an intentional limit. */
  readonly compactBeforeLimit?: string;
  /**
   * Minutes until the session reaches the switch point or the weekly window runs out with one
   * more thread, at the pace placement expects.
   */
  readonly runwayMinutes?: number;
}

export interface PlacementProfileDecision {
  readonly id: PlacementProfileId;
  readonly label: string;
  /** What a new thread in this profile starts on; null when no entry accepts new work. */
  readonly next: ModelSelection | null;
  /** Entries in the order the scheduler tries them. */
  readonly ranked: ReadonlyArray<PlacementEntryDecision>;
}

/** The profile a thread runs in, from its `placement:<id>` tag. */
export function placementProfileOfTags(tags: ReadonlyArray<string> | undefined): string | null {
  const tag = tags?.find((candidate) => candidate.startsWith(PLACEMENT_TAG_PREFIX));
  const id = tag?.slice(PLACEMENT_TAG_PREFIX.length).trim();
  return id ? id : null;
}

/** The profile a caller names by id, or by its label in any case. Null when none or several match. */
export function resolvePlacementProfileId(
  profiles: ServerSettings["placementProfiles"],
  requested: string,
): string | null {
  if (profiles[requested] !== undefined) return requested;
  const wanted = requested.trim().toLowerCase();
  const matches = Object.entries(profiles).filter(
    ([, profile]) => profile.label.trim().toLowerCase() === wanted,
  );
  return matches.length === 1 ? matches[0]![0] : null;
}

/** What an agent can pass as a profile, for errors that name an unknown one. */
export function placementProfileChoices(profiles: ServerSettings["placementProfiles"]): string {
  const choices = Object.entries(profiles).map(([id, profile]) => `"${id}" (${profile.label})`);
  return choices.length === 0 ? "none are configured" : choices.join(", ");
}

/**
 * A profile with each profile it lists replaced, in place, by that profile's accounts. Each
 * account counts once, at its first listing, so a profile can turn off one it inherits. A turned
 * off profile adds nothing, and a loop is skipped.
 */
export function resolvePlacementProfile(
  profiles: ServerSettings["placementProfiles"] | undefined,
  profileId: string,
): ResolvedPlacementProfile | undefined {
  const root = profiles?.[profileId];
  if (profiles === undefined || root === undefined) return undefined;
  const visiting = new Set<string>();
  const listed = new Set<string>();
  const entries: PlacementEntry[] = [];
  const visit = (id: string) => {
    const profile = profiles[id];
    if (profile === undefined || visiting.has(id)) return;
    visiting.add(id);
    for (const entry of profile.entries) {
      if (isPlacementProfileEntry(entry)) {
        if (entry.enabled) visit(entry.profile);
        continue;
      }
      const key = placementEntryKey(entry.selection);
      if (listed.has(key)) continue;
      listed.add(key);
      entries.push(entry);
    }
    visiting.delete(id);
  };
  visit(profileId);
  return { label: root.label, entries };
}

export function placementTag(profileId: string): string {
  return `${PLACEMENT_TAG_PREFIX}${profileId}`;
}

export function placementEntryKey(selection: Pick<ModelSelection, "instanceId" | "model">) {
  return `${selection.instanceId}\u0000${selection.model}`;
}

/**
 * The account a rule applies to: the gateway account in front of the model, else the provider
 * instance. Unlike `placementCooldownKey` it never splits an account by model.
 */
export function placementAccountKey(selection: Pick<ModelSelection, "instanceId" | "model">) {
  const slash = selection.model.indexOf("/");
  return slash > 0
    ? `${selection.instanceId}/${selection.model.slice(0, slash)}`
    : selection.instanceId;
}

export function sameEntry(
  a: Pick<ModelSelection, "instanceId" | "model">,
  b: Pick<ModelSelection, "instanceId" | "model">,
) {
  return a.instanceId === b.instanceId && a.model === b.model;
}

const PLACEMENT_PROVIDER_NAME = "Profiles";

/**
 * The provider the pickers show for placement: one model per profile. Null without profiles.
 * Every client lists it like any other provider, so picking a profile needs no client support.
 */
function placementProvider(
  settings: Pick<ServerSettings, "placementProfiles">,
  checkedAt: string,
): ServerProvider | null {
  const profiles = Object.entries(settings.placementProfiles);
  if (profiles.length === 0) return null;
  return {
    instanceId: PLACEMENT_INSTANCE_ID,
    driver: PLACEMENT_DRIVER_KIND,
    displayName: PLACEMENT_PROVIDER_NAME,
    supportsTextGeneration: true,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: profiles.map(([id, profile]) => ({
      slug: id,
      name: profile.label,
      isCustom: false,
      supportsTextGeneration: true,
      capabilities: null,
    })),
    slashCommands: [],
    skills: [],
  };
}

/** The providers a client sees: the placement provider replaces any snapshot under its id. */
export function withPlacementProvider(
  providers: ReadonlyArray<ServerProvider>,
  settings: Pick<ServerSettings, "placementProfiles">,
  checkedAt: string,
): ReadonlyArray<ServerProvider> {
  const others = providers.filter((provider) => provider.instanceId !== PLACEMENT_INSTANCE_ID);
  const placement = placementProvider(settings, checkedAt);
  return placement === null ? others : [...others, placement];
}

/**
 * Clients only offer instances the settings turn on, and an instance missing from them is off
 * unless it is a built-in default, so the client copy of the settings lists the placement one.
 */
export function withPlacementInstanceSetting<
  S extends Pick<ServerSettings, "placementProfiles" | "providerInstances">,
>(settings: S): S {
  if (Object.keys(settings.placementProfiles).length === 0) return settings;
  return {
    ...settings,
    providerInstances: {
      ...settings.providerInstances,
      [PLACEMENT_INSTANCE_ID]: {
        driver: PLACEMENT_DRIVER_KIND,
        displayName: PLACEMENT_PROVIDER_NAME,
        enabled: true,
      },
    },
  };
}

/**
 * The provider whose commands and skills a composer offers while a profile is picked: the
 * placement provider runs nothing itself, so the profile's first usable account stands in.
 */
export function placementCommandProvider<P extends ServerProvider>(
  providers: ReadonlyArray<P>,
  selection: Pick<ModelSelection, "instanceId" | "model"> | null | undefined,
  placementProfiles: ServerSettings["placementProfiles"] | undefined,
): P | null {
  if (selection?.instanceId !== PLACEMENT_INSTANCE_ID) return null;
  const accounts = (resolvePlacementProfile(placementProfiles, selection.model)?.entries ?? [])
    .filter((entry) => entry.enabled)
    .flatMap((entry) =>
      providers.filter((provider) => provider.instanceId === entry.selection.instanceId),
    );
  return (
    accounts.find(
      (provider) =>
        provider.enabled &&
        provider.installed &&
        isProviderAvailable(provider) &&
        provider.auth.status !== "unauthenticated",
    ) ??
    accounts[0] ??
    null
  );
}

/** The selection a model picker shows for a thread: its profile while it runs on one of its accounts. */
export function placementDisplaySelection(input: {
  readonly selection: ModelSelection;
  readonly tags: ReadonlyArray<string> | undefined;
  readonly placementProfiles: ServerSettings["placementProfiles"] | undefined;
  /** The thread's own model: a pending pick of another one shows as itself, not the profile. */
  readonly current?: ModelSelection | undefined;
}): ModelSelection {
  const profileId = placementProfileOfTags(input.tags);
  if (profileId === null) return input.selection;
  if (input.current !== undefined && !sameEntry(input.selection, input.current)) {
    return input.selection;
  }
  const profile = resolvePlacementProfile(input.placementProfiles, profileId);
  if (!profile?.entries.some((entry) => sameEntry(entry.selection, input.selection))) {
    return input.selection;
  }
  return { instanceId: PLACEMENT_INSTANCE_ID, model: profileId };
}

export interface PlacementLoad {
  /** Threads with a run in progress on this entry. */
  readonly running: number;
  /** Session percent one running thread spends per hour, when it has been measured. */
  readonly burnPerThreadPerHour?: number;
  /** Weekly percent one running thread spends per hour, when it has been measured. */
  readonly weeklyBurnPerThreadPerHour?: number;
  /**
   * The fastest pace measured on any account for the same model. Work moved onto an account
   * that has no pace of its own brings about this one.
   */
  readonly modelPace?: { readonly session?: number; readonly weekly?: number };
}

export interface PlacementRankInput {
  readonly id: string;
  readonly profile: ResolvedPlacementProfile;
  readonly policy: PlacementPolicy;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly sources: ReadonlyArray<UsageLimitSourceSnapshot>;
  readonly now: number;
  readonly load: (selection: ModelSelection) => PlacementLoad;
  readonly settings?: ServerSettings;
  readonly projectId?: ProjectId | null;
  readonly readingIntervalMs?: number;
  /** Whether a banked reset is about to refill the selection's account. */
  readonly refills?: (selection: ModelSelection) => boolean;
}

/**
 * A session window placement paces against. A pool reports the member it fills now as a
 * zero-length session window: the pool moves to its next member at that member's limit, so the
 * window only tells when the whole pool is spent.
 */
export function isPlacementSession(window: ServerProviderUsageWindow) {
  return window.kind === "session" && window.windowDurationMins !== 0;
}

interface Reading {
  readonly usedPercent: number;
  readonly resetsAt?: string;
}

/** A window whose reported reset has passed reads as unused until the next probe says otherwise. */
function liveUsed(window: ServerProviderUsageWindow, now: number) {
  const reset = window.resetsAt === undefined ? NaN : Date.parse(window.resetsAt);
  return Number.isFinite(reset) && reset <= now ? 0 : window.usedPercent;
}

function worst(
  windows: ReadonlyArray<ServerProviderUsageWindow>,
  now: number,
): Reading | undefined {
  let best: Reading | undefined;
  for (const window of windows) {
    const used = liveUsed(window, now);
    if (best === undefined || used > best.usedPercent) {
      best = {
        usedPercent: used,
        ...(window.resetsAt === undefined || used === 0 ? {} : { resetsAt: window.resetsAt }),
      };
    }
  }
  return best;
}

/**
 * The windows that limit one model. A usage hub (CLIProxyAPI) that routes the model to its own
 * accounts knows each account's windows, so those win over the provider instance's own, which
 * describe whichever account served it last. Several accounts routing one model form a pool:
 * the one with the most headroom speaks for it.
 */
function placementWindows(
  selection: ModelSelection,
  providers: ReadonlyArray<ServerProvider>,
  sources: ReadonlyArray<UsageLimitSourceSnapshot>,
  now: number,
): ReadonlyArray<ServerProviderUsageWindow> | null {
  return placementReading(selection, providers, sources, now)?.windows ?? null;
}

export interface PlacementReading {
  /** The windows that limit the selection's model. */
  readonly windows: ReadonlyArray<ServerProviderUsageWindow>;
  readonly checkedAt: number;
  /** Names the account that was read, the same in each of its readings. */
  readonly holder: string;
  /** Null when its login tells too little, or when a run can go to another account of a pool. */
  readonly identity: AccountIdentity | null;
  /** Whether a usage hub reported it, rather than the provider instance itself. */
  readonly fromHub: boolean;
  readonly resetCredits: ServerProviderResetCredits | undefined;
  /** Redeems this account's reset credit with that id; null when it needs one and has none. */
  readonly resetInput: (creditId: string | undefined) => ProviderConsumeResetCreditInput | null;
}

/** Every account a selection can run on: several for a pool, the one with the most room first. */
function placementReadings(
  selection: ModelSelection,
  providers: ReadonlyArray<ServerProvider>,
  sources: ReadonlyArray<UsageLimitSourceSnapshot>,
  now: number,
): ReadonlyArray<PlacementReading> {
  const slug = hubModelSlug(sources, selection.model);
  const routed = sources.flatMap((source) =>
    source.accounts
      .filter((account) => account.models?.includes(slug) && !account.usageLimits.unavailable)
      .map((account) => ({ source, account })),
  );
  if (routed.length > 0) {
    const logins = new Set(routed.map(({ account }) => accountIdentity(account)?.login));
    const model = selection.model.slice(selection.model.indexOf("/") + 1);
    const readings = routed.map(({ source, account }): PlacementReading => ({
      windows: modelUsageWindows(
        { driver: account.driver, usageLimits: account.usageLimits },
        model,
      ),
      checkedAt: Date.parse(account.usageLimits.checkedAt),
      holder: `${source.id}\n${account.id}`,
      identity: logins.size === 1 ? accountIdentity(account) : null,
      fromHub: true,
      resetCredits: account.usageLimits.resetCredits,
      resetInput: (creditId) =>
        creditId === undefined ? null : { sourceId: source.id, accountId: account.id, creditId },
    }));
    const used = ({ windows }: PlacementReading) => worst(windows, now)?.usedPercent ?? 0;
    return readings.sort((a, b) => used(a) - used(b));
  }
  const provider = providers.find((entry) => entry.instanceId === selection.instanceId);
  if (!provider?.usageLimits || provider.usageLimits.unavailable) return [];
  return [
    {
      windows: modelUsageWindows(provider, selection.model),
      checkedAt: Date.parse(provider.usageLimits.checkedAt),
      holder: provider.instanceId,
      identity: accountIdentity(nativeReport(provider)),
      fromHub: false,
      resetCredits: provider.usageLimits.resetCredits,
      resetInput: (creditId) => ({
        instanceId: provider.instanceId,
        ...(creditId === undefined ? {} : { creditId }),
      }),
    },
  ];
}

/** The usage placement reads for a selection, and when it was read. */
export function placementReading(
  selection: ModelSelection,
  providers: ReadonlyArray<ServerProvider>,
  sources: ReadonlyArray<UsageLimitSourceSnapshot>,
  now: number,
): PlacementReading | null {
  return placementReadings(selection, providers, sources, now)[0] ?? null;
}

export const PLACEMENT_SESSION_MS = SESSION_HOURS * HOUR;

/**
 * The session window of a reading, or null without one. It is idle once the last one ended and
 * nothing started another.
 */
export function placementSession({ windows, checkedAt }: PlacementReading, now: number) {
  const session = windows.find(isPlacementSession);
  if (session === undefined) return null;
  const { id } = session;
  if (session.resetsAt === undefined) return { id, idle: session.usedPercent === 0 };
  const reset = Date.parse(session.resetsAt);
  const duration = (session.windowDurationMins ?? SESSION_HOURS * 60) * 60_000;
  // Codex reports an unstarted window as one that starts at each reading.
  const idle =
    reset <= now || (session.usedPercent === 0 && reset - checkedAt >= duration - 60_000);
  return { id, idle };
}

const spentWindows = ({ windows }: PlacementReading, now: number) =>
  windows.filter((window) => isUsageSpent(liveUsed(window, now)));

/** Whether the account is out of its session window only, which no banked reset is used for. */
export function placementOnlySessionSpent(reading: PlacementReading, now: number) {
  const spent = spentWindows(reading, now);
  return spent.length > 0 && spent.every(isPlacementSession);
}

type ResettableWindow = "session" | "weekly" | "fable";

/** What a banked reset would have to refill for this window, or null when none can. */
function resettableWindow(window: ServerProviderUsageWindow): ResettableWindow | null {
  if (isPlacementSession(window)) return "session";
  if (window.kind !== "weekly") return null;
  if (!isModelScopedWindow(window)) return "weekly";
  return window.id.includes("fable") ? "fable" : null;
}

/**
 * The banked credit that brings an account back from these spent windows, best fit first. None
 * while the week has room: a spent session ends by itself within hours, and a reset used on it is
 * gone when the week runs out.
 */
function bankedCredit(
  credits: ServerProviderResetCredits | undefined,
  spent: ReadonlyArray<ResettableWindow | null>,
): { readonly creditId: string | undefined } | null {
  if (!credits || credits.availableCount < 1 || spent.includes(null)) return null;
  if (!spent.includes("weekly") && !spent.includes("fable")) return null;
  // Without options, as on Codex, one reset clears every window.
  if (credits.options === undefined) return { creditId: credits.nextCreditId };
  // A model's own allowance needs its own reset first; the rest can follow with another.
  const wanted = spent.includes("weekly")
    ? spent.includes("session")
      ? (["full", "weekly"] as const)
      : (["weekly", "full"] as const)
    : (["fable"] as const);
  for (const refills of wanted) {
    const option = credits.options.find(
      (candidate) => candidate.refills === refills && candidate.availableCount > 0,
    );
    if (option) return option;
  }
  return null;
}

/**
 * The hubs whose accounts a reset may be redeemed on. Another hub can list the same model, so only
 * one the instance sends its requests to counts; without one, the credit is the provider's own.
 */
function redeemableHubs(
  selection: ModelSelection,
  providers: ReadonlyArray<ServerProvider>,
  sources: ReadonlyArray<UsageLimitSourceSnapshot>,
) {
  const provider = providers.find((entry) => entry.instanceId === selection.instanceId);
  return provider === undefined ? [] : instanceHubs(provider, sources);
}

/** How many resets are banked for the selection's account; undefined when it never banks any. */
export function placementBankedCount(
  selection: ModelSelection,
  providers: ReadonlyArray<ServerProvider>,
  sources: ReadonlyArray<UsageLimitSourceSnapshot>,
  now: number,
) {
  const hubs = redeemableHubs(selection, providers, sources);
  const counts = placementReadings(selection, providers, hubs, now).flatMap((reading) =>
    reading.resetCredits === undefined ? [] : [reading.resetCredits.availableCount],
  );
  return counts.length === 0 ? undefined : counts.reduce((total, count) => total + count, 0);
}

export interface PlacementBankedReset {
  readonly input: ProviderConsumeResetCreditInput;
  /** When the usage of the account it is banked on was read, and what was banked there then. */
  readonly checkedAt: number;
  readonly credits: ServerProviderResetCredits;
}

/**
 * The banked reset that would bring the selection's account back, and when its usage was read.
 * Null while its week has room, or when no banked reset refills what is spent. `ifWeekSpent` asks
 * as though the week of an account with room were spent.
 */
export function placementBankedReset(
  selection: ModelSelection,
  providers: ReadonlyArray<ServerProvider>,
  sources: ReadonlyArray<UsageLimitSourceSnapshot>,
  now: number,
  ifWeekSpent = false,
): PlacementBankedReset | null {
  const hubs = redeemableHubs(selection, providers, sources);
  const readings = placementReadings(selection, providers, hubs, now);
  const slug = hubModelSlug(hubs, selection.model);
  // A pool may still run on a member whose usage could not be read.
  const unread = hubs.some((hub) =>
    hub.accounts.some(
      (account) => account.models?.includes(slug) && account.usageLimits.unavailable !== undefined,
    ),
  );
  if (!ifWeekSpent && unread) return null;
  if (!ifWeekSpent && readings.some((reading) => spentWindows(reading, now).length === 0)) {
    return null;
  }
  for (const reading of readings) {
    const spent = spentWindows(reading, now).map(resettableWindow);
    const credit = bankedCredit(
      reading.resetCredits,
      ifWeekSpent && spent.length === 0 ? ["weekly"] : spent,
    );
    const input = credit && reading.resetInput(credit.creditId);
    if (input && reading.resetCredits) {
      return { input, checkedAt: reading.checkedAt, credits: reading.resetCredits };
    }
  }
  return null;
}

export interface PlacementExpiringReset {
  readonly input: ProviderConsumeResetCreditInput;
  readonly expiresAt: number;
}

/**
 * The banked resets that expire on each of the selection's accounts, whatever usage is left. An
 * account whose reading does not tell what is banked is left out, and so is a reset without an id:
 * redeeming it could spend a later one once it is gone.
 */
export function placementExpiringResets(
  selection: ModelSelection,
  providers: ReadonlyArray<ServerProvider>,
  sources: ReadonlyArray<UsageLimitSourceSnapshot>,
  now: number,
): ReadonlyArray<{
  readonly holder: string;
  readonly resets: ReadonlyArray<PlacementExpiringReset>;
}> {
  const hubs = redeemableHubs(selection, providers, sources);
  return placementReadings(selection, providers, hubs, now).flatMap((reading) => {
    const credits = reading.resetCredits;
    if (credits === undefined) return [];
    // Codex can report how many there are without naming one.
    const named = credits.options !== undefined || credits.nextCreditId !== undefined;
    if (credits.availableCount > 0 && !named) return [];
    const banked = credits.options ?? [
      {
        creditId: credits.nextCreditId,
        expiresAt: credits.nextExpiresAt,
        availableCount: credits.availableCount,
      },
    ];
    const resets = banked.flatMap(({ creditId, expiresAt, availableCount }) => {
      const input = creditId === undefined ? null : reading.resetInput(creditId);
      const expiry = Date.parse(expiresAt ?? "");
      return input !== null && availableCount > 0 && expiry > now
        ? [{ input, expiresAt: expiry }]
        : [];
    });
    return [{ holder: reading.holder, resets }];
  });
}

/** Whether a window that limits this model is spent: a run on it fails at once. */
export function placementSelectionOutOfUsage(
  selection: ModelSelection,
  providers: ReadonlyArray<ServerProvider>,
  sources: ReadonlyArray<UsageLimitSourceSnapshot>,
  now: number,
) {
  const reading = worst(placementWindows(selection, providers, sources, now) ?? [], now);
  return reading !== undefined && isUsageSpent(reading.usedPercent);
}

/** Hours from `now` to `until` that fall inside the active hours (every hour without them). */
export function usableHours(
  now: number,
  until: number,
  activeHours?: PlacementActiveHours,
  zone: DateTime.TimeZone = DateTime.zoneMakeLocal(),
) {
  if (until <= now) return 0;
  if (activeHours === undefined) return (until - now) / HOUR;
  const inside = (hour: number) =>
    activeHours.start < activeHours.end
      ? hour >= activeHours.start && hour < activeHours.end
      : hour >= activeHours.start || hour < activeHours.end;
  let total = 0;
  for (let at = now; at < until;) {
    const step = Math.min(HOUR - (at % HOUR), until - at);
    if (inside(DateTime.toParts(DateTime.makeZonedUnsafe(at, { timeZone: zone })).hour)) {
      total += step;
    }
    at += step;
  }
  return total / HOUR;
}

function selectionRunnable(
  selection: ModelSelection,
  input: Pick<PlacementRankInput, "providers" | "settings" | "projectId">,
) {
  const provider = input.providers.find((entry) => entry.instanceId === selection.instanceId);
  if (provider === undefined) return "its provider instance is not configured";
  if (!provider.enabled) return "its provider instance is disabled";
  if (!provider.installed || !isProviderAvailable(provider)) return "its provider is not available";
  if (provider.auth.status === "unauthenticated") return "its provider is signed out";
  if (
    provider.models.length > 0 &&
    !provider.models.some((model) => model.slug === selection.model)
  ) {
    return "its provider does not list this model";
  }
  if (
    input.settings &&
    !resolveProjectProviderInstanceEnabled(
      input.settings,
      input.projectId ?? null,
      provider.instanceId,
    )
  ) {
    return "its provider instance is off for this project";
  }
  return null;
}

const percent = (value: number) => `${Math.round(value)}%`;

/** Default interval between usage readings, when settings do not specify one. */
const DEFAULT_READING_INTERVAL_MS = 5 * 60_000;
/** Short allowance for running `/compact` before the limit is hit. */
const PLACEMENT_COMPACT_ALLOWANCE_MS = 60_000;
/** Minimum remaining percent before placement preempts a running thread. */
const PLACEMENT_PREEMPT_FLOOR_PERCENT = 3;

const resetsWithinWait = (window: { readonly resetsAt?: string | undefined }, now: number) => {
  const reset = window.resetsAt === undefined ? NaN : Date.parse(window.resetsAt);
  return Number.isFinite(reset) && reset - now <= PLACEMENT_LIMIT_WAIT_MS;
};

const minutesToLimit = (used: number, percentPerHour: number, limit = 100) =>
  percentPerHour > 0 ? (Math.max(0, limit - used) / percentPerHour) * 60 : undefined;

/** How long an account must last with a moved thread added before placement moves one onto it. */
const PLACEMENT_MOVE_RUNWAY_MINUTES = 60;

/** Minutes until the window reaches `limit` at this pace, or undefined when it resets first. */
function runwayOf(
  window: Reading | undefined,
  percentPerHour: number | undefined,
  now: number,
  limit = 100,
) {
  if (window === undefined || percentPerHour === undefined) return undefined;
  const minutes = minutesToLimit(window.usedPercent, percentPerHour, limit);
  const reset = window.resetsAt === undefined ? NaN : Date.parse(window.resetsAt);
  return minutes === undefined || (Number.isFinite(reset) && now + minutes * 60_000 >= reset)
    ? undefined
    : minutes;
}

interface PreemptResult {
  readonly kind: "session" | "weekly";
  readonly reason: string;
}

/**
 * Why a running thread should be interrupted and compacted now: its session is at the switch
 * point, or its remaining session or weekly allowance is at most the reserve needed to cover the
 * next usage reading plus a short compaction allowance (with a small percent floor). A window
 * that resets within PLACEMENT_LIMIT_WAIT_MS is run into and waited for.
 */
function placementPreemptReason(
  session: { readonly usedPercent: number; readonly resetsAt?: string | undefined } | undefined,
  weekly: { readonly usedPercent: number; readonly resetsAt?: string | undefined } | undefined,
  entry: PlacementEntry,
  switchAtPercent: number,
  load: PlacementLoad,
  now: number,
  readingIntervalMs = DEFAULT_READING_INTERVAL_MS,
): PreemptResult | null {
  const leadHours = (Math.max(0, readingIntervalMs) + PLACEMENT_COMPACT_ALLOWANCE_MS) / HOUR;
  const sessionRate =
    load.burnPerThreadPerHour === undefined
      ? undefined
      : load.burnPerThreadPerHour * Math.max(1, load.running);
  if (session !== undefined && !resetsWithinWait(session, now)) {
    if (session.usedPercent >= switchAtPercent) {
      return {
        kind: "session",
        reason: `The session limit is at ${percent(session.usedPercent)}, at or past the ${percent(switchAtPercent)} switch point.`,
      };
    }
    const reserve =
      sessionRate === undefined
        ? undefined
        : PLACEMENT_PREEMPT_FLOOR_PERCENT + sessionRate * leadHours;
    if (reserve !== undefined && 100 - session.usedPercent <= reserve) {
      const minutes = minutesToLimit(session.usedPercent, sessionRate!);
      return {
        kind: "session",
        reason: `The session limit is at ${percent(session.usedPercent)} and runs out in about ${Math.max(1, Math.round(minutes ?? 1))} min at the current pace.`,
      };
    }
  }
  const weeklyRate =
    load.weeklyBurnPerThreadPerHour !== undefined
      ? load.weeklyBurnPerThreadPerHour * Math.max(1, load.running)
      : sessionRate !== undefined && entry.sessionShareOfWeekly !== undefined
        ? (sessionRate * entry.sessionShareOfWeekly) / 100
        : undefined;
  if (weekly !== undefined && weeklyRate !== undefined && !resetsWithinWait(weekly, now)) {
    const reserve = PLACEMENT_PREEMPT_FLOOR_PERCENT + weeklyRate * leadHours;
    if (100 - weekly.usedPercent <= reserve) {
      const minutes = minutesToLimit(weekly.usedPercent, weeklyRate);
      return {
        kind: "weekly",
        reason: `The weekly limit is at ${percent(weekly.usedPercent)} and runs out in about ${Math.max(1, Math.round(minutes ?? 1))} min at the current pace.`,
      };
    }
  }
  return null;
}

/** Percent of a window left above a minimum at which its threads start to leave, at least. */
const MINIMUM_FLOOR_PERCENT = {
  session: PLACEMENT_PREEMPT_FLOOR_PERCENT,
  weekly: 1,
  credit: 1,
} as const;
const MINIMUM_WINDOW_NAME = {
  session: "5-hour limit",
  weekly: "weekly limit",
  credit: "API credit",
} as const;

/**
 * Why `threads` running threads would take the account below a minimum its rule keeps: what is
 * left above it does not cover the next usage reading plus a compaction at the measured pace.
 */
function placementMinimumReached(input: {
  readonly rule: PlacementRule | undefined;
  readonly session: Reading | undefined;
  readonly weekly: Reading | undefined;
  readonly credit: Reading | undefined;
  readonly sessionPace: number | undefined;
  readonly weeklyPace: number | undefined;
  readonly threads: number;
  readonly readingIntervalMs: number;
}): PlacementEntryDecision["keepsMinimum"] {
  const { rule, session, weekly, credit } = input;
  if (rule === undefined) return undefined;
  const leadHours = (Math.max(0, input.readingIntervalMs) + PLACEMENT_COMPACT_ALLOWANCE_MS) / HOUR;
  const reached = [
    { kind: "session", window: session, keep: rule.minSessionPercent, pace: input.sessionPace },
    { kind: "weekly", window: weekly, keep: rule.minWeeklyPercent, pace: input.weeklyPace },
    { kind: "credit", window: credit, keep: rule.minCreditPercent, pace: undefined },
  ] as const;
  const held = reached.flatMap(({ kind, window, keep, pace }) => {
    if (window === undefined || keep === undefined) return [];
    const usable = 100 - keep;
    // At most half of what may be used, so a high minimum still lets the account work.
    const reserve = Math.min(
      MINIMUM_FLOOR_PERCENT[kind] + (pace ?? 0) * input.threads * leadHours,
      usable / 2,
    );
    if (usable - window.usedPercent > reserve) return [];
    return [
      {
        text: `${percent(100 - window.usedPercent)} of the ${MINIMUM_WINDOW_NAME[kind]} is left and the account keeps at least ${percent(keep)}`,
        resetsAt: window.resetsAt,
      },
    ];
  });
  if (held.length === 0) return undefined;
  const resets = held.map(({ resetsAt }) => resetsAt ?? null).filter((reset) => reset !== null);
  // Every window at its minimum must reset; one without a known reset leaves the wait unknown.
  const resetsAt =
    resets.length < held.length
      ? undefined
      : resets.sort((a, b) => Date.parse(b) - Date.parse(a))[0];
  return {
    reason: `${held.map(({ text }) => text).join("; ")}.`,
    ...(resetsAt === undefined ? {} : { resetsAt }),
  };
}

function decideEntry(entry: PlacementEntry, input: PlacementRankInput): PlacementEntryDecision {
  const { selection } = entry;
  const load = input.load(selection);
  const base = { selection, runningThreads: load.running };
  if (!entry.enabled) return { ...base, state: "disabled", reason: "Turned off in the profile." };
  const blocked = selectionRunnable(selection, input);
  if (blocked !== null) return { ...base, state: "unavailable", reason: `Skipped: ${blocked}.` };

  const windows = placementWindows(selection, input.providers, input.sources, input.now) ?? [];
  const session = worst(windows.filter(isPlacementSession), input.now);
  const weekly = worst(
    windows.filter((window) => window.kind === "weekly"),
    input.now,
  );
  const credit = worst(windows.filter(isCreditWindow), input.now);
  const all = worst(windows, input.now);
  const readings = {
    ...(credit === undefined ? {} : { credit }),
    ...(session === undefined ? {} : { session }),
    ...(weekly === undefined ? {} : { weekly }),
  };
  if (
    windows.some(({ id }) => id === API_CREDIT_WITHOUT_CLAUDE_CODE_WINDOW_ID) &&
    input.providers.find(({ instanceId }) => instanceId === selection.instanceId)?.driver ===
      "claudeAgent"
  ) {
    return {
      ...base,
      ...readings,
      state: "unavailable",
      reason: "Skipped: Anthropic does not let this API credit pay for Claude Code.",
    };
  }
  // What starts there now may be refused once, and continues as soon as the refill shows.
  if (input.refills?.(selection)) {
    return { ...base, ...readings, state: "ok", reason: "A banked reset is about to refill it." };
  }
  if (all !== undefined && isUsageSpent(all.usedPercent)) {
    return {
      ...base,
      ...readings,
      ...(all.resetsAt ? { resetsAt: all.resetsAt } : {}),
      state: "exhausted",
      reason: `Out of usage${all.resetsAt ? ` until ${all.resetsAt}` : ""}.`,
    };
  }
  // One more thread at the account's own pace, or at the pace of the work moving onto it.
  const sessionPace = load.burnPerThreadPerHour ?? load.modelPace?.session;
  const weeklyPace =
    load.weeklyBurnPerThreadPerHour ??
    load.modelPace?.weekly ??
    (sessionPace !== undefined && entry.sessionShareOfWeekly !== undefined
      ? (sessionPace * entry.sessionShareOfWeekly) / 100
      : undefined);
  const threads = load.running + 1;

  const rule = input.settings?.placementRules[placementAccountKey(selection)];
  const minimumFor = (count: number) =>
    placementMinimumReached({
      rule,
      session,
      weekly,
      credit,
      sessionPace,
      weeklyPace,
      threads: count,
      readingIntervalMs: input.readingIntervalMs ?? DEFAULT_READING_INTERVAL_MS,
    });
  const minimum = minimumFor(Math.max(1, load.running));
  if (minimum !== undefined) {
    return {
      ...base,
      ...readings,
      keepsMinimum: minimum,
      state: "over_threshold",
      reason: minimum.reason,
    };
  }
  // Requests are refused once the credit cannot pay for them, so threads leave before that.
  if (credit !== undefined && credit.usedPercent >= input.policy.switchAtPercent) {
    return {
      ...base,
      ...readings,
      state: "over_threshold",
      reason: `The API credit is ${percent(credit.usedPercent)} used, at or past the ${percent(input.policy.switchAtPercent)} switch point.`,
    };
  }
  const minimumWithNext = minimumFor(threads);
  const sessionUsable = 100 - (rule?.minSessionPercent ?? 0);
  const weeklyUsable = 100 - (rule?.minWeeklyPercent ?? 0);
  // A week a banked reset refills is used up first: a thread moved off it earlier would leave the
  // account just short of the limit, and the reset would never come.
  const usesUpWeek =
    rule?.useBankedResets === true &&
    rule.minWeeklyPercent === undefined &&
    placementBankedReset(selection, input.providers, input.sources, input.now, true) !== null;
  const limitingWeekly = usesUpWeek ? undefined : weekly;

  let weeklySlackSessions: number | undefined;
  if (weekly !== undefined && weekly.resetsAt) {
    // Without a known share, assume one session can spend the whole weekly window: the account
    // is then preferred only in its last few sessions, while what is left would otherwise expire.
    const needed =
      Math.max(0, weeklyUsable - weekly.usedPercent) / (entry.sessionShareOfWeekly ?? 100);
    const left =
      usableHours(input.now, Date.parse(weekly.resetsAt), input.policy.activeHours) / SESSION_HOURS;
    weeklySlackSessions = Math.round((left - needed) * 10) / 10;
  }
  // Interrupt and compact before a limit is hit, while the account can still run the compaction
  // (placementPreemptReason). An entry whose weekly allowance still has to be spent (slack at most
  // weeklyMoveSlackSessions) runs into the limit instead and moves without compaction.
  const fillsWeekly =
    weeklySlackSessions !== undefined &&
    weeklySlackSessions <=
      (input.policy.weeklyMoveSlackSessions ?? DEFAULT_WEEKLY_MOVE_SLACK_SESSIONS);
  const preempt = placementPreemptReason(
    session,
    limitingWeekly,
    entry,
    input.policy.switchAtPercent,
    load,
    input.now,
    input.readingIntervalMs,
  );
  if (preempt !== null && !fillsWeekly) {
    return {
      ...base,
      ...readings,
      ...(weeklySlackSessions === undefined ? {} : { weeklySlackSessions }),
      ...(preempt.kind === "weekly" ? { compactBeforeLimit: preempt.reason } : {}),
      state: "over_threshold",
      reason: preempt.reason,
    };
  }

  const runways = [
    runwayOf(
      session,
      sessionPace === undefined ? undefined : sessionPace * threads,
      input.now,
      Math.min(input.policy.switchAtPercent, sessionUsable),
    ),
    runwayOf(
      limitingWeekly,
      weeklyPace === undefined ? undefined : weeklyPace * threads,
      input.now,
      weeklyUsable,
    ),
  ].filter((minutes) => minutes !== undefined);
  const runwayMinutes = runways.length === 0 ? undefined : Math.min(...runways);

  const decision = {
    ...base,
    ...readings,
    ...(runwayMinutes === undefined ? {} : { runwayMinutes }),
    ...(preempt !== null && fillsWeekly ? { compactBeforeLimit: preempt.reason } : {}),
    ...(preempt !== null ||
    minimumWithNext !== undefined ||
    (session?.usedPercent ?? 0) >= input.policy.switchAtPercent
      ? { acceptsNewWork: false }
      : {}),
    ...(minimumWithNext === undefined ? {} : { keepsMinimum: minimumWithNext }),
    ...(weeklySlackSessions === undefined ? {} : { weeklySlackSessions }),
  };
  // A window that only fills before it resets keeps the profile order; one that fills within the
  // move runway would just send the thread on again.
  if (runwayMinutes !== undefined && runwayMinutes < PLACEMENT_MOVE_RUNWAY_MINUTES) {
    return {
      ...decision,
      state: "full",
      reason: `${load.running} running thread${load.running === 1 ? "" : "s"} plus one more would reach a limit in about ${Math.max(1, Math.round(runwayMinutes))} min.`,
    };
  }
  if (
    weeklySlackSessions !== undefined &&
    weeklySlackSessions <= input.policy.weeklySlackSessions
  ) {
    return {
      ...decision,
      state: "promoted",
      reason: `Preferred: using the rest of the weekly allowance takes all but ${weeklySlackSessions} of the session windows left before the weekly reset.`,
    };
  }
  return {
    ...decision,
    state: "ok",
    reason: session
      ? `Session window at ${percent(session.usedPercent)}.`
      : credit
        ? `API credit ${percent(credit.usedPercent)} used.`
        : "No usage reported; used in profile order.",
  };
}

const RUNNABLE = new Set(["ok", "promoted", "full"]);

export function placementAcceptsNewWork(entry: PlacementEntryDecision) {
  return RUNNABLE.has(entry.state) && entry.acceptsNewWork !== false;
}

/** A fresh turn needs headroom even when an in-flight turn is allowed to stay. */
export function placementAdmission(
  decision: PlacementProfileDecision,
  preferred?: ModelSelection,
): ModelSelection | null {
  const own = preferred && decision.ranked.find((entry) => sameEntry(entry.selection, preferred));
  if (own && placementAcceptsNewWork(own)) return own.selection;
  return decision.next ?? placementWaitTarget(decision, preferred);
}

/** When an entry runs again: 0 when it can run now, Infinity when its reset is unknown. */
function placementRunsAgainAt(entry: PlacementEntryDecision) {
  const at = (reset: string | undefined) => (reset ? Date.parse(reset) : Number.NaN);
  if (entry.state !== "exhausted") {
    if (entry.keepsMinimum === undefined) return 0;
    const reset = at(entry.keepsMinimum.resetsAt);
    return Number.isFinite(reset) ? reset : Number.POSITIVE_INFINITY;
  }
  // Every spent window must reset before the entry runs; one without a known reset is unknown.
  const spent = [entry.session, entry.weekly]
    .filter((window) => window !== undefined && isUsageSpent(window.usedPercent))
    .map((window) => at(window?.resetsAt));
  if (spent.some((reset) => !Number.isFinite(reset))) return Number.POSITIVE_INFINITY;
  const resets = [at(entry.resetsAt), ...spent].filter(Number.isFinite);
  return resets.length === 0 ? Number.POSITIVE_INFINITY : Math.max(...resets);
}

/**
 * The entry a turn starts on when no entry accepts new work: `preferred` when it is one, else
 * the entry that resets first. The turn runs into the usage limit and PlacementWorker resumes
 * it at the reset. Null when every entry is turned off or unavailable.
 */
export function placementWaitTarget(
  decision: PlacementProfileDecision,
  preferred?: ModelSelection,
): ModelSelection | null {
  const waiting = decision.ranked.filter(
    (entry) => entry.state !== "disabled" && entry.state !== "unavailable",
  );
  const own = preferred && waiting.find((entry) => sameEntry(entry.selection, preferred));
  if (own) return own.selection;
  let best: PlacementEntryDecision | undefined;
  for (const entry of waiting) {
    if (best === undefined || placementRunsAgainAt(entry) < placementRunsAgainAt(best))
      best = entry;
  }
  return best?.selection ?? null;
}

/** The profile's entries in the order a new thread tries them, and the one it starts on. */
export function rankPlacementProfile(input: PlacementRankInput): PlacementProfileDecision {
  const decided = input.profile.entries.map((entry, index) => ({
    index,
    decision: decideEntry(entry, input),
  }));
  const group = (state: string) =>
    state === "promoted" ? 0 : state === "ok" ? 1 : state === "full" ? 2 : 3;
  decided.sort(
    (a, b) =>
      group(a.decision.state) - group(b.decision.state) ||
      (a.decision.state === "promoted" && b.decision.state === "promoted"
        ? (a.decision.weeklySlackSessions ?? 0) - (b.decision.weeklySlackSessions ?? 0)
        : 0) ||
      a.index - b.index,
  );
  const ranked = decided.map(({ decision }) => decision);
  const next = ranked.find(placementAcceptsNewWork)?.selection ?? null;
  return { id: input.id, label: input.profile.label, next, ranked };
}

/** A usage limit that resets this soon after the failure is waited for on the same account. */
export const PLACEMENT_LIMIT_WAIT_MS = 30 * 60_000;

/**
 * Whether a thread that failed on a usage limit waits for the reset on its own account, which
 * keeps the provider's prompt cache, instead of moving: the limit resets within
 * PLACEMENT_LIMIT_WAIT_MS of the failure and no other entry of the profile is about to waste
 * its weekly allowance (slack at most weeklyMoveSlackSessions).
 */
export function placementWaitsForReset(input: {
  readonly decision: PlacementProfileDecision;
  readonly policy: PlacementPolicy;
  readonly current: ModelSelection;
  readonly failedAtMs: number;
  readonly resetAtMs: number;
}): boolean {
  const { failedAtMs, resetAtMs } = input;
  if (!Number.isFinite(resetAtMs) || resetAtMs <= failedAtMs) return false;
  if (resetAtMs - failedAtMs > PLACEMENT_LIMIT_WAIT_MS) return false;
  const limit = input.policy.weeklyMoveSlackSessions ?? DEFAULT_WEEKLY_MOVE_SLACK_SESSIONS;
  return !input.decision.ranked.some(
    (entry) =>
      entry.state === "promoted" &&
      placementAcceptsNewWork(entry) &&
      entry.weeklySlackSessions !== undefined &&
      entry.weeklySlackSessions <= limit &&
      !sameEntry(entry.selection, input.current),
  );
}

/**
 * Where a thread in the profile should move, or null to stay. A thread stays on its entry
 * while that entry can still run; it moves when the entry crossed the switch point, ran out,
 * was turned off, or is not part of the profile at all.
 */
/**
 * How long a thread must have been idle before its next turn may return it to a higher-ranked
 * account. By then the provider's prompt cache has expired, so the switch costs nothing extra.
 */
export const PLACEMENT_RETURN_IDLE_MS = 10 * 60_000;

/**
 * Where a thread's next turn returns to after it fell back to a lower-ranked account: the
 * profile's pick, once the thread has been idle for {@link PLACEMENT_RETURN_IDLE_MS} and the pick
 * ranks above the thread's own entry on the same provider instance. Null to stay. Without this,
 * a thread keeps the fallback account for the rest of its life.
 */
export function placementReturnTarget(
  decision: PlacementProfileDecision,
  current: ModelSelection,
  idleMs: number,
): { readonly to: ModelSelection; readonly reason: string } | null {
  const next = decision.next;
  if (next == null || idleMs < PLACEMENT_RETURN_IDLE_MS) return null;
  if (next.instanceId !== current.instanceId || sameEntry(next, current)) return null;
  const own = decision.ranked.findIndex((entry) => sameEntry(entry.selection, current));
  const pick = decision.ranked.findIndex((entry) => sameEntry(entry.selection, next));
  if (own === -1 || pick === -1 || pick > own) return null;
  // Only a preference returns a thread: the profile's order, or a promoted weekly allowance. An
  // own entry that merely predicts "full" still admits this thread, so leaving it is a demotion.
  const pickState = decision.ranked[pick]!.state;
  if (pickState !== "promoted" && pickState !== decision.ranked[own]!.state) return null;
  return {
    to: decision.ranked[pick]!.selection,
    reason: `${next.model} ranks above ${current.model} in the "${decision.label}" profile again`,
  };
}

/**
 * Where a thread on `current` moves, when its own entry no longer runs. A planned move, made
 * before the thread hit a limit, only goes where it lasts PLACEMENT_MOVE_RUNWAY_MINUTES;
 * otherwise it would soon be moved again.
 */
export function placementMoveTarget(
  decision: PlacementProfileDecision,
  current: ModelSelection,
  options?: { readonly planned?: boolean },
): { readonly to: ModelSelection; readonly reason: string } | null {
  const own = decision.ranked.find((entry) => sameEntry(entry.selection, current));
  if (own !== undefined && RUNNABLE.has(own.state)) return null;
  const to = decision.ranked.find(
    (entry) =>
      placementAcceptsNewWork(entry) &&
      !sameEntry(entry.selection, current) &&
      (options?.planned !== true ||
        (entry.runwayMinutes ?? Infinity) >= PLACEMENT_MOVE_RUNWAY_MINUTES),
  )?.selection;
  if (to === undefined) return null;
  return {
    to,
    reason:
      own === undefined
        ? `${current.model} is not part of the "${decision.label}" profile`
        : own.reason,
  };
}
