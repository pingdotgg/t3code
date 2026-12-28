import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import {
  DEFAULT_PLACEMENT_POLICY,
  PLACEMENT_MINIMUM_FAILURE_CODE,
} from "@t3tools/contracts/placement";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageWindow,
  UsageLimitSourceSnapshot,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { placementEntryKey } from "@t3tools/shared/placement";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "@effect/vitest";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import {
  classifyRestartCause,
  evaluateDelegateRestart,
  RESTART_BACKOFF_MS,
  type RestartRecord,
} from "./delegateRestart.ts";
import {
  decideProfile,
  forgetUnlinkedPeerCooldowns,
  makePlacementBook,
  peerWindowStarts,
  type PlacementBook,
  PlacementBookRef,
  placementLimitedUntil,
  placementMinimumHold,
  recordPeerCooldowns,
  recordPlacementLimit,
  recordPlacementRefill,
  recordSessionSample,
  shareablePlacementCooldowns,
} from "./PlacementBook.ts";
import {
  answerPeerCooldowns,
  claimWindowStart,
  exchangePeerCooldowns,
  localCooldownFingerprint,
  PlacementPeers,
} from "./PlacementPeerCooldowns.ts";
import { launchProfileId } from "./placementLaunch.ts";
import { pickLeavesProfile, placementTagCommands } from "./placementPick.ts";
import {
  continuationText,
  makePlacementWorker,
  parentNoticeText,
  shortAccountLabel,
} from "./PlacementWorker.ts";

const claude = (model: string) => ({ instanceId: ProviderInstanceId.make("claudeAgent"), model });

const settings: ServerSettings = {
  ...DEFAULT_SERVER_SETTINGS,
  placementProfiles: {
    coding: { label: "Coding", entries: [{ selection: claude("claude-david/x"), enabled: true }] },
    review: { label: "Review", entries: [{ selection: claude("claude-1/x"), enabled: true }] },
  },
  placementPolicy: DEFAULT_PLACEMENT_POLICY,
};

describe("launchProfileId", () => {
  it("prefers the requested profile, then the parent's", () => {
    const pinned = false;
    expect(
      launchProfileId({ settings, requested: "review", parentProfile: "coding", pinned }),
    ).toBe("review");
    expect(launchProfileId({ settings, parentProfile: "coding", pinned })).toBe("coding");
    expect(launchProfileId({ settings, pinned })).toBeNull();
  });

  it("puts a pinned model in no profile, even one that lists it", () => {
    expect(
      launchProfileId({ settings, requested: "review", parentProfile: "coding", pinned: true }),
    ).toBeNull();
    expect(
      launchProfileId({ settings, requested: "", parentProfile: "coding", pinned: false }),
    ).toBeNull();
  });

  it("ignores a profile that is not configured", () => {
    expect(launchProfileId({ settings, requested: "gone", pinned: false })).toBeNull();
  });
});

describe("recordSessionSample", () => {
  const minute = 60_000;

  it("measures percent per running thread per hour", () => {
    const book = makePlacementBook();
    recordSessionSample(book, "k", { at: 0, used: 10, running: 2 });
    recordSessionSample(book, "k", { at: 15 * minute, used: 15, running: 2 });
    // 5% in 15 minutes with two threads: 10% per thread per hour.
    expect(recordSessionSample(book, "k", { at: 30 * minute, used: 20, running: 2 })).toBeCloseTo(
      10,
    );
  });

  it("averages over the 45-minute window and ignores duplicate reading timestamps", () => {
    const book = makePlacementBook();
    for (const [offset, used] of [
      [0, 18],
      [20, 24],
      [20, 24],
      [27, 49],
      [34, 68],
    ] as const) {
      recordSessionSample(book, "k", { at: offset * minute, used, running: 2 });
    }
    expect(book.samples.get("k")).toHaveLength(4);
    expect(book.burn.get("k")).toBeCloseTo((50 * 60) / (34 * 2));
  });

  it("starts over when the window resets", () => {
    const book = makePlacementBook();
    recordSessionSample(book, "k", { at: 0, used: 80, running: 1 });
    recordSessionSample(book, "k", { at: 20 * minute, used: 90, running: 1 });
    recordSessionSample(book, "k", { at: 25 * minute, used: 2, running: 1 });
    expect(book.samples.get("k")).toHaveLength(1);
    expect(book.burn.get("k")).toBeUndefined();
  });

  it("learns nothing while no thread runs", () => {
    const book = makePlacementBook();
    recordSessionSample(book, "k", { at: 0, used: 10, running: 0 });
    expect(recordSessionSample(book, "k", { at: 30 * minute, used: 12, running: 0 })).toBe(
      undefined,
    );
  });
});

describe("move messages", () => {
  it("tell the moved thread and its parent what happened", () => {
    const from = claude("claude-david/x");
    const to = claude("claude-1/x");
    expect(continuationText(from, to, "A limit is at 96%.")).toContain(
      "moved from claude-david/x to claude-1/x: A limit is at 96%",
    );
    expect(parentNoticeText("thread-1" as never, from, to, "A limit is at 96%.")).toContain(
      "no action is needed",
    );
  });
});

describe("placementTagCommands", () => {
  const base = { threadId: "thread-1" as never, commandId: "cmd" };

  it("swaps the thread's placement tag and keeps its other tags", () => {
    const commands = placementTagCommands({
      ...base,
      tags: ["mine", "placement:coding"],
      profileId: "review",
    });
    expect(commands.map((command) => [command.tag, command.tagged])).toEqual([
      ["placement:coding", false],
      ["placement:review", true],
    ]);
  });

  it("does nothing when the thread already has the tag, and clears it for no profile", () => {
    expect(
      placementTagCommands({ ...base, tags: ["placement:coding"], profileId: "coding" }),
    ).toEqual([]);
    expect(
      placementTagCommands({ ...base, tags: ["placement:coding"], profileId: null }).map(
        (command) => command.tagged,
      ),
    ).toEqual([false]);
  });
});

describe("pickLeavesProfile", () => {
  const david = claude("claude-david/claude-opus-5-5");
  const one = claude("claude-1/claude-opus-5-5");

  it("takes a thread out of its profile on an explicit pick, even of its own account", () => {
    expect(pickLeavesProfile("thread.model-selection.set", david, david)).toBe(true);
    expect(pickLeavesProfile("thread.model-selection.set", one, david)).toBe(true);
    expect(pickLeavesProfile("message.dispatch", one, david)).toBe(true);
  });

  it("keeps the profile for a message on the thread's own account, whatever its options", () => {
    expect(
      pickLeavesProfile(
        "message.dispatch",
        { ...david, options: [{ id: "effort", value: "max" }] },
        david,
      ),
    ).toBe(false);
  });
});

describe("shortAccountLabel", () => {
  it("extracts the account prefix before slash or falls back to the model slug", () => {
    expect(shortAccountLabel(claude("claude-david/claude-opus-5-5"))).toBe("claude-david");
    expect(shortAccountLabel(claude("gpt-6-astra"))).toBe("gpt-6-astra");
  });
});

const provider: ServerProvider = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  driver: ProviderDriverKind.make("claudeAgent"),
  displayName: "Claude",
  supportsTextGeneration: true,
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated", endpoint: "http://hub" },
  checkedAt: "2026-11-21T18:00:00.000Z",
  models: [
    {
      slug: "claude-david/claude-opus-5-5",
      name: "Opus 5.5 · claude-david",
      isCustom: false,
      supportsTextGeneration: true,
      capabilities: null,
    },
    {
      slug: "claude-1/claude-opus-5-5",
      name: "Opus 5.5 · claude-1",
      isCustom: false,
      supportsTextGeneration: true,
      capabilities: null,
    },
  ],
  slashCommands: [],
  skills: [],
};

const david = claude("claude-david/claude-opus-5-5");
const one = claude("claude-1/claude-opus-5-5");
const codexSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "make/gpt-6.2-sol",
};
/** A second provider instance, for moves that cross providers. */
const codexProvider: ServerProvider = {
  ...provider,
  instanceId: codexSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  displayName: "Codex",
  models: [
    {
      slug: codexSelection.model,
      name: codexSelection.model,
      isCustom: false,
      supportsTextGeneration: true,
      capabilities: null,
    },
  ],
};

const codingSettings = (davidEnabled = true): ServerSettings => ({
  ...DEFAULT_SERVER_SETTINGS,
  placementProfiles: {
    coding: {
      label: "Coding",
      entries: [
        { selection: david, enabled: davidEnabled },
        { selection: one, enabled: true },
      ],
    },
  },
});

const profileThread = (overrides: Record<string, unknown>) =>
  ({
    id: ThreadId.make("thr-q"),
    projectId: "proj-1" as never,
    title: "Long task",
    modelSelection: david,
    runtimeMode: "full-access",
    interactionMode: "default",
    status: "running",
    activityRunStatus: "running",
    activeRunId: RunId.make("run-active"),
    latestRunId: RunId.make("run-active"),
    latestRunCompletedAt: null,
    lastErrorClass: null,
    pendingRuntimeRequest: null,
    tags: ["placement:coding"],
    archivedAt: null,
    updatedAt: DateTime.makeUnsafe("2026-11-21T18:00:00.000Z"),
    lineage: { parentThreadId: null, relationshipToParent: null },
    ...overrides,
  }) as unknown as OrchestrationV2ThreadShell;

/** What a test changes between and during sweeps. */
interface Hub {
  sources: ReadonlyArray<UsageLimitSourceSnapshot>;
  settings: ServerSettings;
}

