import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { canonicalJsonDigest } from "@t3tools/contracts/canonicalDigest";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  MAX_PLACEMENT_COOLDOWNS_PER_EXCHANGE,
  type PlacementCooldown,
  type PlacementWindowStart,
} from "@t3tools/contracts/placement";
import type { UsageLimitSourceSnapshot } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { MODEL_NOT_FOUND_FAILURE_CODE } from "@t3tools/provider-core/server/failure";
import {
  placementAcceptsNewWork,
  placementAccountKey,
  placementEntryKey,
  type PlacementLoad,
  PLACEMENT_SESSION_MS,
  type PlacementBankedReset,
  placementBankedReset,
  type PlacementProfileDecision,
  placementProfileOfTags,
  type PlacementReading,
  placementReading,
  rankPlacementProfile,
  resolvePlacementProfile,
  sameEntry,
} from "@t3tools/shared/placement";
import type { AccountIdentity } from "@t3tools/shared/usageLimits";
import { resolveServerBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";

const HOUR = 3_600_000;
/** How far back session readings count toward an account's burn rate. */
const BURN_WINDOW_MS = 45 * 60_000;
const MIN_BURN_SPAN_MS = 10 * 60_000;
/** No cooldown a linked environment reports is kept for longer than this. */
const MAX_PEER_COOLDOWN_MS = 8 * 24 * HOUR;
/** A peer not heard from for this long is forgotten, with what it reported. */
const PEER_COOLDOWN_STALE_MS = 10 * 60_000;

interface PeerCooldown {
  readonly until: number;
  /** The peer's provider named no reset, so `until` is a guess. */
  readonly guessed: boolean;
}

/** What one linked environment last reported; each report replaces the one before. */
interface PeerCooldowns {
  readonly receivedAt: number;
  readonly byAccount: ReadonlyMap<string, PeerCooldown>;
  readonly windowStarts: ReadonlyArray<WindowStart>;
}

/** An account's session window, named alike on every server without telling whose it is. */
export interface PlacementWindow {
  readonly key: string;
  readonly workspace?: string | undefined;
}

/** A session window a server starts, or waits to start while `claimedBy` names it. */
export interface WindowStart extends PlacementWindow {
  readonly until: number;
  readonly claimedBy?: EnvironmentId | undefined;
}

/** An account that ran out while a banked reset could bring it back. */
export interface PendingReset {
  /** Its threads wait for the refill until then, instead of moving. */
  readonly until: number;
  readonly banked: PlacementBankedReset;
  /** The latest reading before the refill. */
  before: PlacementReading | null;
  nextReadAt: number;
  /** A credit was used, here or elsewhere, so this wait uses no other. */
  used: boolean;
  /** When the spent windows would have reset without the credit used here. */
  resets: ReadonlyArray<number>;
}

interface Sample {
  readonly at: number;
  readonly used: number;
  readonly running: number;
}

/**
 * What the placement worker last saw: hub readings, threads running per account, measured
 * burn rates. Thread starts read it to choose an account without waiting on
 * a probe, so it is plain memory shared by the worker and the launch paths of one server.
 */
export interface PlacementBook {
  sources: ReadonlyArray<UsageLimitSourceSnapshot>;
  readonly running: Map<string, number>;
  /** The entry each of those threads is counted on. */
  readonly countedOn: Map<ThreadId, string>;
  readonly samples: Map<string, Sample[]>;
  readonly burn: Map<string, number>;
  readonly weeklySamples: Map<string, Sample[]>;
  readonly weeklyBurn: Map<string, number>;
  /** Accounts a provider refused here, until their reset. */
  readonly limitedUntilByAccount: Map<string, number>;
  /** Of those, the ones whose provider named no reset, so their end is a guess. */
  readonly guessedLimitAccounts: Set<string>;
  /** When each of those refusals happened; a usage reading taken later can end it early. */
  readonly limitedSinceByAccount: Map<string, number>;
  /** When a reading last ended a refusal early; the sweep must not record an older one again. */
  readonly limitReleasedAtByAccount: Map<string, number>;
  /**
   * Accounts a banked reset refilled, by `placementAccountKey`: the latest confirmation and
   * the cooldown ends a peer that has not read it yet still reports.
   */
  readonly refilledAccounts: Map<
    string,
    { readonly at: number; readonly staleEnds: ReadonlyArray<number> }
  >;
  /** Accounts waiting for a banked reset, by `placementAccountKey`. */
  readonly pendingResets: Map<string, PendingReset>;
  /** When a spent reading, and when only a refusal, may start each account's next wait. */
  readonly nextResetWait: Map<string, { readonly spent: number; readonly refused: number }>;
  /** Accounts this server's usage readings show spent, until their reset; replaced every sweep. */
  spentUntilByAccount: Map<string, number>;
  /** Entries whose provider could not route the model on a run here, until they are tried again. */
  readonly unroutableUntilByEntry: Map<string, number>;
  /**
   * Accounts each linked environment last reported refused or spent, keyed by the link it came
   * over (`peerCooldownSource`). A report replaces that link's entry, so a cooldown the peer has
   * cleared is gone here too.
   */
  readonly peerCooldownsBySource: Map<string, PeerCooldowns>;
  /** Session windows this server starts, until its usage shows them running. */
  windowStarts: ReadonlyArray<WindowStart>;
  /** Failed delegate runs placement will not move, so their parent hears them; by release time. */
  readonly releasedDelegateFailures: Map<string, number>;
}

export function makePlacementBook(): PlacementBook {
  return {
    sources: [],
    running: new Map(),
    countedOn: new Map(),
    samples: new Map(),
    burn: new Map(),
    weeklySamples: new Map(),
    weeklyBurn: new Map(),
    limitedUntilByAccount: new Map(),
    guessedLimitAccounts: new Set(),
    limitedSinceByAccount: new Map(),
    limitReleasedAtByAccount: new Map(),
    refilledAccounts: new Map(),
    pendingResets: new Map(),
    nextResetWait: new Map(),
    spentUntilByAccount: new Map(),
    unroutableUntilByEntry: new Map(),
    peerCooldownsBySource: new Map(),
    windowStarts: [],
    releasedDelegateFailures: new Map(),
  };
}

const shared = makePlacementBook();

export class PlacementBookRef extends Context.Reference<PlacementBook>(
  "t3/placement/PlacementBook",
  { defaultValue: () => shared },
) {}

/** The model an entry key runs, without the gateway account in front of it. */
function modelOfEntryKey(key: string) {
  const [instanceId = "", model = ""] = key.split("\u0000");
  return `${instanceId}\u0000${model.slice(model.indexOf("/") + 1)}`;
}

function fastestForModel(burn: ReadonlyMap<string, number>, model: string) {
  let fastest: number | undefined;
  for (const [key, rate] of burn) {
    if (modelOfEntryKey(key) === model && rate > (fastest ?? 0)) fastest = rate;
  }
  return fastest;
}

/** The load on each account, without `arriving`, the thread that asks where to run. */
function placementLoad(book: PlacementBook, arriving?: ThreadId) {
  const arrivingOn = arriving === undefined ? undefined : book.countedOn.get(arriving);
  return (selection: ModelSelection): PlacementLoad => {
    const key = placementEntryKey(selection);
    const burn = book.burn.get(key);
    const weekly = book.weeklyBurn.get(key);
    const model = modelOfEntryKey(key);
    const session = fastestForModel(book.burn, model);
    const weeklyPace = fastestForModel(book.weeklyBurn, model);
    return {
      running: Math.max(0, (book.running.get(key) ?? 0) - (arrivingOn === key ? 1 : 0)),
      ...(burn === undefined ? {} : { burnPerThreadPerHour: burn }),
      ...(weekly === undefined ? {} : { weeklyBurnPerThreadPerHour: weekly }),
      modelPace: {
        ...(session === undefined ? {} : { session }),
        ...(weeklyPace === undefined ? {} : { weekly: weeklyPace }),
      },
    };
  };
}

/**
 * Records one session reading for an account and refreshes its burn rate: the percent one
 * running thread spends per hour over the last readings. A drop means the window reset, so
 * the readings before it no longer count.
 */
export function recordSessionSample(book: PlacementBook, key: string, sample: Sample) {
  return recordBurnSample(book.samples, book.burn, key, sample);
}

/** The same for the weekly window. */
export function recordWeeklySample(book: PlacementBook, key: string, sample: Sample) {
  return recordBurnSample(book.weeklySamples, book.weeklyBurn, key, sample);
}

function recordBurnSample(
  book: Map<string, Sample[]>,
  burn: Map<string, number>,
  key: string,
  sample: Sample,
): number | undefined {
  const previous = book.get(key) ?? [];
  const last = previous.at(-1);
  if (last !== undefined && sample.at <= last.at) return burn.get(key);
  const reset = last !== undefined && sample.used + 0.5 < last.used;
  const kept = reset ? [] : previous.filter((entry) => sample.at - entry.at <= BURN_WINDOW_MS);
  if (reset) burn.delete(key);
  const samples = [...kept, sample];
  book.set(key, samples);
  const first = samples[0];
  if (first !== undefined) {
    const span = sample.at - first.at;
    const meanRunning = samples.reduce((total, entry) => total + entry.running, 0) / samples.length;
    if (span >= MIN_BURN_SPAN_MS && meanRunning >= 0.5) {
      burn.set(key, Math.max(0, (sample.used - first.used) / (span / HOUR) / meanRunning));
    }
  }
  return burn.get(key);
}

// Gateway Codex and Claude expose several models per named account on one
// instance. Antigravity pools can have separate limits for each routed model.
// Linked environments compare these keys, so they name the account the same way everywhere.
export function placementCooldownKey(selection: Pick<ModelSelection, "instanceId" | "model">) {
  const slash = selection.model.indexOf("/");
  const account =
    (selection.instanceId === "codex" || selection.instanceId === "claudeAgent") && slash > 0
      ? selection.model.slice(0, slash)
      : selection.model;
  return `${selection.instanceId}/${account}`;
}

export function recordPlacementLimit(
  book: PlacementBook,
  selection: ModelSelection,
  failedAt: number,
  reportedReset: number,
) {
  const reported = Number.isFinite(reportedReset) && reportedReset > failedAt;
  const until = reported ? reportedReset : failedAt + 10 * 60_000;
  const key = placementCooldownKey(selection);
  if (failedAt <= (book.limitReleasedAtByAccount.get(key) ?? -Infinity)) return;
  if (until <= (book.limitedUntilByAccount.get(key) ?? 0)) return;
  book.limitedUntilByAccount.set(key, until);
  book.limitedSinceByAccount.set(key, failedAt);
  if (reported) book.guessedLimitAccounts.delete(key);
  else book.guessedLimitAccounts.add(key);
}

/** An unroutable model is usually a disabled gateway account; this long, then one run tries it again. */
const UNROUTABLE_RECHECK_MS = 10 * 60_000;

export function recordUnroutableEntry(
  book: PlacementBook,
  selection: ModelSelection,
  failedAt: number,
) {
  const key = placementEntryKey(selection);
  const until = failedAt + UNROUTABLE_RECHECK_MS;
  if (until > (book.unroutableUntilByEntry.get(key) ?? 0)) {
    book.unroutableUntilByEntry.set(key, until);
  }
}

/** How long a parent's delegate result waits while placement moves a delegate its account failed. */
const DELEGATE_FAILURE_HOLD_MS = 5 * 60_000;

/** Whether placement moves a delegate after this failure, so its parent hears the next run. */
export function delegateFailureHeld(
  book: PlacementBook,
  input: {
    readonly tags: ReadonlyArray<string> | undefined;
    readonly runId: string;
    readonly completedAt: number;
    readonly failure: { readonly class: string; readonly code: string | null } | undefined;
    readonly now: number;
  },
) {
  return (
    placementProfileOfTags(input.tags) !== null &&
    input.failure !== undefined &&
    (input.failure.class === "usage_limit" ||
      input.failure.code === MODEL_NOT_FOUND_FAILURE_CODE) &&
    input.now - input.completedAt < DELEGATE_FAILURE_HOLD_MS &&
    !book.releasedDelegateFailures.has(input.runId)
  );
}

/** Placement leaves this failed run where it is, so its parent hears it. False when nothing held it. */
export function releaseDelegateFailure(
  book: PlacementBook,
  runId: string,
  failedAt: number,
  now: number,
) {
  for (const [id, at] of book.releasedDelegateFailures) {
    if (now - at > DELEGATE_FAILURE_HOLD_MS) book.releasedDelegateFailures.delete(id);
  }
  if (now - failedAt >= DELEGATE_FAILURE_HOLD_MS || book.releasedDelegateFailures.has(runId)) {
    return false;
  }
  book.releasedDelegateFailures.set(runId, now);
  return true;
}

/**
 * Ends a refusal early once a usage reading taken after it shows room below the switch point.
 * A gateway pool refuses with the reset of the member it tried, while other members still
 * have usage; that reset can be weeks away.
 */
function releaseLimitOnLaterReading(
  book: PlacementBook,
  entry: PlacementProfileDecision["ranked"][number],
  input: {
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly now: number;
  },
) {
  if (entry.state !== "ok" && entry.state !== "promoted") return;
  const key = placementCooldownKey(entry.selection);
  const since = book.limitedSinceByAccount.get(key);
  const reading = placementReading(entry.selection, input.providers, book.sources, input.now);
  if (since === undefined || reading === null || reading.windows.length === 0) return;
  if (!(reading.checkedAt > since)) return;
  releasePlacementLimit(book, entry.selection, reading.checkedAt);
}

/** Ends a refusal of the selection's account early: it has room again as of `at`. */
function releasePlacementLimit(book: PlacementBook, selection: ModelSelection, at: number) {
  const key = placementCooldownKey(selection);
  book.limitReleasedAtByAccount.set(key, at);
  book.limitedUntilByAccount.delete(key);
  book.guessedLimitAccounts.delete(key);
  book.limitedSinceByAccount.delete(key);
}

/**
 * A banked reset refilled the account of `selection`; `selections` are all the entries, and
 * `resets` when the spent windows would have reset.
 */
export function recordPlacementRefill(
  book: PlacementBook,
  selection: ModelSelection,
  selections: Iterable<ModelSelection>,
  refill: {
    readonly at: number;
    readonly resets: ReadonlyArray<number>;
  },
) {
  const account = placementAccountKey(selection);
  const staleEnds = [...refill.resets];
  for (const other of selections) {
    if (placementAccountKey(other) !== account) continue;
    releasePlacementLimit(book, other, refill.at);
    for (const peer of book.peerCooldownsBySource.values()) {
      const cooldown = peer.byAccount.get(placementCooldownKey(other));
      if (cooldown !== undefined) staleEnds.push(cooldown.until);
    }
  }
  book.refilledAccounts.set(account, { at: refill.at, staleEnds });
}

/** A turn started before the refill showed up can still report the old limit a little later. */
const REFILL_LAG_MS = 15_000;

/** Whether the limit a run met there was cleared by a banked reset since. */
export function placementRefilledSince(
  book: PlacementBook,
  selection: ModelSelection,
  run: { readonly requestedAt: number; readonly failedAt: number },
) {
  const refill = book.refilledAccounts.get(placementAccountKey(selection));
  if (refill === undefined) return false;
  return (
    run.failedAt <= refill.at ||
    (run.requestedAt < refill.at && run.failedAt <= refill.at + REFILL_LAG_MS)
  );
}

/** Whether one of these selections holds a refusal here that a fresh usage reading could end. */
export function holdsReleasableLimit(
  book: PlacementBook,
  selections: Iterable<ModelSelection>,
  now: number,
) {
  for (const selection of selections) {
    if (
      book.limitedSinceByAccount.has(placementCooldownKey(selection)) &&
      placementLimitedUntil(book, selection, now) !== null
    ) {
      return true;
    }
  }
  return false;
}

export function placementLimitedUntil(book: PlacementBook, selection: ModelSelection, now: number) {
  const reset = book.limitedUntilByAccount.get(placementCooldownKey(selection)) ?? 0;
  return reset > now ? reset : null;
}

/** Names a link a report came over: one this server made, or a peer's link to this server. */
export type PeerCooldownSource =
  | { readonly environmentId: string }
  | { readonly linkSessionId: string };

function peerCooldownSource(source: PeerCooldownSource) {
  return "environmentId" in source
    ? `environment:${source.environmentId}`
    : `link-session:${source.linkSessionId}`;
}

/** The latest a cooldown counts until, and whether that end is only a guess. */
function laterCooldown(a: PeerCooldown | undefined, b: PeerCooldown): PeerCooldown {
  if (a === undefined || b.until > a.until) return b;
  // At the same end, a reported reset beats a guess.
  return b.until === a.until && !b.guessed ? b : a;
}

/** Two readings of one window can name its reset a few seconds apart. */
const SAME_RESET_MS = 60_000;

function peerLimitedUntil(book: PlacementBook, selection: ModelSelection, now: number) {
  const key = placementCooldownKey(selection);
  const staleEnds = book.refilledAccounts.get(placementAccountKey(selection))?.staleEnds ?? [];
  let latest: PeerCooldown | undefined;
  for (const peer of book.peerCooldownsBySource.values()) {
    if (now - peer.receivedAt > PEER_COOLDOWN_STALE_MS) continue;
    const cooldown = peer.byAccount.get(key);
    if (cooldown === undefined || cooldown.until <= now) continue;
    if (staleEnds.some((end) => Math.abs(end - cooldown.until) < SAME_RESET_MS)) continue;
    latest = laterCooldown(latest, cooldown);
  }
  return latest ?? null;
}

/**
 * Replaces what one linked environment reported with its latest report, each end capped at
 * MAX_PEER_COOLDOWN_MS from now. Peers not heard from in PEER_COOLDOWN_STALE_MS are dropped.
 */
export function recordPeerCooldowns(
  book: PlacementBook,
  source: PeerCooldownSource,
  cooldowns: ReadonlyArray<PlacementCooldown>,
  now: number,
  windowStarts: ReadonlyArray<PlacementWindowStart> = [],
) {
  for (const [id, peer] of book.peerCooldownsBySource) {
    if (now - peer.receivedAt > PEER_COOLDOWN_STALE_MS) book.peerCooldownsBySource.delete(id);
  }
  const byAccount = new Map<string, PeerCooldown>();
  for (const cooldown of cooldowns) {
    const until = Math.min(DateTime.toEpochMillis(cooldown.until), now + MAX_PEER_COOLDOWN_MS);
    if (until <= now) continue;
    const entry = { until, guessed: cooldown.guessed === true };
    byAccount.set(cooldown.key, laterCooldown(byAccount.get(cooldown.key), entry));
  }
  book.peerCooldownsBySource.set(peerCooldownSource(source), {
    receivedAt: now,
    byAccount,
    windowStarts: windowStarts.map((start) => ({
      ...start,
      until: Math.min(DateTime.toEpochMillis(start.until), now + PLACEMENT_SESSION_MS),
    })),
  });
}

export function placementWindow(
  { login, workspace }: AccountIdentity,
  windowId: string,
): PlacementWindow {
  return {
    key: canonicalJsonDigest([login, windowId]),
    ...(workspace === undefined ? {} : { workspace: canonicalJsonDigest([login, workspace]) }),
  };
}

const sameWindow = (a: PlacementWindow, b: PlacementWindow) =>
  a.key === b.key &&
  (a.workspace === undefined || b.workspace === undefined || a.workspace === b.workspace);

/** What linked environments last reported about starting this window. */
export function peerWindowStarts(
  book: PlacementBook,
  window: PlacementWindow,
  now: number,
): ReadonlyArray<WindowStart> {
  return [...book.peerCooldownsBySource.values()].flatMap((peer) =>
    now - peer.receivedAt > PEER_COOLDOWN_STALE_MS
      ? []
      : peer.windowStarts.filter((start) => start.until > now && sameWindow(start, window)),
  );
}

/** Whether this server itself starts this window. */
export function startsWindow(book: PlacementBook, window: PlacementWindow, now: number) {
  return book.windowStarts.some((start) => start.until > now && sameWindow(start, window));
}

/** Records how far this server is with starting a window; null ends it. */
export function recordWindowStart(
  book: PlacementBook,
  window: PlacementWindow,
  start: Pick<WindowStart, "until" | "claimedBy"> | null,
) {
  book.windowStarts = [
    ...book.windowStarts.filter((other) => !sameWindow(other, window)),
    ...(start === null ? [] : [{ ...window, ...start }]),
  ];
}

/** The windows this server itself starts, never what peers reported, as with cooldowns. */
export function shareableWindowStarts(
  book: PlacementBook,
  now: number,
): ReadonlyArray<PlacementWindowStart> {
  return book.windowStarts
    .filter(({ until }) => until > now)
    .slice(0, MAX_PLACEMENT_COOLDOWNS_PER_EXCHANGE)
    .map(({ key, workspace, until, claimedBy }) => ({
      key,
      until: DateTime.makeUnsafe(until),
      ...(workspace === undefined ? {} : { workspace }),
      ...(claimedBy === undefined ? {} : { claimedBy }),
    }));
}

/**
 * Forgets what came over links this server made and no longer has. Links peers made here end
 * with their sessions, so those reports age out after PEER_COOLDOWN_STALE_MS instead.
 */
export function forgetUnlinkedPeerCooldowns(
  book: PlacementBook,
  linkedEnvironmentIds: ReadonlyArray<string>,
) {
  const linked = new Set(
    linkedEnvironmentIds.map((environmentId) => peerCooldownSource({ environmentId })),
  );
  for (const source of book.peerCooldownsBySource.keys()) {
    if (source.startsWith("environment:") && !linked.has(source)) {
      book.peerCooldownsBySource.delete(source);
    }
  }
}

/**
 * The cooldowns this server found itself, never what peers reported: a peer that clears its own
 * cooldown must not hear it back from another machine. At most
 * MAX_PLACEMENT_COOLDOWNS_PER_EXCHANGE, the soonest-ending dropped first.
 */
export function shareablePlacementCooldowns(
  book: PlacementBook,
  now: number,
): ReadonlyArray<PlacementCooldown> {
  const merged = new Map<string, PeerCooldown>();
  for (const [key, until] of book.limitedUntilByAccount) {
    if (until <= now) continue;
    const guessed = book.guessedLimitAccounts.has(key);
    merged.set(key, laterCooldown(merged.get(key), { until, guessed }));
  }
  for (const [key, until] of book.spentUntilByAccount) {
    if (until > now) merged.set(key, laterCooldown(merged.get(key), { until, guessed: false }));
  }
  return [...merged]
    .toSorted(([, a], [, b]) => b.until - a.until)
    .slice(0, MAX_PLACEMENT_COOLDOWNS_PER_EXCHANGE)
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([key, { until, guessed }]) => ({
      key,
      until: DateTime.makeUnsafe(until),
      ...(guessed ? { guessed: true } : {}),
    }));
}