/** A worker against one profile thread, with the queue's runs kept as dispatches change them. */
const harness = (input: {
  readonly thread: OrchestrationV2ThreadShell;
  /** More threads in the shell next to `thread`. */
  readonly others?: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly settings: ServerSettings;
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly nowMs: () => number;
  readonly queued?: ReadonlyArray<{ readonly id: string; readonly userMessageId: string }>;
  readonly sources?: ReadonlyArray<UsageLimitSourceSnapshot>;
  readonly messages?: ReadonlyArray<Record<string, unknown>>;
  readonly turnItems?: ReadonlyArray<Record<string, unknown>>;
  /** What the hub reports once it is read again, and once a banked reset was used. */
  readonly onRefresh?: (hub: Hub) => void;
  readonly onRedeem?: (hub: Hub) => void;
  /** Runs when the worker sends an account the request that starts its 5-hour window. */
  readonly onSessionStart?: (selection: ModelSelection) => void;
  readonly book?: PlacementBook;
  readonly peers?: PlacementPeers["Service"];
  readonly parentRecord?:
    | {
        readonly archivedAt?: DateTime.Utc | null;
        readonly settledOverride?: "settled" | null;
        readonly cancelledRunId?: RunId;
      }
    | null
    | undefined;
}) =>
  Effect.gen(function* () {
    const dispatched: Array<Record<string, unknown> & { readonly type: string }> = [];
    const parentNotices: Array<Record<string, unknown>> = [];
    const recovered: Array<string> = [];
    const arms: Array<Record<string, unknown>> = [];
    let readingRequests = 0;
    const redeemed: Array<Record<string, unknown>> = [];
    const hub: Hub = { sources: input.sources ?? [], settings: input.settings };
    const state = {
      thread: input.thread,
      runs: (input.queued ?? []).map((run, index) => ({
        ...run,
        status: "queued",
        ordinal: 10 + index,
        queuePosition: index + 1,
        requestedAt: DateTime.makeUnsafe("2026-11-21T18:00:00.000Z"),
      })) as Array<Record<string, unknown>>,
    };
    const layer = Layer.mergeAll(
      Layer.succeed(ServerSettingsService.ServerSettingsService, {
        getSettings: Effect.sync(() => hub.settings),
      } as unknown as ServerSettingsService.ServerSettingsService["Service"]),
      Layer.succeed(ProviderRegistry.ProviderRegistry, {
        getProviders: Effect.succeed(input.providers ?? [provider]),
      } as unknown as ProviderRegistry.ProviderRegistry["Service"]),
      Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
        getInstance: () =>
          Effect.succeed({
            enabled: true,
            textGeneration: {
              generateThreadTitle: (request: { readonly modelSelection: ModelSelection }) =>
                Effect.sync(() => {
                  input.onSessionStart?.(request.modelSelection);
                  return { title: "Hi" };
                }),
            },
          }),
      } as unknown as ProviderInstanceRegistry.ProviderInstanceRegistry["Service"]),
      Layer.succeed(UsageLimitSources.UsageLimitSources, {
        current: Effect.sync(() => hub.sources),
        refresh: Effect.sync(() => {
          readingRequests += 1;
          input.onRefresh?.(hub);
        }),
        consumeResetCredit: (request: Record<string, unknown>) =>
          Effect.sync(() => {
            redeemed.push(request);
            input.onRedeem?.(hub);
            return { outcome: "reset" };
          }),
      } as unknown as UsageLimitSources.UsageLimitSources["Service"]),
      Layer.succeed(ProjectionStore.ProjectionStoreV2, {
        getShellSnapshot: () =>
          Effect.sync(() => ({ threads: [state.thread, ...(input.others ?? [])] })),
        getThreadRecords: () => {
          if (input.parentRecord === null) return Effect.fail({ _tag: "ParentLookupError" });
          const parent = input.parentRecord ?? {};
          return Effect.sync(() => ({
            thread: {
              archivedAt: parent.archivedAt ?? null,
              deletedAt: null,
              settledOverride: parent.settledOverride ?? null,
            },
            subagents: [
              {
                id: "task-1",
                origin: "app_owned",
                childThreadId: state.thread.id,
                ...(parent.cancelledRunId === undefined
                  ? {}
                  : { cancelledRunId: parent.cancelledRunId }),
              },
            ],
            runs: state.runs,
            messages: input.messages ?? [],
            turnItems: input.turnItems ?? [],
          }));
        },
      } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
      Layer.succeed(ThreadManagement.ThreadManagementService, {
        dispatch: (cmd: Record<string, unknown> & { readonly type: string }) =>
          Effect.sync(() => {
            dispatched.push(cmd);
            const mode = cmd.dispatchMode as { readonly type: string } | undefined;
            if (cmd.type === "message.dispatch" && mode?.type === "queue_after_active") {
              state.runs = [
                ...state.runs,
                {
                  id: `run-for-${String(cmd.messageId)}`,
                  userMessageId: cmd.messageId,
                  status: "queued",
                  ordinal: 10 + state.runs.length,
                  queuePosition: state.runs.length + 1,
                  requestedAt: DateTime.makeUnsafe("2026-11-21T18:30:00.000Z"),
                },
              ];
            }
            if (cmd.type === "queued-run.cancel") {
              state.runs = state.runs.map((run) =>
                run.id === cmd.runId ? { ...run, status: "cancelled" } : run,
              );
            }
          }),
      } as unknown as ThreadManagement.ThreadManagementService["Service"]),
      Layer.succeed(Orchestrator.OrchestratorV2, {
        dispatch: (cmd: Record<string, unknown>) =>
          Effect.sync(() => {
            parentNotices.push(cmd);
          }),
        recoverDelegatedTask: (threadId: string) =>
          Effect.sync(() => {
            recovered.push(threadId);
          }),
        autoArmLimitRecovery: (arm: { readonly limitRecovery: Record<string, unknown> }) =>
          Effect.sync(() => {
            arms.push(arm.limitRecovery);
            state.thread = {
              ...state.thread,
              limitRecovery: arm.limitRecovery,
            } as unknown as OrchestrationV2ThreadShell;
          }),
      } as unknown as Orchestrator.OrchestratorV2["Service"]),
    );
    const book = input.book ?? makePlacementBook();
    const worker = yield* makePlacementWorker({ nowMs: input.nowMs }).pipe(
      Effect.provide(layer),
      Effect.provideService(PlacementBookRef, book),
      Effect.provideService(
        PlacementPeers,
        input.peers ?? { claimWindowStart: () => Effect.succeed(true) },
      ),
    );
    return {
      book,
      worker,
      dispatched,
      parentNotices,
      recovered,
      arms,
      state,
      hub,
      redeemed,
      readingRequests: () => readingRequests,
    };
  });

describe("local placement decisions", () => {
  it("blocks an account across model variants after a provider rejection", () => {
    const book = makePlacementBook();
    const t0 = 1_000_000;
    const reset = t0 + 60_000;
    const input = { profileId: "coding", settings: codingSettings(), providers: [provider] };
    expect(decideProfile(book, { ...input, now: t0 })?.next).toEqual(david);
    recordPlacementLimit(book, claude("claude-david/claude-sonnet"), t0, reset);
    const limited = decideProfile(book, { ...input, now: t0 + 1 });
    expect(limited?.ranked.find((entry) => entry.selection === david)?.state).toBe("exhausted");
    expect(limited?.next).toEqual(one);
    expect(decideProfile(book, { ...input, now: reset })?.next).toEqual(david);
  });

  it("ends a provider rejection early once a later usage reading shows room", () => {
    const book = makePlacementBook();
    const t0 = Date.parse("2026-11-21T18:00:00.000Z");
    // A gateway pool refuses with the reset of the one member it tried, weeks away.
    recordPlacementLimit(book, david, t0, t0 + 30 * 24 * 3_600_000);
    const reading = (checkedAt: number) => ({
      ...provider,
      usageLimits: {
        checkedAt: DateTime.formatIso(DateTime.makeUnsafe(checkedAt)),
        windows: [{ id: "session", kind: "session" as const, label: "Session", usedPercent: 20 }],
      },
    });
    const input = { profileId: "coding", settings: codingSettings() };
    expect(
      decideProfile(book, { ...input, providers: [reading(t0 - 1)], now: t0 + 1 })?.next,
    ).toEqual(one);
    expect(
      decideProfile(book, { ...input, providers: [reading(t0 + 60_000)], now: t0 + 60_001 })?.next,
    ).toEqual(david);
    expect(placementLimitedUntil(book, david, t0 + 60_001)).toBeNull();

    // Every sweep records the failed thread's refusal again; a reading already ended it.
    recordPlacementLimit(book, david, t0, t0 + 30 * 24 * 3_600_000);
    expect(
      decideProfile(book, { ...input, providers: [reading(t0 - 1)], now: t0 + 120_000 })?.next,
    ).toEqual(david);
    recordPlacementLimit(book, david, t0 + 180_000, t0 + 30 * 24 * 3_600_000);
    expect(placementLimitedUntil(book, david, t0 + 180_001)).not.toBeNull();
  });

  it("skips an account a linked environment reports spent, until its reset", () => {
    const book = makePlacementBook();
    const t0 = 1_000_000;
    recordPeerCooldowns(
      book,
      { environmentId: "env-a" },
      [{ key: "claudeAgent/claude-david", until: DateTime.makeUnsafe(t0 + 60_000) }],
      t0,
    );
    const input = { profileId: "coding", settings: codingSettings(), providers: [provider] };
    const decision = decideProfile(book, { ...input, now: t0 + 1 });
    expect(decision?.ranked[0]).toMatchObject({
      state: "exhausted",
      reason: "A linked environment reports this account is out of usage until its reset.",
    });
    expect(decision?.next).toEqual(one);
    expect(decideProfile(book, { ...input, now: t0 + 60_000 })?.next).toEqual(david);
  });

  it("ignores only the reports from before a banked reset", () => {
    const book = makePlacementBook();
    const t0 = 1_000_000;
    const report = (until: number) =>
      recordPeerCooldowns(
        book,
        { environmentId: "env-a" },
        [{ key: "claudeAgent/claude-david", until: DateTime.makeUnsafe(until) }],
        t0,
      );
    const next = () =>
      decideProfile(book, {
        profileId: "coding",
        settings: codingSettings(),
        providers: [provider],
        now: t0 + 1,
      })?.next;
    const weeklyReset = t0 + 5 * 24 * 3_600_000;
    report(weeklyReset);
    expect(next()).toEqual(one);
    recordPlacementRefill(book, david, [david], { at: t0, resets: [weeklyReset] });
    expect(next()).toEqual(david);
    report(t0 + 3_600_000);
    expect(next()).toEqual(one);
  });
});

describe("placement cooldowns across linked environments", () => {
  const t0 = 1_000_000;
  const at = (ms: number) => DateTime.makeUnsafe(ms);

  /** The latest end any live peer report gives an account, as the book holds it. */
  const peerUntil = (book: PlacementBook, key: string) =>
    Math.max(
      0,
      ...[...book.peerCooldownsBySource.values()].map(
        (peer) => peer.byAccount.get(key)?.until ?? 0,
      ),
    ) || undefined;

  it("shares its own rejections and spent readings, never peers' or expired ones", () => {
    const book = makePlacementBook();
    recordPlacementLimit(book, david, t0, t0 + 60_000);
    recordPlacementLimit(book, claude("guess/x"), t0, Number.NaN);
    book.spentUntilByAccount = new Map([
      ["codex/work", t0 + 120_000],
      ["claudeAgent/gone", t0 - 1],
    ]);
    recordPeerCooldowns(
      book,
      { environmentId: "env-a" },
      [
        { key: "claudeAgent/claude-david", until: at(t0 + 90_000) },
        { key: "claudeAgent/claude-1", until: at(t0 + 90_000) },
      ],
      t0,
    );
    expect(shareablePlacementCooldowns(book, t0)).toEqual([
      { key: "claudeAgent/claude-david", until: at(t0 + 60_000) },
      { key: "claudeAgent/guess", until: at(t0 + 10 * 60_000), guessed: true },
      { key: "codex/work", until: at(t0 + 120_000) },
    ]);
  });

  it("shares at most what one exchange may carry, the latest-ending first", () => {
    const book = makePlacementBook();
    book.spentUntilByAccount = new Map(
      Array.from({ length: 600 }, (_, index) => [`codex/a${index}`, t0 + 1_000 + index] as const),
    );
    const shared = shareablePlacementCooldowns(book, t0);
    expect(shared).toHaveLength(500);
    expect(shared.some(({ key }) => key === "codex/a99")).toBe(false);
    expect(shared.some(({ key }) => key === "codex/a100")).toBe(true);
  });

  it("ignores resets that drift by milliseconds when deciding to tell peers", () => {
    const book = makePlacementBook();
    book.spentUntilByAccount = new Map([["codex/work", t0 + 3_600_000 + 12]]);
    const before = localCooldownFingerprint(book, t0);
    book.spentUntilByAccount = new Map([["codex/work", t0 + 3_600_000 + 987]]);
    expect(localCooldownFingerprint(book, t0)).toBe(before);
    book.spentUntilByAccount = new Map([["codex/work", t0 + 7_200_000]]);
    expect(localCooldownFingerprint(book, t0)).not.toBe(before);
  });

  it("caps a cooldown a peer reports at eight days", () => {
    const book = makePlacementBook();
    recordPeerCooldowns(
      book,
      { environmentId: "env-a" },
      [{ key: "claudeAgent/x", until: at(t0 + 365 * 86_400_000) }],
      t0,
    );
    expect(peerUntil(book, "claudeAgent/x")).toBe(t0 + 8 * 86_400_000);
  });

  it("drops a peer's cooldown once it stops reporting it, and never echoes it back", () => {
    const book = makePlacementBook();
    const input = { profileId: "coding", settings: codingSettings(), providers: [provider] };
    const spent = [{ key: "claudeAgent/claude-david", until: at(t0 + 3_600_000) }];
    recordPeerCooldowns(book, { environmentId: "env-a" }, spent, t0);
    recordPeerCooldowns(book, { linkSessionId: "session-b" }, spent, t0);
    // Neither peer hears its own cooldown back.
    expect(shareablePlacementCooldowns(book, t0)).toEqual([]);
    expect(decideProfile(book, { ...input, now: t0 + 1 })?.next).toEqual(one);
    // env-a cleared it; session-b still reports it.
    recordPeerCooldowns(book, { environmentId: "env-a" }, [], t0 + 60_000);
    expect(decideProfile(book, { ...input, now: t0 + 60_001 })?.next).toEqual(one);
    recordPeerCooldowns(book, { linkSessionId: "session-b" }, [], t0 + 60_000);
    expect(peerUntil(book, "claudeAgent/claude-david")).toBeUndefined();
    expect(decideProfile(book, { ...input, now: t0 + 60_001 })?.next).toEqual(david);
  });

  it("forgets an unlinked peer's reports, and a silent peer's after ten minutes", () => {
    const book = makePlacementBook();
    const spent = (key: string) => [{ key, until: at(t0 + 3_600_000) }];
    recordPeerCooldowns(book, { environmentId: "env-a" }, spent("codex/a"), t0);
    recordPeerCooldowns(book, { environmentId: "env-b" }, spent("codex/b"), t0);
    recordPeerCooldowns(book, { linkSessionId: "session-c" }, spent("codex/c"), t0);
    forgetUnlinkedPeerCooldowns(book, ["env-b"]);
    expect(peerUntil(book, "codex/a")).toBeUndefined();
    expect(peerUntil(book, "codex/b")).toBe(t0 + 3_600_000);
    expect(peerUntil(book, "codex/c")).toBe(t0 + 3_600_000);
    recordPeerCooldowns(book, { environmentId: "env-b" }, spent("codex/b"), t0 + 11 * 60_000);
    expect(peerUntil(book, "codex/c")).toBeUndefined();
    expect(peerUntil(book, "codex/b")).toBe(t0 + 3_600_000);
  });

  it("does not wait on a reset a peer only guessed", () => {
    const input = { profileId: "coding", settings: codingSettings(), providers: [provider] };
    const thread = profileThread({
      id: ThreadId.make("thr-del"),
      status: "failed",
      activityRunStatus: undefined,
      activeRunId: null,
      latestRunId: RunId.make("run-fail-1"),
      latestRunCompletedAt: DateTime.makeUnsafe(t0),
      lastErrorClass: "usage_limit",
      lastError: null,
    });
    const restart = (guessed: boolean) => {
      const book = makePlacementBook();
      recordPeerCooldowns(
        book,
        { environmentId: "env-a" },
        [
          {
            key: "claudeAgent/claude-david",
            until: at(t0 + 10 * 60_000),
            ...(guessed ? { guessed: true } : {}),
          },
        ],
        t0,
      );
      const decision = decideProfile(book, { ...input, now: t0 + 1 })!;
      const own = decision.ranked.find((entry) => entry.selection === david);
      return {
        own,
        outcome: evaluateDelegateRestart({
          thread,
          failedAt: t0,
          usageLimitResetAt: Number.NaN,
          decision,
          policy: DEFAULT_PLACEMENT_POLICY,
          history: [],
          now: t0 + 60_000,
        }),
      };
    };
    const guessed = restart(true);
    expect(guessed.own?.state).toBe("exhausted");
    expect(guessed.own?.session).toBeUndefined();
    expect(guessed.outcome.type).not.toBe("waiting_for_reset");
    const reported = restart(false);
    expect(reported.own?.session?.resetsAt).toBe(
      DateTime.formatIso(DateTime.makeUnsafe(t0 + 10 * 60_000)),
    );
    expect(reported.outcome).toEqual({ type: "waiting_for_reset" });
  });

  it("takes reports only from a full-access link, and answers every link", () => {
    const book = makePlacementBook();
    recordPlacementLimit(book, one, t0, t0 + 60_000);
    const exchange = {
      cooldowns: [{ key: "claudeAgent/claude-david", until: at(t0 + 5_000) }],
      windowStarts: [{ key: "window", until: at(t0 + 5_000) }],
    };
    const supervised = answerPeerCooldowns({
      book,
      caller: { access: "approve-changes" as never, sessionId: "session-b" as never },
      exchange,
      now: t0,
    });
    expect(supervised.cooldowns.map((cooldown) => cooldown.key)).toEqual(["claudeAgent/claude-1"]);
    expect(book.peerCooldownsBySource.size).toBe(0);
    expect(peerWindowStarts(book, { key: "window" }, t0)).toEqual([]);
    const full = answerPeerCooldowns({
      book,
      caller: { access: "full-access", sessionId: "session-b" as never },
      exchange,
      now: t0,
    });
    // What the caller reported counts here, and is not echoed back.
    expect(full.cooldowns.map((cooldown) => cooldown.key)).toEqual(["claudeAgent/claude-1"]);
    expect(peerUntil(book, "claudeAgent/claude-david")).toBe(t0 + 5_000);
    expect(full.windowStarts).toEqual([]);
    expect(peerWindowStarts(book, { key: "window" }, t0)).toHaveLength(1);
  });

  it.effect("sends its cooldowns to every link and keeps what they answer", () =>
    Effect.gen(function* () {
      const book = makePlacementBook();
      recordPlacementLimit(book, david, t0, t0 + 60_000);
      const sent: Array<{ readonly peer: string; readonly keys: ReadonlyArray<string> }> = [];
      yield* exchangePeerCooldowns({
        book,
        peers: ["env-a", "env-b"] as never,
        now: () => t0,
        send: (environmentId, exchange) =>
          Effect.sync(() => {
            sent.push({ peer: environmentId, keys: exchange.cooldowns.map(({ key }) => key) });
            return environmentId === "env-a"
              ? { cooldowns: [{ key: "codex/work", until: at(t0 + 30_000) }] }
              : null;
          }),
      });
      expect(sent).toEqual([
        { peer: "env-a", keys: ["claudeAgent/claude-david"] },
        { peer: "env-b", keys: ["claudeAgent/claude-david"] },
      ]);
      expect(peerUntil(book, "codex/work")).toBe(t0 + 30_000);
    }),
  );
});