/**
 * The banked reset a wait should start for: the account ran out and its rule spends one. A provider
 * can refuse a run, here or on a linked environment, before a reading shows the account spent.
 */
export function dueBankedReset(
  book: PlacementBook,
  selection: ModelSelection,
  input: {
    readonly settings: ServerSettings;
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly now: number;
  },
) {
  const account = placementAccountKey(selection);
  if (input.settings.placementRules[account]?.useBankedResets !== true) return null;
  const { now } = input;
  const next = book.nextResetWait.get(account);
  const banked = (ifSpent?: "session" | "weekly") =>
    placementBankedReset(selection, input.providers, book.sources, now, ifSpent);
  const spent = now >= (next?.spent ?? 0) ? banked() : null;
  if (spent !== null) return spent;
  const refused =
    now >= (next?.refused ?? 0) &&
    (placementLimitedUntil(book, selection, now) !== null ||
      peerLimitedUntil(book, selection, now) !== null);
  return refused ? (banked("session") ?? banked("weekly")) : null;
}

export function decideProfile(
  book: PlacementBook,
  input: {
    readonly profileId: string;
    readonly settings: ServerSettings;
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly now: number;
    readonly projectId?: ProjectId | null;
    /** The stopped thread this decides for, so it does not count against its own account. */
    readonly arriving?: ThreadId;
  },
): PlacementProfileDecision | null {
  const profile = resolvePlacementProfile(input.settings.placementProfiles, input.profileId);
  if (profile === undefined) return null;
  // Also before the sweep starts the wait: a turn sent in between must not leave the account.
  const refills = (selection: ModelSelection) => {
    const pending = book.pendingResets.get(placementAccountKey(selection));
    return pending === undefined
      ? dueBankedReset(book, selection, input) !== null
      : input.now < pending.until;
  };
  const decision = rankPlacementProfile({
    id: input.profileId,
    profile,
    policy: input.settings.placementPolicy,
    providers: input.providers,
    sources: book.sources,
    now: input.now,
    load: placementLoad(book, input.arriving),
    settings: input.settings,
    refills,
    readingIntervalMs: Duration.toMillis(
      resolveServerBackgroundActivitySettings(input.settings).providerHealthRefreshInterval,
    ),
    ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
  });
  const ranked = decision.ranked.map((entry) => {
    if (entry.state === "disabled" || entry.state === "unavailable") return entry;
    if ((book.unroutableUntilByEntry.get(placementEntryKey(entry.selection)) ?? 0) > input.now) {
      return {
        selection: entry.selection,
        runningThreads: entry.runningThreads,
        state: "unavailable" as const,
        reason: `Skipped: its provider could not route ${entry.selection.model} on the last run.`,
      };
    }
    if (refills(entry.selection)) return entry;
    releaseLimitOnLaterReading(book, entry, input);
    const reset = placementLimitedUntil(book, entry.selection, input.now);
    if (reset !== null) {
      const guessed = book.guessedLimitAccounts.has(placementCooldownKey(entry.selection));
      return {
        ...entry,
        state: "exhausted" as const,
        reason: "The provider rejected a run on this account until its quota resets.",
        // A guessed end is no reading; nothing should wait on it as on a known reset.
        ...(guessed
          ? {}
          : {
              session: {
                usedPercent: 100,
                resetsAt: DateTime.formatIso(DateTime.makeUnsafe(reset)),
              },
            }),
      };
    }
    const peer = peerLimitedUntil(book, entry.selection, input.now);
    if (peer !== null && entry.state !== "exhausted") {
      return {
        ...entry,
        state: "exhausted" as const,
        reason: "A linked environment reports this account is out of usage until its reset.",
        // As for a local guess: nothing should wait on an end the peer's provider never named.
        ...(peer.guessed
          ? {}
          : {
              session: {
                usedPercent: 100,
                resetsAt: DateTime.formatIso(DateTime.makeUnsafe(peer.until)),
              },
            }),
      };
    }
    return entry;
  });
  return { ...decision, ranked, next: ranked.find(placementAcceptsNewWork)?.selection ?? null };
}

/** Why a turn of `arriving` may not start on `selection`: its account is at the minimum it keeps. */
export function placementMinimumHold(
  book: PlacementBook,
  input: Parameters<typeof decideProfile>[1] & {
    readonly arriving: ThreadId;
    readonly selection: ModelSelection;
  },
) {
  const own = decideProfile(book, input)?.ranked.find((entry) =>
    sameEntry(entry.selection, input.selection),
  );
  // A spent account tells of its own reset, which the provider's refusal names.
  return own === undefined || own.state === "exhausted" ? undefined : own.keepsMinimum;
}