describe("local placement worker", () => {
  it.effect("moves a running thread off a turned-off entry through its queue", () =>
    Effect.gen(function* () {
      const { worker, dispatched } = yield* harness({
        // The queued follow-up is the shell's newest run, so its status is "queued".
        thread: profileThread({ status: "queued", latestRunId: RunId.make("run-queued") }),
        settings: codingSettings(false),
        nowMs: () => 1_000_000,
        queued: [{ id: "run-queued", userMessageId: "msg-user" }],
      });
      yield* worker.sweep();
      expect(dispatched.map((cmd) => cmd.type)).toEqual([
        "message.dispatch",
        "message.dispatch",
        "queued-run.reorder",
        "queued-run.reorder",
        "run.interrupt",
      ]);
      expect(dispatched[0]).toMatchObject({ text: "/compact", modelSelection: david });
      expect(dispatched[1]).toMatchObject({
        modelSelection: one,
        dispatchMode: { type: "queue_after_active" },
      });
      expect(dispatched[2]).toMatchObject({ beforeRunId: "run-queued" });
      expect(dispatched[4]).toMatchObject({ runId: "run-active" });
    }),
  );

  // At the switch point, but the session resets soon: the run finishes here, the next moves.
  const fullDavid = (nowMs: () => number) =>
    harness({
      thread: profileThread({ status: "queued", latestRunId: RunId.make("run-queued") }),
      settings: codingSettings(),
      nowMs,
      queued: [{ id: "run-queued", userMessageId: "msg-user" }],
      sources: [
        {
          id: UsageLimitSourceId.make("hub"),
          kind: "cliproxy",
          label: "hub",
          checkedAt: "2026-11-21T18:00:00.000Z",
          accounts: [
            {
              id: "claude-david",
              driver: ProviderDriverKind.make("claudeAgent"),
              models: [david.model],
              usageLimits: {
                checkedAt: "2026-11-21T18:00:00.000Z",
                windows: [
                  {
                    id: "five_hour",
                    kind: "session",
                    label: "Session",
                    usedPercent: 97,
                    resetsAt: "2026-11-21T18:10:00.000Z",
                  },
                ],
              },
            },
          ],
        },
      ],
    });
  /** Sets each queued run's status: the handover `/compact`'s, and the other runs'. */
  const settleRuns = (
    state: { runs: Array<Record<string, unknown>> },
    compact: string,
    others = "queued",
  ) => {
    state.runs = state.runs.map((run) => ({
      ...run,
      status: String(run.userMessageId).startsWith("placement-handover-compact:")
        ? compact
        : others,
    }));
    return String(
      state.runs.find((run) => String(run.userMessageId).startsWith("placement-handover-compact:"))
        ?.id,
    );
  };

  it.effect("queues one /compact for a thread whose account takes no next turn", () =>
    Effect.gen(function* () {
      let now = Date.parse("2026-11-21T18:00:00.000Z");
      const { worker, dispatched, state } = yield* fullDavid(() => now);
      yield* worker.sweep();
      expect(dispatched.map((cmd) => cmd.type)).toEqual(["message.dispatch", "queued-run.reorder"]);
      expect(dispatched[0]).toMatchObject({
        text: "/compact",
        modelSelection: david,
        dispatchMode: { type: "queue_after_active" },
      });
      expect(dispatched[1]).toMatchObject({ beforeRunId: "run-queued" });
      // Neither that `/compact` running on david nor a wake there after it queues another.
      const compact = settleRuns(state, "running");
      state.thread = profileThread({ activeRunId: compact, latestRunId: compact });
      now += 31_000;
      yield* worker.sweep();
      settleRuns(state, "completed");
      state.thread = profileThread({ activeRunId: RunId.make("run-wake") });
      now += 31_000;
      yield* worker.sweep();
      expect(dispatched).toHaveLength(2);
    }),
  );

  it.effect(
    "moves a handed-over thread whose wake hit the limit instead of waiting for the reset",
    () =>
      Effect.gen(function* () {
        let now = Date.parse("2026-11-21T18:00:00.000Z");
        const { worker, dispatched, state, arms } = yield* fullDavid(() => now);
        yield* worker.sweep();
        now += 31_000;
        settleRuns(state, "completed", "completed");
        state.thread = profileThread({
          status: "failed",
          activityRunStatus: undefined,
          activeRunId: null,
          latestRunId: RunId.make("run-wake"),
          lastErrorClass: "usage_limit",
          usageLimitResetAt: "2026-11-21T18:10:00.000Z",
          latestRunCompletedAt: DateTime.makeUnsafe(now - 1_000),
        });
        yield* worker.sweep();
        expect(arms).toEqual([]);
        expect(dispatched.slice(2)).toEqual([
          expect.objectContaining({
            type: "message.dispatch",
            modelSelection: one,
            expectedLatestRunId: "run-wake",
          }),
        ]);
      }),
  );

  it.effect("starts the continuation on its own when the run before it hit its limit", () =>
    Effect.gen(function* () {
      const { worker, dispatched, state } = yield* harness({
        thread: profileThread({}),
        settings: codingSettings(false),
        nowMs: () => 1_000_000,
      });
      yield* worker.sweep();
      expect(dispatched).toHaveLength(3);
      state.thread = profileThread({
        status: "failed",
        activityRunStatus: undefined,
        activeRunId: null,
        lastErrorClass: "usage_limit",
        latestRunCompletedAt: DateTime.makeUnsafe(999_000),
      });
      yield* worker.sweep();
      expect(dispatched.slice(3).map((cmd) => cmd.type)).toEqual([
        "queued-run.cancel",
        "queued-run.cancel",
        "message.dispatch",
      ]);
      expect(dispatched[5]).toMatchObject({
        modelSelection: one,
        dispatchMode: { type: "start_immediately" },
      });
      yield* worker.sweep();
      expect(dispatched).toHaveLength(6);
    }),
  );

  it.effect("continues a top-level run that hit its usage limit on the next account, once", () =>
    Effect.gen(function* () {
      const now = 1_000_000;
      const { worker, dispatched } = yield* harness({
        thread: profileThread({
          status: "failed",
          activityRunStatus: undefined,
          activeRunId: null,
          lastErrorClass: "usage_limit",
          latestRunCompletedAt: DateTime.makeUnsafe(now - 60_000),
        }),
        settings: codingSettings(),
        nowMs: () => now,
      });
      yield* worker.sweep();
      yield* worker.sweep();
      expect(dispatched).toHaveLength(1);
      expect(dispatched[0]).toMatchObject({
        type: "message.dispatch",
        modelSelection: one,
        expectedLatestRunId: "run-active",
      });
    }),
  );

  it.effect("leaves a top-level run's wait for a near reset to limit recovery", () =>
    Effect.gen(function* () {
      const failedAt = 1_000_000;
      const resetAt = DateTime.formatIso(DateTime.makeUnsafe(failedAt + 10 * 60_000));
      let now = failedAt + 1_000;
      const { worker, dispatched, arms } = yield* harness({
        thread: profileThread({
          status: "failed",
          activityRunStatus: undefined,
          activeRunId: null,
          lastErrorClass: "usage_limit",
          usageLimitResetAt: resetAt,
          latestRunCompletedAt: DateTime.makeUnsafe(failedAt),
        }),
        settings: codingSettings(),
        nowMs: () => now,
      });
      yield* worker.sweep();
      now = failedAt + 11 * 60_000;
      yield* worker.sweep();
      expect(arms).toEqual([{ runId: "run-active", resetAt, autoResume: true, snooze: false }]);
      expect(dispatched).toHaveLength(0);
    }),
  );

  it.effect.each([
    { stopped: false, resumes: true },
    { stopped: true, resumes: false },
  ])(
    "turns the recovery sweep's snooze for a near reset into a resume: $resumes",
    ({ stopped, resumes }) =>
      Effect.gen(function* () {
        const failedAt = 1_000_000;
        const resetAt = DateTime.formatIso(DateTime.makeUnsafe(failedAt + 10 * 60_000));
        const { worker, dispatched, arms } = yield* harness({
          thread: profileThread({
            status: "failed",
            activityRunStatus: undefined,
            activeRunId: null,
            lastErrorClass: "usage_limit",
            usageLimitResetAt: resetAt,
            latestRunCompletedAt: DateTime.makeUnsafe(failedAt),
            latestRunStopRequested: stopped,
            limitRecovery: {
              runId: "run-active",
              resetAt,
              autoResume: false,
              snooze: true,
              requestId: "limit-arm:thr-q",
            },
          }),
          settings: { ...codingSettings(), snoozeLimitedThreads: true },
          nowMs: () => failedAt + 1_000,
        });
        yield* worker.sweep();
        expect(arms).toHaveLength(0);
        expect(dispatched).toEqual(
          resumes
            ? [
                expect.objectContaining({
                  type: "thread.metadata.update",
                  limitRecovery: { runId: "run-active", resetAt, autoResume: true },
                }),
              ]
            : [],
        );
      }),
  );

  it.effect("asks for a usage reading while it holds a refusal a reading could end", () =>
    Effect.gen(function* () {
      let now = Date.parse("2026-11-21T18:10:00.000Z");
      const { worker, readingRequests } = yield* harness({
        thread: profileThread({
          status: "failed",
          activityRunStatus: undefined,
          activeRunId: null,
          lastErrorClass: "usage_limit",
          latestRunCompletedAt: DateTime.makeUnsafe(now - 60_000),
          usageLimitResetAt: "2026-12-21T00:00:00.000Z",
        }),
        settings: codingSettings(),
        nowMs: () => now,
        sources: [
          {
            id: UsageLimitSourceId.make("hub"),
            kind: "cliproxy",
            label: "hub",
            checkedAt: "2026-11-21T18:00:00.000Z",
            accounts: [],
          },
        ],
      });
      yield* worker.sweep();
      yield* Effect.yieldNow;
      expect(readingRequests()).toBe(1);
      now += 60_000;
      yield* worker.sweep();
      yield* Effect.yieldNow;
      expect(readingRequests()).toBe(1);
      now += 5 * 60_000;
      yield* worker.sweep();
      yield* Effect.yieldNow;
      expect(readingRequests()).toBe(2);
    }),
  );

  it.effect("moves only the threads an account cannot carry, to one that lasts with them", () =>
    Effect.gen(function* () {
      const now = Date.parse("2026-11-21T18:00:00.000Z");
      const settings: ServerSettings = {
        ...DEFAULT_SERVER_SETTINGS,
        placementProfiles: {
          coding: {
            label: "Coding",
            entries: [
              { selection: one, enabled: true },
              { selection: codexSelection, enabled: true },
            ],
          },
        },
      };
      const onOne = (index: number) =>
        profileThread({
          id: ThreadId.make(`thr-${index}`),
          modelSelection: one,
          activeRunId: RunId.make(`run-${index}`),
          latestRunId: RunId.make(`run-${index}`),
        });
      const usage = (session: number, weekly: number) => ({
        checkedAt: "2026-11-21T17:59:00.000Z",
        windows: [
          {
            id: "five_hour",
            kind: "session" as const,
            label: "Session",
            usedPercent: session,
            resetsAt: "2026-11-21T22:00:00.000Z",
          },
          {
            id: "seven_day",
            kind: "weekly" as const,
            label: "Weekly",
            usedPercent: weekly,
            resetsAt: "2026-11-23T10:00:00.000Z",
          },
        ],
      });
      const moves = (codexWeekly: number) =>
        Effect.gen(function* () {
          const { book, worker, dispatched } = yield* harness({
            thread: onOne(1),
            others: [onOne(2), onOne(3)],
            settings,
            providers: [provider, codexProvider],
            nowMs: () => now,
            sources: [
              {
                id: UsageLimitSourceId.make("hub"),
                kind: "cliproxy",
                label: "hub",
                checkedAt: "2026-11-21T17:59:00.000Z",
                accounts: [
                  {
                    id: "claude-1",
                    driver: ProviderDriverKind.make("claudeAgent"),
                    models: [one.model],
                    usageLimits: usage(75, 45),
                  },
                  {
                    id: "codex-make",
                    driver: ProviderDriverKind.make("codex"),
                    models: [codexSelection.model],
                    usageLimits: usage(10, codexWeekly),
                  },
                ],
              },
            ],
          });
          // Three threads at 80%/h need 3 + 24 = 27% reserve (25% left triggers); two need 19% (25% stays).
          book.burn.set(placementEntryKey(one), 80);
          book.weeklyBurn.set(placementEntryKey(codexSelection), 6);
          yield* worker.sweep();
          return dispatched.filter(
            (cmd) =>
              cmd.type === "message.dispatch" &&
              (cmd.modelSelection as typeof codexSelection | undefined)?.model ===
                codexSelection.model,
          ).length;
        });
      expect(yield* moves(20)).toBe(1);
      // 5% of the week left lasts 50 minutes at the moved work's pace, too short to move onto.
      expect(yield* moves(95)).toBe(0);
    }),
  );

  it.effect(
    "lets a same-instance over-threshold thread run to the limit instead of preempting",
    () =>
      Effect.gen(function* () {
        const now = Date.parse("2026-11-21T18:00:00.000Z");
        const { worker, dispatched } = yield* harness({
          thread: profileThread({}),
          settings: codingSettings(),
          nowMs: () => now,
          sources: [
            {
              id: UsageLimitSourceId.make("hub"),
              kind: "cliproxy",
              label: "hub",
              checkedAt: "2026-11-21T17:59:00.000Z",
              accounts: [
                {
                  id: "claude-david",
                  driver: ProviderDriverKind.make("claudeAgent"),
                  models: [david.model],
                  usageLimits: {
                    checkedAt: "2026-11-21T17:59:00.000Z",
                    windows: [
                      {
                        id: "five_hour",
                        kind: "session",
                        label: "Session",
                        usedPercent: 97,
                        resetsAt: "2026-11-21T22:00:00.000Z",
                      },
                    ],
                  },
                },
                {
                  id: "claude-1",
                  driver: ProviderDriverKind.make("claudeAgent"),
                  models: [one.model],
                  usageLimits: {
                    checkedAt: "2026-11-21T17:59:00.000Z",
                    windows: [
                      {
                        id: "five_hour",
                        kind: "session",
                        label: "Session",
                        usedPercent: 10,
                        resetsAt: "2026-11-21T22:00:00.000Z",
                      },
                    ],
                  },
                },
              ],
            },
          ],
        });
        yield* worker.sweep();
        expect(dispatched).toEqual([]);
      }),
  );

  /** One hub account per model, at these percents of one window, with its banked full resets. */
  const hubOf =
    (window: Omit<ServerProviderUsageWindow, "usedPercent">) =>
    (
      checkedAt: string,
      used: ReadonlyArray<readonly [model: string, percent: number]>,
      banked = 0,
      expiresAt?: string,
    ): ReadonlyArray<UsageLimitSourceSnapshot> => [
      {
        id: UsageLimitSourceId.make("hub"),
        kind: "cliproxy",
        label: "hub",
        origin: "http://hub",
        checkedAt,
        accounts: used.map(([model, usedPercent]) => ({
          id: model.slice(0, model.indexOf("/")),
          driver: ProviderDriverKind.make("claudeAgent"),
          models: [model],
          usageLimits: {
            checkedAt,
            windows: [{ ...window, usedPercent }],
            resetCredits: {
              availableCount: banked,
              options: [
                {
                  creditId: "grant-full",
                  label: "Full reset",
                  description: "Refills your 5-hour and weekly limits.",
                  refills: "full",
                  availableCount: banked,
                  ...(expiresAt === undefined ? {} : { expiresAt }),
                },
              ],
            },
          },
        })),
      },
    ];
  const hubAt = hubOf({
    id: "five_hour",
    kind: "session",
    label: "Session",
    resetsAt: "2026-11-21T22:00:00.000Z",
  });
  const weekAt = hubOf({
    id: "seven_day",
    kind: "weekly",
    label: "Weekly",
    resetsAt: "2026-11-26T22:00:00.000Z",
  });
  const ruled = (rule: ServerSettings["placementRules"][string], oneEnabled = true) => ({
    ...DEFAULT_SERVER_SETTINGS,
    placementRules: { "claudeAgent/claude-david": rule },
    placementProfiles: {
      coding: {
        label: "Coding",
        entries: [
          { selection: david, enabled: true },
          { selection: one, enabled: oneEnabled },
        ],
      },
    },
  });

  it.effect("moves a thread off an account at its minimum, even within one provider", () =>
    Effect.gen(function* () {
      const { worker, dispatched } = yield* harness({
        thread: profileThread({}),
        settings: ruled({ minSessionPercent: 20 }),
        nowMs: () => Date.parse("2026-11-21T18:00:00.000Z"),
        sources: hubAt("2026-11-21T17:59:00.000Z", [
          [david.model, 78],
          [one.model, 10],
        ]),
      });
      yield* worker.sweep();
      expect(dispatched.map((cmd) => [cmd.type, cmd.modelSelection])).toEqual([
        ["message.dispatch", david],
        ["message.dispatch", one],
        ["run.interrupt", undefined],
      ]);
      expect(dispatched[0]).toMatchObject({ text: "/compact" });
    }),
  );

  it.effect("pauses at the minimum when no other account is free, and resumes on its own", () =>
    Effect.gen(function* () {
      let now = Date.parse("2026-11-21T18:00:00.000Z");
      const settings = ruled({ minSessionPercent: 20 }, false);
      const { book, worker, dispatched, state, arms, hub } = yield* harness({
        thread: profileThread({}),
        settings,
        nowMs: () => now,
        sources: hubAt("2026-11-21T17:59:00.000Z", [[david.model, 78]]),
      });
      yield* worker.sweep();
      expect(dispatched.map((cmd) => [cmd.type, cmd.modelSelection])).toEqual([
        ["message.dispatch", david],
        ["message.dispatch", david],
        ["run.interrupt", undefined],
      ]);
      // The turn start refuses the continuation, with the window's own reset.
      const decide = (at: number) =>
        placementMinimumHold(book, {
          profileId: "coding",
          settings,
          providers: [provider],
          now: at,
          arriving: state.thread.id,
          selection: david,
        });
      expect(decide(now)?.resetsAt).toBe("2026-11-21T22:00:00.000Z");
      expect(decide(Date.parse("2026-11-21T22:00:01.000Z"))).toBeUndefined();
      state.runs = state.runs.map((run) => ({ ...run, status: "completed" }));
      state.thread = profileThread({
        status: "failed",
        activityRunStatus: undefined,
        activeRunId: null,
        latestRunId: RunId.make("run-refused"),
        lastErrorClass: "usage_limit",
        lastErrorCode: PLACEMENT_MINIMUM_FAILURE_CODE,
        usageLimitResetAt: "2026-11-21T22:00:00.000Z",
        latestRunCompletedAt: DateTime.makeUnsafe(now),
      });
      now += 1_000;
      yield* worker.sweep();
      expect(arms).toEqual([
        expect.objectContaining({
          runId: "run-refused",
          resetAt: "2026-11-21T22:00:00.000Z",
          autoResume: true,
        }),
      ]);
      // The provider refused nothing, so linked machines hear of no cooldown.
      expect(shareablePlacementCooldowns(book, now)).toEqual([]);
      // An account that cannot be read is no sign that it has room again; a lowered minimum is.
      now += 60_000;
      hub.sources = [];
      yield* worker.sweep();
      expect(dispatched).toHaveLength(3);
      hub.settings = ruled({ minSessionPercent: 5 }, false);
      hub.sources = hubAt("2026-11-21T18:01:00.000Z", [[david.model, 78]]);
      yield* worker.sweep();
      expect(dispatched.slice(3)).toEqual([
        expect.objectContaining({
          type: "message.dispatch",
          modelSelection: david,
          manualContinuationOfRunId: "run-refused",
        }),
      ]);
    }),
  );

  it.effect("arms the resume of a thread that limit recovery only snoozed at its minimum", () =>
    Effect.gen(function* () {
      const now = Date.parse("2026-11-21T18:00:00.000Z");
      const resetAt = "2026-11-21T22:00:00.000Z";
      const { worker, dispatched } = yield* harness({
        thread: profileThread({
          status: "failed",
          activityRunStatus: undefined,
          activeRunId: null,
          lastErrorClass: "usage_limit",
          lastErrorCode: PLACEMENT_MINIMUM_FAILURE_CODE,
          usageLimitResetAt: resetAt,
          latestRunCompletedAt: DateTime.makeUnsafe(now - 1_000),
          snoozedUntil: DateTime.makeUnsafe(resetAt),
          limitRecovery: {
            runId: "run-active",
            resetAt,
            autoResume: false,
            snooze: true,
            requestId: "limit-arm:thr-q",
          },
        }),
        settings: ruled({ minSessionPercent: 20 }, false),
        nowMs: () => now,
        sources: hubAt("2026-11-21T17:59:00.000Z", [[david.model, 80]]),
      });
      yield* worker.sweep();
      expect(dispatched).toEqual([
        expect.objectContaining({
          type: "thread.metadata.update",
          limitRecovery: { runId: "run-active", resetAt, autoResume: true },
        }),
      ]);
    }),
  );

  it.effect("still arms a paused thread's resume when its /compact fails", () =>
    Effect.gen(function* () {
      const { worker, dispatched, state } = yield* harness({
        thread: profileThread({}),
        settings: ruled({ minSessionPercent: 20 }, false),
        nowMs: () => Date.parse("2026-11-21T18:00:00.000Z"),
        sources: hubAt("2026-11-21T17:59:00.000Z", [[david.model, 78]]),
      });
      yield* worker.sweep();
      // The failed run holds the queue behind it, so the continuation never reaches its start.
      state.runs = state.runs.map((run) =>
        run.status === "queued" ? { ...run, queueHeld: true } : run,
      );
      state.thread = profileThread({
        status: "failed",
        activityRunStatus: undefined,
        activeRunId: null,
        latestRunId: RunId.make("run-compact"),
        lastErrorClass: "provider_error",
      });
      dispatched.length = 0;
      yield* worker.sweep();
      expect(
        dispatched
          .filter((cmd) => cmd.type === "message.dispatch")
          .map((cmd) => cmd.modelSelection),
      ).toEqual([david]);
    }),
  );

  it.effect("leaves a turn that is only starting to the turn start, which holds it itself", () =>
    Effect.gen(function* () {
      const { worker, dispatched } = yield* harness({
        thread: profileThread({ status: "starting", activityRunStatus: "starting" }),
        settings: ruled({ minSessionPercent: 20 }, false),
        nowMs: () => Date.parse("2026-11-21T18:00:00.000Z"),
        sources: hubAt("2026-11-21T17:59:00.000Z", [[david.model, 78]]),
      });
      yield* worker.sweep();
      expect(dispatched).toEqual([]);
    }),
  );

  it.effect.each([
    { of: "a /compact", text: "/compact", turnItems: [] },
    {
      of: "the agent's own",
      text: "Fix the bug",
      turnItems: [{ type: "compaction", status: "running" }],
    },
  ])("never interrupts a compaction to keep a minimum ($of)", ({ text, turnItems }) =>
    Effect.gen(function* () {
      const { worker, dispatched, state } = yield* harness({
        thread: profileThread({}),
        settings: ruled({ minSessionPercent: 20 }),
        nowMs: () => Date.parse("2026-11-21T18:00:00.000Z"),
        sources: hubAt("2026-11-21T17:59:00.000Z", [
          [david.model, 85],
          [one.model, 10],
        ]),
        messages: [{ id: "msg-active", role: "user", text, attachments: [] }],
        turnItems,
      });
      state.runs = [{ id: "run-active", userMessageId: "msg-active", status: "running" }];
      yield* worker.sweep();
      expect(dispatched).toEqual([]);
    }),
  );

  const outOfUsage = (failedAtMs: number, overrides: Record<string, unknown> = {}) =>
    profileThread({
      status: "failed",
      activityRunStatus: undefined,
      activeRunId: null,
      lastErrorClass: "usage_limit",
      usageLimitResetAt: "2026-11-21T22:00:00.000Z",
      latestRunCompletedAt: DateTime.makeUnsafe(failedAtMs),
      ...overrides,
    });

  it.effect.each<{ fresh: string; onRefresh: (hub: Hub) => void; resets: number; resumes: number }>(
    [
      {
        fresh: "still spent",
        onRefresh: (hub) => {
          hub.sources = weekAt("2026-11-21T18:00:00.000Z", [[david.model, 100]], 2);
        },
        resets: 1,
        resumes: 0,
      },
      {
        fresh: "refilled by another machine",
        onRefresh: (hub) => {
          hub.sources = weekAt("2026-11-21T18:00:00.000Z", [[david.model, 0]], 2);
        },
        resets: 0,
        resumes: 1,
      },
      {
        fresh: "of another account in the pool, read earlier",
        onRefresh: (hub) => {
          hub.sources = weekAt("2026-11-21T17:58:00.000Z", [[david.model, 100]], 2).map(
            (source) => ({
              ...source,
              accounts: source.accounts.map((account) => ({ ...account, id: "other" })),
            }),
          );
        },
        resets: 0,
        resumes: 0,
      },
      {
        fresh: "still spent, but with a credit used elsewhere since",
        onRefresh: (hub) => {
          hub.sources = weekAt("2026-11-21T18:00:00.000Z", [[david.model, 100]], 1);
        },
        resets: 0,
        resumes: 0,
      },
      {
        fresh: "spent, but the rule was switched off meanwhile",
        onRefresh: (hub) => {
          hub.sources = weekAt("2026-11-21T18:00:00.000Z", [[david.model, 100]], 2);
          hub.settings = ruled({}, false);
        },
        resets: 0,
        resumes: 0,
      },
    ],
  )("uses one banked reset on a fresh reading of the spent account only ($fresh)", (scenario) =>
    Effect.gen(function* () {
      let now = Date.parse("2026-11-21T18:00:00.000Z");
      const { worker, dispatched, redeemed } = yield* harness({
        thread: outOfUsage(now - 1_000),
        settings: ruled({ useBankedResets: true }, false),
        nowMs: () => now,
        sources: weekAt("2026-11-21T17:56:00.000Z", [[david.model, 100]], 2),
        onRefresh: scenario.onRefresh,
        // The provider's usage lags behind the reset it just applied.
        onRedeem: (hub) => {
          hub.sources = weekAt("2026-11-21T18:00:01.000Z", [[david.model, 100]], 1);
        },
      });
      yield* worker.sweep();
      now += 60_000;
      yield* worker.sweep();
      expect(redeemed).toEqual(
        Array.from({ length: scenario.resets }, () => ({
          sourceId: "hub",
          accountId: "claude-david",
          creditId: "grant-full",
        })),
      );
      expect(dispatched.map((cmd) => cmd.modelSelection)).toEqual(
        Array.from({ length: scenario.resumes }, () => david),
      );
    }),
  );

  it.effect.each([
    { rule: { useBankedResets: true }, unanswered: 0, listed: true, secondsLeft: [30] },
    { rule: { useBankedResets: true }, unanswered: 1, listed: true, secondsLeft: [30, 20] },
    { rule: { useBankedResets: true }, unanswered: 0, listed: false, secondsLeft: [30] },
    { rule: { minSessionPercent: 5 }, unanswered: 0, listed: true, secondsLeft: [] },
  ])(
    "uses a banked reset before it expires ($rule, $unanswered unanswered, still listed: $listed)",
    ({ rule, unanswered, listed, secondsLeft }) =>
      Effect.gen(function* () {
        const expiresAt = Date.parse("2026-11-21T18:02:00.000Z");
        let now = expiresAt - 50_000;
        const redeemedAt: number[] = [];
        const { worker, redeemed, hub } = yield* harness({
          thread: profileThread({}),
          settings: ruled(rule),
          nowMs: () => now,
          // The usage keeps listing the reset after it was used.
          sources: hubAt(
            "2026-11-21T12:00:00.000Z",
            [[david.model, 40]],
            1,
            DateTime.formatIso(DateTime.makeUnsafe(expiresAt)),
          ),
          onRedeem: () => {
            redeemedAt.push((expiresAt - now) / 1_000);
            if (redeemedAt.length <= unanswered) throw new Error("no answer");
          },
        });
        for (; now <= expiresAt + 5_000; now += 5_000) {
          yield* worker.heartbeat;
          if (!listed) {
            // A later reading can come without the banked resets.
            hub.sources = hub.sources.map((source) => ({
              ...source,
              accounts: source.accounts.map(({ usageLimits, ...account }) => {
                const { resetCredits: _, ...limits } = usageLimits;
                return { ...account, usageLimits: limits };
              }),
            }));
          }
        }
        expect(redeemedAt).toEqual(secondsLeft);
        expect(redeemed).toEqual(
          secondsLeft.map(() => ({
            sourceId: "hub",
            accountId: "claude-david",
            creditId: "grant-full",
          })),
        );
      }),
  );

  it.effect.each([
    { window: "ended", rule: { autoStartSession: true }, otherHours: 0, shown: true, at: [0, 4] },
    {
      window: "ended, unless the usage can't be read again",
      rule: { autoStartSession: true },
      otherHours: 0,
      shown: true,
      readable: false,
      at: [],
    },
    {
      window: "ended and its successor never shows in the usage",
      rule: { autoStartSession: true },
      otherHours: 0,
      shown: false,
      at: [0, 5],
    },
    {
      window: "ended and another machine started the next",
      rule: { autoStartSession: true },
      otherHours: 2,
      shown: true,
      at: [2],
    },
    { window: "ended without the rule", rule: {}, otherHours: 0, shown: true, at: [] },
  ])("starts a 5-hour window once it $window", ({ rule, otherHours, shown, readable, at }) =>
    Effect.gen(function* () {
      const hour = 3_600_000;
      const start = Date.parse("2026-11-21T18:00:00.000Z");
      let now = start;
      let runsUntil = start + otherHours * hour;
      const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
      // Of the account's other models, one spent its own weekly limit and one has a window running.
      const fable = claude("claude-david/claude-fable-5-1");
      const other = claude("claude-david/claude-other");
      const reading = (checkedAt: number, resetsAt: number | null) =>
        hubAt(iso(checkedAt), [[david.model, 0]]).map((source) => ({
          ...source,
          accounts: source.accounts.map((account) => ({
            ...account,
            models: [fable.model, david.model, other.model],
            usageLimits: {
              ...account.usageLimits,
              windows: [
                {
                  id: "other_five_hour",
                  kind: "session" as const,
                  label: "Other",
                  modelIds: ["claude-other"],
                  usedPercent: 10,
                  resetsAt: iso(start + 48 * hour),
                },
                ...account.usageLimits.windows.map(({ resetsAt: _, ...window }) =>
                  resetsAt === null ? window : { ...window, resetsAt: iso(resetsAt) },
                ),
                {
                  id: "seven_day_fable",
                  kind: "weekly" as const,
                  label: "Fable",
                  usedPercent: 100,
                  resetsAt: iso(start + 48 * hour),
                },
              ],
            },
          })),
        }));
      const startedAt: Array<readonly [string, number]> = [];
      const { worker } = yield* harness({
        thread: profileThread({
          status: "completed",
          activityRunStatus: undefined,
          activeRunId: null,
        }),
        settings: {
          ...ruled(rule),
          placementProfiles: {
            coding: {
              label: "Coding",
              entries: [fable, david, other].map((selection) => ({ selection, enabled: true })),
            },
          },
        },
        nowMs: () => now,
        sources: reading(start - hour, start),
        onRefresh: (hub) => {
          if (readable === false) return;
          hub.sources = reading(now, runsUntil > now ? runsUntil : null);
        },
        onSessionStart: ({ model }) => {
          startedAt.push([model, (now - start) / hour]);
          // Claude counts a window from the full hour, so it can end sooner than five hours on.
          if (shown) runsUntil = now + 4 * hour;
        },
      });
      for (; now < start + 5.5 * hour; now += hour / 4) {
        yield* worker.heartbeat;
        yield* TestClock.adjust(0);
      }
      expect(startedAt).toEqual(at.map((hours) => [david.model, hours]));
    }),
  );

  it.effect.each([
    { servers: "linked both ways", aToB: true, bToA: true, minutes: [0, 240] },
    { servers: "of which only the first links", aToB: true, bToA: false, minutes: [0, 240] },
    { servers: "of which only the second links", aToB: false, bToA: true, minutes: [0, 240] },
    {
      servers: "whose usage never shows the window",
      aToB: true,
      bToA: true,
      shownAfter: Infinity,
      minutes: [0, 300],
    },
    {
      servers: "whose usage shows the window late",
      aToB: true,
      bToA: true,
      shownAfter: 10,
      minutes: [0, 240],
    },
    {
      servers: "of which one can't tell the workspace",
      aToB: true,
      bToA: true,
      workspaces: { "env-b": "org-1" },
      minutes: [0, 240],
    },
    {
      servers: "of which the first one's request fails",
      aToB: true,
      bToA: true,
      failsOn: "env-a",
      minutes: [5, 250],
    },
    {
      servers: "signed in to different workspaces",
      aToB: true,
      bToA: true,
      workspaces: { "env-a": "org-1", "env-b": "org-2" },
      minutes: [0, 0, 240, 240],
    },
  ])("sends one request for a 5-hour window from two servers $servers", (input) =>
    Effect.gen(function* () {
      const hour = 3_600_000;
      const start = Date.parse("2026-11-21T18:00:00.000Z");
      let now = start;
      const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
      const workspaces: Record<string, string | undefined> = input.workspaces ?? {};
      const separate = new Set(Object.values(workspaces)).size > 1;
      const accountOf = (id: string) => (separate ? id : "shared");
      const windows = new Map<string, { readonly shownAt: number; readonly endsAt: number }>();
      const reading = (checkedAt: number, id: string) => {
        const window = windows.get(accountOf(id));
        const resetsAt = window !== undefined && window.shownAt <= now ? window.endsAt : start;
        const workspaceId = workspaces[id];
        return hubAt(iso(checkedAt), [[david.model, 0]]).map((source) => ({
          ...source,
          accounts: source.accounts.map((account) => ({
            ...account,
            email: "david@example.com",
            ...(workspaceId === undefined ? {} : { workspaceId }),
            usageLimits: {
              ...account.usageLimits,
              windows: account.usageLimits.windows.map((limit) => ({
                ...limit,
                resetsAt: iso(resetsAt),
              })),
            },
          })),
        }));
      };
      const links = {
        "env-a": input.aToB ? ["env-b"] : [],
        "env-b": input.bToA ? ["env-a"] : [],
      };
      const books = { "env-a": makePlacementBook(), "env-b": makePlacementBook() };
      const exchange = (id: keyof typeof books) =>
        exchangePeerCooldowns({
          book: books[id],
          peers: links[id] as never,
          now: () => now,
          send: (peer, report) =>
            Effect.yieldNow.pipe(
              Effect.map(() =>
                answerPeerCooldowns({
                  book: books[peer as string as keyof typeof books],
                  caller: { access: "full-access", sessionId: id as never },
                  exchange: report,
                  now,
                }),
              ),
            ),
        });
      const minutes: number[] = [];
      const server = (id: keyof typeof books) =>
        harness({
          thread: profileThread({
            status: "completed",
            activityRunStatus: undefined,
            activeRunId: null,
          }),
          settings: ruled({ autoStartSession: true }),
          nowMs: () => now,
          book: books[id],
          peers: {
            claimWindowStart: (window) =>
              claimWindowStart({
                book: books[id],
                window,
                environmentId: id as never,
                exchange: exchange(id),
                now: () => now,
              }),
          },
          sources: reading(start - hour, id),
          onRefresh: (hub) => {
            hub.sources = reading(now, id);
          },
          onSessionStart: () => {
            if (input.failsOn === id) throw new Error("no answer");
            minutes.push((now - start) / 60_000);
            windows.set(accountOf(id), {
              shownAt: now + (input.shownAfter ?? 0) * 60_000,
              endsAt: now + 4 * hour,
            });
          },
        });
      const a = yield* server("env-a");
      const b = yield* server("env-b");
      for (; now < start + 5.5 * hour; now += hour / 12) {
        yield* Effect.all([exchange("env-a"), exchange("env-b")]);
        yield* Effect.all([a.worker.heartbeat, b.worker.heartbeat], { concurrency: 2 });
        yield* TestClock.adjust(0);
      }
      expect(minutes).toEqual(input.minutes);
    }),
  );

  const delegated = {
    creationSource: "mcp",
    lineage: { parentThreadId: ThreadId.make("thr-parent"), relationshipToParent: "subagent" },
  };

  it.effect.each([
    { failed: "just now", overrides: {}, resumes: 1 },
    {
      failed: "as a delegate with a background command",
      overrides: { ...delegated, pendingBackgroundTasks: [{ taskId: "build", kind: "command" }] },
      resumes: 1,
    },
    {
      failed: "in a window that reset long ago",
      overrides: {
        latestRunCompletedAt: DateTime.makeUnsafe("2026-11-11T18:00:00.000Z"),
        usageLimitResetAt: "2026-11-11T22:00:00.000Z",
        snoozedUntil: null,
      },
      resumes: 0,
    },
  ])("a banked reset continues a run that failed $failed", ({ overrides, resumes }) =>
    Effect.gen(function* () {
      const now = Date.parse("2026-11-21T18:00:00.000Z");
      const resetAt = "2026-11-21T22:00:00.000Z";
      const { worker, dispatched } = yield* harness({
        // Neither a waiting message nor limit recovery's own snooze keeps it from continuing.
        thread: outOfUsage(now - 1_000, {
          snoozedUntil: DateTime.makeUnsafe(resetAt),
          limitRecovery: {
            runId: "run-active",
            resetAt,
            autoResume: false,
            snooze: true,
            requestId: "limit-arm:thr-q",
          },
          ...overrides,
        }),
        queued: [{ id: "run-waiting", userMessageId: "msg-waiting" }],
        settings: ruled({ useBankedResets: true }),
        nowMs: () => now,
        sources: weekAt("2026-11-21T17:56:00.000Z", [[david.model, 100]], 1),
        onRefresh: (hub) => {
          hub.sources = weekAt("2026-11-21T18:00:00.000Z", [[david.model, 100]], 1);
        },
        onRedeem: (hub) => {
          hub.sources = weekAt("2026-11-21T18:00:01.000Z", [[david.model, 0]]);
        },
      });
      yield* worker.sweep();
      yield* worker.sweep();
      expect(dispatched).toEqual(
        Array.from({ length: resumes }, () =>
          expect.objectContaining({
            type: "message.dispatch",
            modelSelection: david,
            manualContinuationOfRunId: "run-active",
          }),
        ),
      );
    }),
  );

  it.effect.each([
    { of: "thread", overrides: {} },
    { of: "delegate", overrides: delegated },
  ])("keeps a refused $of on its account while its banked reset is confirmed", ({ overrides }) =>
    Effect.gen(function* () {
      let now = Date.parse("2026-11-21T18:00:00.000Z");
      const readings = (used: number) =>
        weekAt(
          DateTime.formatIso(DateTime.makeUnsafe(now)),
          [
            [david.model, used],
            [one.model, 10],
          ],
          1,
        );
      const { worker, dispatched, redeemed, recovered } = yield* harness({
        thread: outOfUsage(now - 1_000, overrides),
        settings: ruled({ useBankedResets: true }),
        nowMs: () => now,
        sources: readings(97),
        // The reading never catches up with the refusal.
        onRefresh: (hub) => {
          hub.sources = readings(98);
        },
      });
      now += 1_000;
      yield* worker.sweep();
      now += 30_000;
      yield* worker.sweep();
      expect(dispatched).toEqual([]);
      // Nor does a delegate's parent hear of a failure that is about to be undone.
      expect(recovered).toEqual([]);
      now += 90_000;
      yield* worker.sweep();
      expect(dispatched.map((cmd) => cmd.modelSelection)).toEqual([one]);
      expect(redeemed).toEqual([]);
    }),
  );

  it.effect.each([{ shown: 100 }, { shown: 98 }])(
    "keeps the banked reset when only the 5-hour limit ran out, first shown at $shown%",
    ({ shown }) =>
      Effect.gen(function* () {
        let now = Date.parse("2026-11-21T18:00:00.000Z");
        const readings = (used: number) =>
          hubAt(
            DateTime.formatIso(DateTime.makeUnsafe(now)),
            [
              [david.model, used],
              [one.model, 10],
            ],
            1,
          );
        const { worker, dispatched, redeemed } = yield* harness({
          thread: outOfUsage(now - 1_000),
          settings: ruled({ useBankedResets: true }),
          nowMs: () => now,
          sources: readings(shown),
          onRefresh: (hub) => {
            hub.sources = readings(100);
          },
        });
        now += 1_000;
        yield* worker.sweep();
        expect(redeemed).toEqual([]);
        expect(dispatched.map((cmd) => cmd.modelSelection)).toEqual([one]);
      }),
  );

  it.effect.each([
    { reset: "its own reset, which the usage shows late", refusedAt: 100, lateReading: 100 },
    { reset: "another machine's reset", refusedAt: 98, lateReading: 98 },
  ])("continues in place after $reset", ({ refusedAt, lateReading }) =>
    Effect.gen(function* () {
      let now = Date.parse("2026-11-21T18:00:00.000Z");
      const readings = (used: number, banked: number) =>
        weekAt(
          DateTime.formatIso(DateTime.makeUnsafe(now)),
          [
            [david.model, used],
            [one.model, 10],
          ],
          banked,
        );
      const { worker, dispatched, hub } = yield* harness({
        thread: outOfUsage(now - 1_000),
        settings: ruled({ useBankedResets: true }),
        nowMs: () => now,
        sources: readings(refusedAt, 1),
        onRefresh: (current) => {
          current.sources = readings(lateReading, 1);
        },
        onRedeem: (current) => {
          current.sources = readings(lateReading, 0);
        },
      });
      now += 1_000;
      yield* worker.sweep();
      expect(dispatched).toEqual([]);
      now += 40_000;
      hub.sources = readings(0, 0);
      yield* worker.sweep();
      expect(dispatched.map((cmd) => [cmd.modelSelection, cmd.manualContinuationOfRunId])).toEqual([
        [david, "run-active"],
      ]);
    }),
  );

  it.effect.each([
    { when: "before redemption", offset: 0 },
    { when: "after redemption", offset: 5_000 },
  ])("keeps a run started $when while the refill is still pending", ({ offset }) =>
    Effect.gen(function* () {
      const start = Date.parse("2026-11-21T18:00:00.000Z");
      let now = start;
      const readings = (used: number, banked: number) =>
        weekAt(
          DateTime.formatIso(DateTime.makeUnsafe(now)),
          [
            [david.model, used],
            [one.model, 10],
          ],
          banked,
        );
      const { worker, dispatched, redeemed, state } = yield* harness({
        thread: profileThread({}),
        settings: ruled({ useBankedResets: true }),
        nowMs: () => now,
        sources: readings(100, 1),
        onRefresh: (hub) => {
          hub.sources = readings(now - start > 85_000 ? 0 : 100, redeemed.length === 0 ? 1 : 0);
        },
      });
      now += 1_000;
      yield* worker.sweep();
      expect(redeemed).toHaveLength(1);
      now += 20_000;
      state.thread = outOfUsage(now, { latestRunRequestedAt: DateTime.makeUnsafe(start + offset) });
      for (const later of [0, 30_000, 30_000, 10_000]) {
        now += later;
        yield* worker.heartbeat;
      }
      expect(dispatched.map((cmd) => [cmd.modelSelection, cmd.manualContinuationOfRunId])).toEqual([
        [david, "run-active"],
      ]);
    }),
  );

  it.effect("chooses an account for new turns while its banked reset is under way", () =>
    Effect.gen(function* () {
      let now = Date.parse("2026-11-21T18:00:00.000Z");
      const readings = (banked: number) =>
        weekAt(
          DateTime.formatIso(DateTime.makeUnsafe(now)),
          [
            [david.model, 100],
            [one.model, 10],
          ],
          banked,
        );
      const settings = ruled({ useBankedResets: true });
      const { worker, book, redeemed } = yield* harness({
        thread: outOfUsage(now - 1_000),
        settings,
        nowMs: () => now,
        sources: readings(1),
        onRefresh: (hub) => {
          hub.sources = readings(redeemed.length === 0 ? 1 : 0);
        },
      });
      const next = () =>
        decideProfile(book, { profileId: "coding", settings, providers: [provider], now })?.next;
      // Before the sweep has noticed, while the credit is used, and until the refill shows.
      book.sources = readings(1);
      now += 1_000;
      expect(next()).toEqual(david);
      yield* worker.sweep();
      expect(redeemed).toHaveLength(1);
      expect(next()).toEqual(david);
      now += 60_000;
      yield* worker.sweep();
      expect(next()).toEqual(david);
      // It never showed, so the account counts as spent again.
      now += 60_000;
      yield* worker.sweep();
      expect(next()).toEqual(one);
    }),
  );

  it.effect.each([
    { of: "thread", overrides: {} },
    { of: "delegate", overrides: delegated },
  ])(
    "a $of whose launch was only held continues in place and moves no other thread",
    ({ overrides }) =>
      Effect.gen(function* () {
        const now = Date.parse("2026-11-21T18:00:00.000Z");
        const { worker, dispatched, book } = yield* harness({
          thread: outOfUsage(now - 1_000, { lastErrorCode: "delegateLaunchHeld", ...overrides }),
          others: [profileThread({ id: ThreadId.make("thr-live") })],
          settings: ruled({ useBankedResets: true }),
          nowMs: () => now,
          // Refilled a minute before the launch was refused for the old limit.
          sources: weekAt("2026-11-21T17:59:00.000Z", [
            [david.model, 3],
            [one.model, 10],
          ]),
        });
        yield* worker.sweep();
        expect(placementLimitedUntil(book, david, now)).toBeNull();
        expect(
          dispatched.map((cmd) => [
            cmd.threadId,
            cmd.modelSelection,
            cmd.manualContinuationOfRunId,
          ]),
        ).toEqual([["thr-q", david, "run-active"]]);
      }),
  );

  it.effect("resumes a recent failure when a peer used the last credit before restart", () =>
    Effect.gen(function* () {
      const now = Date.parse("2026-11-21T18:00:00.000Z");
      const { worker, dispatched } = yield* harness({
        thread: profileThread({}),
        others: [outOfUsage(now - 60_000, { id: ThreadId.make("thr-refused") })],
        settings: {
          ...ruled({ useBankedResets: true }),
          usageLimitSources: {
            [UsageLimitSourceId.make("hub")]: {
              kind: "cliproxy",
              url: "http://hub",
              enabled: true,
              managementKey: "",
            },
          },
        },
        nowMs: () => now,
        onRefresh: (hub) => {
          hub.sources = weekAt("2026-11-21T18:00:00.000Z", [
            [david.model, 3],
            [one.model, 10],
          ]);
        },
      });
      yield* worker.sweep();
      expect(dispatched).toMatchObject([
        { threadId: "thr-refused", modelSelection: david, manualContinuationOfRunId: "run-active" },
      ]);
    }),
  );

  it.effect("moves a run the account refuses again after its banked reset", () =>
    Effect.gen(function* () {
      let now = Date.parse("2026-11-21T18:00:00.000Z");
      const readings = (used: number) =>
        weekAt(
          DateTime.formatIso(DateTime.makeUnsafe(now)),
          [
            [david.model, used],
            [one.model, 10],
          ],
          1,
        );
      const { worker, dispatched, state } = yield* harness({
        thread: outOfUsage(now - 1_000),
        settings: ruled({ useBankedResets: true }),
        nowMs: () => now,
        sources: readings(100),
        onRefresh: (hub) => {
          hub.sources = readings(100);
        },
        onRedeem: (hub) => {
          hub.sources = readings(0);
        },
      });
      now += 1_000;
      yield* worker.sweep();
      const refusedAgain = Effect.fnUntraced(function* (run: string, requestedAt: number) {
        const started = {
          latestRunId: RunId.make(run),
          latestRunRequestedAt: DateTime.makeUnsafe(requestedAt),
        };
        state.thread = profileThread({ ...started, activeRunId: RunId.make(run) });
        yield* worker.sweep();
        now += 2_000;
        state.thread = outOfUsage(now, started);
        yield* worker.sweep();
      });
      // One that was under way at the reset still met the old limit.
      yield* refusedAgain("run-under-way", now - 60_000);
      yield* refusedAgain("run-after", now);
      expect(dispatched.map((cmd) => cmd.modelSelection)).toEqual([david, david, one]);
    }),
  );

  it.effect(
    "compacts the last thread in place before a weekly limit to switch providers cheaply",
    () =>
      Effect.gen(function* () {
        const now = Date.parse("2026-11-21T18:00:00.000Z");
        const settings: ServerSettings = {
          ...DEFAULT_SERVER_SETTINGS,
          placementProfiles: {
            coding: {
              label: "Coding",
              entries: [
                { selection: david, enabled: true },
                { selection: codexSelection, enabled: true },
              ],
            },
          },
        };
        const { book, worker, dispatched } = yield* harness({
          thread: profileThread({}),
          settings,
          providers: [provider, codexProvider],
          nowMs: () => now,
          sources: [
            {
              id: UsageLimitSourceId.make("hub"),
              kind: "cliproxy",
              label: "hub",
              checkedAt: "2026-11-21T17:59:00.000Z",
              accounts: [
                {
                  id: "claude-david",
                  driver: ProviderDriverKind.make("claudeAgent"),
                  models: [david.model],
                  usageLimits: {
                    checkedAt: "2026-11-21T17:59:00.000Z",
                    windows: [
                      {
                        id: "five_hour",
                        kind: "session",
                        label: "Session",
                        usedPercent: 20,
                        resetsAt: "2026-11-21T22:00:00.000Z",
                      },
                      {
                        id: "seven_day",
                        kind: "weekly",
                        label: "Weekly",
                        usedPercent: 97,
                        resetsAt: "2026-11-24T10:00:00.000Z",
                      },
                    ],
                  },
                },
                {
                  id: "codex-make",
                  driver: ProviderDriverKind.make("codex"),
                  models: [codexSelection.model],
                  usageLimits: {
                    checkedAt: "2026-11-21T17:59:00.000Z",
                    windows: [
                      {
                        id: "five_hour",
                        kind: "session",
                        label: "Session",
                        usedPercent: 10,
                        resetsAt: "2026-11-21T22:00:00.000Z",
                      },
                      {
                        id: "seven_day",
                        kind: "weekly",
                        label: "Weekly",
                        usedPercent: 10,
                        resetsAt: "2026-11-24T10:00:00.000Z",
                      },
                    ],
                  },
                },
              ],
            },
          ],
        });
        book.weeklyBurn.set(placementEntryKey(david), 5);
        yield* worker.sweep();
        expect(dispatched.map((cmd) => cmd.type)).toEqual([
          "message.dispatch",
          "message.dispatch",
          "run.interrupt",
        ]);
        expect(dispatched[0]).toMatchObject({ text: "/compact", modelSelection: david });
        expect(dispatched[1]).toMatchObject({ modelSelection: david });
      }),
  );

  it.effect(
    "moves a run whose model its provider could not route, and skips that entry a while",
    () =>
      Effect.gen(function* () {
        const now = 1_000_000;
        const { book, worker, dispatched } = yield* harness({
          thread: profileThread({
            status: "failed",
            activityRunStatus: undefined,
            activeRunId: null,
            lastErrorClass: "provider_error",
            lastErrorCode: "model_not_found",
            latestRunCompletedAt: DateTime.makeUnsafe(now - 60_000),
          }),
          settings: codingSettings(),
          nowMs: () => now,
        });
        yield* worker.sweep();
        yield* worker.sweep();
        expect(dispatched).toHaveLength(1);
        expect(dispatched[0]).toMatchObject({
          type: "message.dispatch",
          modelSelection: one,
          expectedLatestRunId: "run-active",
        });
        expect(String(dispatched[0]!.text)).toContain(`could not route ${david.model}`);
        // A new turn in the profile skips the entry too, until it is tried again.
        const next = (at: number) =>
          decideProfile(book, {
            profileId: "coding",
            settings: codingSettings(),
            providers: [provider],
            now: at,
          })?.next;
        expect(next(now)).toEqual(one);
        expect(next(now + 10 * 60_000)).toEqual(david);
      }),
  );
});

describe("delegate auto-restart", () => {
  const failedAt = 1_000_000;
  const parentId = ThreadId.make("thr-parent");
  const delegate = (overrides: Record<string, unknown> = {}) =>
    profileThread({
      id: ThreadId.make("thr-del"),
      status: "failed",
      activityRunStatus: undefined,
      activeRunId: null,
      latestRunId: RunId.make("run-fail-1"),
      latestRunCompletedAt: DateTime.makeUnsafe(failedAt),
      lastErrorClass: "provider_error",
      lastError: "upstream 502 gateway timeout",
      creationSource: "mcp",
      lineage: { parentThreadId: parentId, relationshipToParent: "subagent" },
      ...overrides,
    });
  /** The coding profile as ranked at the failure, with some entries' states overridden. */
  const decision = (states: Record<string, "exhausted"> = {}) => {
    const base = decideProfile(makePlacementBook(), {
      profileId: "coding",
      settings: codingSettings(),
      providers: [provider],
      now: failedAt,
    })!;
    const ranked = base.ranked.map((entry) => {
      const state = states[entry.selection.model];
      return state === undefined ? entry : { ...entry, state };
    });
    return {
      ...base,
      ranked,
      next: ranked.find((entry) => entry.state === "ok")?.selection ?? null,
    };
  };

  it("restarts only runs a retry can fix", () => {
    expect(classifyRestartCause({ status: "failed", lastErrorClass: "usage_limit" })).toBe(
      "usage_limit",
    );
    expect(
      classifyRestartCause({
        status: "failed",
        lastErrorClass: "provider_error",
        lastError: "HTTP 401 Unauthorized",
      }),
    ).toBeNull();
    // Another account can run a model one provider could not route, though it reads as a bad request.
    expect(
      classifyRestartCause({
        status: "failed",
        lastErrorClass: "provider_error",
        lastErrorCode: "model_not_found",
        lastError:
          'API Error: 400 {"error":{"type":"invalid_request_error","code":"model_not_found"}}',
      }),
    ).toBe("unroutable_model");
    // So can one whose own credit is not used up.
    expect(
      classifyRestartCause({
        status: "failed",
        lastErrorClass: "usage_limit",
        lastError: "Claude Code: Credit balance is too low",
      }),
    ).toBe("usage_limit");
    expect(classifyRestartCause({ status: "failed", lastErrorClass: "permission_error" })).toBe(
      null,
    );
    expect(classifyRestartCause({ status: "cancelled", lastError: "Cancelled" })).toBeNull();
    expect(classifyRestartCause({ status: "cancelled", lastError: "Server restarted" })).toBe(
      "host_restart",
    );
    expect(classifyRestartCause({ status: "interrupted" })).toBe("interrupted");
    expect(classifyRestartCause({ status: "completed" })).toBeNull();
  });

  it("backs off, restarts on the profile's next account, and gives up after three an hour", () => {
    const thread = delegate();
    const base = {
      thread,
      failedAt,
      usageLimitResetAt: Number.NaN,
      decision: decision(),
      policy: DEFAULT_PLACEMENT_POLICY,
    };
    expect(evaluateDelegateRestart({ ...base, history: [], now: failedAt + 30_000 })).toEqual({
      type: "backoff",
      readyAt: failedAt + RESTART_BACKOFF_MS[0],
    });
    expect(
      evaluateDelegateRestart({ ...base, history: [], now: failedAt + RESTART_BACKOFF_MS[0] }),
    ).toMatchObject({ type: "restart", to: david, attempt: 1 });
    const history: RestartRecord[] = [
      { runId: "run-0", at: failedAt - 30 * 60_000, state: "continued" },
      { runId: "run-a", at: failedAt - 20 * 60_000, state: "continued" },
      { runId: "run-b", at: failedAt - 10 * 60_000, state: "continued" },
    ];
    expect(evaluateDelegateRestart({ ...base, history, now: failedAt + 60_000 })).toMatchObject({
      type: "gave_up",
    });
    expect(
      evaluateDelegateRestart({
        ...base,
        history: [{ runId: "run-fail-1", at: failedAt, state: "continued" }],
        now: failedAt + 60_000,
      }),
    ).toEqual({ type: "already_continued" });
  });

  it("moves a usage-limited delegate to another account until its reported reset", () => {
    const thread = delegate({ lastErrorClass: "usage_limit", lastError: null });
    const resetAt = failedAt + 3 * 3_600_000;
    const outcome = evaluateDelegateRestart({
      thread,
      failedAt,
      usageLimitResetAt: resetAt,
      decision: decision({ "claude-david/claude-opus-5-5": "exhausted" }),
      policy: DEFAULT_PLACEMENT_POLICY,
      history: [],
      now: failedAt + 60_000,
    });
    expect(outcome).toMatchObject({ type: "restart", to: one, cause: "usage_limit" });
    expect(outcome.type === "restart" && outcome.prompt).toContain("You are continuing on");
  });

  it("waits on the same account when its limit resets within half an hour", () => {
    const thread = delegate({ lastErrorClass: "usage_limit", lastError: null });
    expect(
      evaluateDelegateRestart({
        thread,
        failedAt,
        usageLimitResetAt: failedAt + 10 * 60_000,
        decision: decision(),
        policy: DEFAULT_PLACEMENT_POLICY,
        history: [],
        now: failedAt + 60_000,
      }),
    ).toEqual({ type: "waiting_for_reset" });
  });

  it.effect(
    "restarts a delegate its account failed on the next account at once, tells its parent, and only once",
    () =>
      Effect.gen(function* () {
        let now = failedAt + 1_000;
        const { worker, dispatched, parentNotices, recovered } = yield* harness({
          thread: delegate({ lastErrorClass: "usage_limit", lastError: null }),
          settings: codingSettings(),
          nowMs: () => now,
        });
        yield* worker.sweep();
        expect(dispatched).toHaveLength(1);
        expect(recovered).toHaveLength(0);
        expect(dispatched[0]).toMatchObject({
          type: "message.dispatch",
          threadId: "thr-del",
          expectedLatestRunId: "run-fail-1",
          modelSelection: one,
          dispatchMode: { type: "start_immediately" },
        });
        expect(String(dispatched[0]?.text)).toContain("finish the delegated task");
        expect(parentNotices).toHaveLength(1);
        expect(parentNotices[0]).toMatchObject({ threadId: parentId });
        now += 60_000;
        yield* worker.sweep();
        expect(dispatched).toHaveLength(1);
      }),
  );

  it.effect(
    "leaves a delegate's resume on its own account after a near reset to limit recovery",
    () =>
      Effect.gen(function* () {
        const resetAt = DateTime.formatIso(DateTime.makeUnsafe(failedAt + 10 * 60_000));
        let now = failedAt + 1_000;
        const { worker, dispatched, arms } = yield* harness({
          thread: delegate({
            lastErrorClass: "usage_limit",
            lastError: null,
            usageLimitResetAt: resetAt,
          }),
          settings: codingSettings(),
          nowMs: () => now,
        });
        yield* worker.sweep();
        expect(arms).toEqual([{ runId: "run-fail-1", resetAt, autoResume: true, snooze: false }]);
        now = failedAt + 11 * 60_000;
        yield* worker.sweep();
        expect(dispatched).toHaveLength(0);
      }),
  );

  it.effect("does not restart a delegate on its account after a person cancelled its resume", () =>
    Effect.gen(function* () {
      const resetAt = DateTime.formatIso(DateTime.makeUnsafe(failedAt + 10 * 60_000));
      const { worker, dispatched } = yield* harness({
        thread: delegate({
          lastErrorClass: "usage_limit",
          lastError: null,
          usageLimitResetAt: resetAt,
          limitRecovery: {
            runId: "run-fail-1",
            resetAt,
            autoResume: false,
            snooze: false,
            requestId: "cancel-resume",
          },
        }),
        settings: codingSettings(),
        nowMs: () => failedAt + 11 * 60_000,
      });
      yield* worker.sweep();
      expect(dispatched).toHaveLength(0);
    }),
  );

  it.effect("hands a delegate's usage limit to its parent when no other account takes it", () =>
    Effect.gen(function* () {
      const onlyDavid = {
        ...codingSettings(),
        placementProfiles: {
          coding: { label: "Coding", entries: [{ selection: david, enabled: true }] },
        },
      };
      const { worker, dispatched, recovered } = yield* harness({
        thread: delegate({ lastErrorClass: "usage_limit", lastError: null }),
        settings: onlyDavid,
        nowMs: () => failedAt + 1_000,
      });
      yield* worker.sweep();
      yield* worker.sweep();
      expect(dispatched).toHaveLength(0);
      expect(recovered).toEqual(["thr-del"]);
    }),
  );

  it.effect.each([
    { name: "a person stopped the run", overrides: { latestRunStopRequested: true }, parent: {} },
    {
      name: "it waits on its owner",
      overrides: { pendingRuntimeRequest: { id: "r" } },
      parent: {},
    },
    { name: "it is settled", overrides: { settledOverride: "settled" }, parent: {} },
    {
      name: "its parent is archived",
      overrides: {},
      parent: { archivedAt: DateTime.makeUnsafe(failedAt) },
    },
    {
      name: "its task was cancelled",
      overrides: {},
      parent: { cancelledRunId: RunId.make("run-fail-1") },
    },
    { name: "its parent cannot be read", overrides: {}, parent: null },
    {
      name: "the error is not retryable",
      overrides: { lastError: "402 Payment Required" },
      parent: {},
    },
  ])("leaves a stopped delegate alone when $name", ({ overrides, parent }) =>
    Effect.gen(function* () {
      const { worker, dispatched } = yield* harness({
        thread: delegate(overrides),
        settings: codingSettings(),
        nowMs: () => failedAt + 10 * 60_000,
        parentRecord: parent as never,
      });
      yield* worker.sweep();
      expect(dispatched).toHaveLength(0);
    }),
  );
});
