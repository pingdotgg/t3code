import {
  DEFAULT_PLACEMENT_POLICY,
  DEFAULT_SERVER_SETTINGS,
  type OrchestrationV2ThreadShell,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  type ServerProvider,
  type ServerSettings,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Duration from "effect/Duration";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { describe, expect, it } from "@effect/vitest";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import {
  decideProfile,
  makePlacementBook,
  PlacementBookRef,
  recordPlacementLimit,
  recordRemoteDecisions,
  recordSessionSample,
  REMOTE_DECISION_TTL_MS,
} from "./PlacementBook.ts";
import { launchProfileId } from "./placementLaunch.ts";
import { pickLeavesProfile, placementTagCommands } from "./placementPick.ts";
import {
  continuationText,
  makePlacementSweep,
  makePlacementWorker,
  parentNoticeText,
  shortAccountLabel,
} from "./PlacementWorker.ts";
import {
  buildPrismSyncRequest,
  decodePrismStreamResponse,
  type PrismSyncRequest,
  type PrismSyncResponse,
} from "./prismSync.ts";
import { type FakePrismSocket, fakeSocketFactory } from "./prismStream.testkit.ts";

const claude = (model: string) => ({ instanceId: ProviderInstanceId.make("claudeAgent"), model });

const settings: ServerSettings = {
  ...DEFAULT_SERVER_SETTINGS,
  placementProfiles: {
    coding: { label: "Coding", entries: [{ selection: claude("claude-david/x"), enabled: true }] },
    review: { label: "Review", entries: [{ selection: claude("claude-1/x"), enabled: true }] },
  },
  placementPolicy: { ...DEFAULT_PLACEMENT_POLICY, roleProfiles: { review: "review" } },
};

describe("launchProfileId", () => {
  it("prefers the requested profile, then the role's, then the parent's", () => {
    const pinned = false;
    expect(launchProfileId({ settings, requested: "coding", role: "review", pinned })).toBe(
      "coding",
    );
    expect(launchProfileId({ settings, role: "review", parentProfile: "coding", pinned })).toBe(
      "review",
    );
    expect(launchProfileId({ settings, role: "research", parentProfile: "coding", pinned })).toBe(
      "coding",
    );
    expect(launchProfileId({ settings, role: "research", pinned })).toBeNull();
  });

  it("puts a pinned model in no profile, even one that lists it", () => {
    expect(
      launchProfileId({ settings, role: "review", parentProfile: "coding", pinned: true }),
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

  it("detects a quota spike after a quiet stretch", () => {
    const book = makePlacementBook();
    for (const [offset, used] of [
      [0, 18],
      [20, 24],
      [27, 49],
      [34, 68],
    ] as const) {
      recordSessionSample(book, "k", { at: offset * minute, used, running: 2 });
    }
    expect(book.burn.get("k")).toBeCloseTo((44 * 60) / (14 * 2));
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

describe("Prism placement sync", () => {
  const provider: ServerProvider = {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "Claude",
    supportsTextGeneration: true,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-11-21T18:00:00.000Z",
    models: [
      {
        slug: "claude-david/claude-opus-5-5",
        name: "Opus 5.5 · claude-david",
        isCustom: false,
        supportsTextGeneration: true,
        capabilities: {
          optionDescriptors: [
            {
              id: "effort",
              label: "Effort",
              type: "select",
              role: "reasoning",
              options: [
                { id: "low", label: "Low" },
                { id: "high", label: "High", isDefault: true },
              ],
            },
          ],
        },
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

  it("reports picker visibility without removing models used for placement", () => {
    const [builtIn, custom] = provider.models;
    const request = buildPrismSyncRequest({
      environmentId: "test",
      providers: [{ ...provider, models: [builtIn!, { ...custom!, isCustom: true }] }],
      settings: {
        ...settings,
        providerModelPreferences: {
          [provider.instanceId]: {
            hiddenModels: [builtIn!.slug, custom!.slug],
            modelOrder: [],
          },
        },
      },
      threads: [],
      sources: [],
      isLive: () => false,
      moves: [],
      nowMs: 0,
    });
    expect(request.models).toHaveLength(2);
    expect(request.models[0]).toMatchObject({
      hidden: true,
      driver: "claudeAgent",
      provider: "Claude",
    });
    expect(request.models[1]).not.toHaveProperty("hidden");
  });

  it("blocks an account across model variants despite a runnable Prism decision", () => {
    const book = makePlacementBook();
    const selection = claude("claude-david/claude-opus-5-5");
    const t0 = 1_000_000;
    const reset = t0 + 60_000;
    const input = { profileId: "coding", settings, providers: [provider], now: t0 + 1 };
    recordRemoteDecisions(
      book,
      [
        {
          id: "coding",
          label: "Coding",
          next: selection,
          ranked: [{ selection, state: "ok", reason: "Stale reading", runningThreads: 0 }],
        },
      ],
      t0,
    );
    recordPlacementLimit(book, claude("claude-david/claude-sonnet"), t0, reset);
    expect(decideProfile(book, input)?.next).toBeNull();
    expect(decideProfile(book, input)?.ranked[0]?.state).toBe("exhausted");
    expect(decideProfile(book, { ...input, now: reset })?.next).toEqual(selection);
  });

  it("uses Prism's remote decision while fresh and falls back to local ranking when stale", () => {
    const book = makePlacementBook();
    const localSettings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      placementProfiles: {
        coding: {
          label: "Coding",
          entries: [
            { selection: claude("claude-david/claude-opus-5-5"), enabled: true },
            { selection: claude("claude-1/claude-opus-5-5"), enabled: true },
          ],
        },
      },
    };
    const t0 = 1_000_000;
    recordRemoteDecisions(
      book,
      [
        {
          id: "coding",
          label: "Coding",
          next: claude("claude-1/claude-opus-5-5"),
          ranked: [
            {
              selection: claude("claude-1/claude-opus-5-5"),
              state: "promoted",
              reason: "Prism picked claude-1.",
              runningThreads: 0,
            },
          ],
        },
      ],
      t0,
    );

    const fresh = decideProfile(book, {
      profileId: "coding",
      settings: localSettings,
      providers: [provider],
      now: t0 + REMOTE_DECISION_TTL_MS - 1_000,
    });
    expect(fresh?.next).toEqual(claude("claude-1/claude-opus-5-5"));

    const stale = decideProfile(book, {
      profileId: "coding",
      settings: localSettings,
      providers: [provider],
      now: t0 + REMOTE_DECISION_TTL_MS + 1_000,
    });
    expect(stale?.next).toEqual(claude("claude-david/claude-opus-5-5"));
  });

  it.effect(
    "syncs profiles/policy into settings, applies each move once, and acks on the next sync",
    () => {
      const requests: Array<{ auth: string | null; body: PrismSyncRequest }> = [];
      const dispatched: Array<unknown> = [];
      const threadId = ThreadId.make("thr-1");
      const runId = RunId.make("run-1");

      let currentThread: OrchestrationV2ThreadShell = {
        id: threadId,
        projectId: "proj-1" as never,
        title: "Fix build",
        modelSelection: claude("claude-david/claude-opus-5-5"),
        runtimeMode: "full-access",
        interactionMode: "default",
        status: "running",
        activeRunId: runId,
        latestRunId: runId,
        latestRunCompletedAt: null,
        lastErrorClass: null,
        pendingRuntimeRequest: null,
        tags: ["placement:coding"],
        archivedAt: null,
        updatedAt: DateTime.makeUnsafe("2026-11-21T18:00:00.000Z"),
        lineage: { parentThreadId: null, relationshipToParent: null },
      } as unknown as OrchestrationV2ThreadShell;

      const prismResponse: PrismSyncResponse = {
        v: 1,
        checkedAt: "2026-11-21T18:20:00Z",
        policy: {
          switchAtPercent: 90,
          weeklySlackSessions: 2,
          roleProfiles: { review: "review" },
        },
        profiles: [
          {
            id: "coding",
            label: "Coding",
            entries: [
              { selection: claude("claude-david/claude-opus-5-5"), enabled: true },
              { selection: claude("claude-1/claude-opus-5-5"), enabled: true },
            ],
            next: claude("claude-1/claude-opus-5-5"),
            ranked: [
              {
                selection: claude("claude-1/claude-opus-5-5"),
                state: "ok",
                reason: "Session window at 10%.",
                runningThreads: 0,
              },
            ],
          },
        ],
        moves: [
          {
            id: "mac:thr-1:claude-1:1",
            threadId: "thr-1",
            from: claude("claude-david/claude-opus-5-5"),
            to: claude("claude-1/claude-opus-5-5"),
            reason: "The session limit is at 96%, at or past the 95% switch point.",
          },
        ],
      };

      const fakeFetch: typeof fetch = async (_url, init) => {
        const headers = new Headers(init?.headers);
        requests.push({
          auth: headers.get("authorization"),
          body: JSON.parse(String(init?.body)) as PrismSyncRequest,
        });
        return new Response(JSON.stringify(prismResponse), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      };

      const book = makePlacementBook();
      const layer = Layer.mergeAll(
        ServerSettingsService.layerTest({
          placementSource: {
            url: "https://prism.example.test",
            tokenFile: "/etc/prism/token",
            enabled: true,
          },
        }),
        Layer.succeed(ProviderRegistry.ProviderRegistry, {
          getProviders: Effect.succeed([provider]),
        } as unknown as ProviderRegistry.ProviderRegistry["Service"]),
        Layer.succeed(UsageLimitSources.UsageLimitSources, {
          current: Effect.succeed([]),
        } as unknown as UsageLimitSources.UsageLimitSources["Service"]),
        Layer.succeed(ProjectionStore.ProjectionStoreV2, {
          getShellSnapshot: () => Effect.succeed({ threads: [currentThread] }),
          getThreadRecords: () => Effect.succeed({ runs: [], messages: [] }),
        } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
        Layer.succeed(ThreadManagement.ThreadManagementService, {
          dispatch: (cmd: { readonly type: string }) => {
            dispatched.push(cmd);
            if (cmd.type === "run.interrupt") {
              currentThread = {
                ...currentThread,
                status: "interrupted",
                activeRunId: null,
              };
            }
            return Effect.void;
          },
        } as unknown as ThreadManagement.ThreadManagementService["Service"]),
        Layer.succeed(Orchestrator.OrchestratorV2, {
          dispatch: () => Effect.void,
        } as unknown as Orchestrator.OrchestratorV2["Service"]),
        Layer.succeed(FileSystem.FileSystem, {
          readFileString: (path: string) =>
            path === "/etc/prism/token"
              ? Effect.succeed("  secret-machine-token\n")
              : Effect.die(`unexpected path ${path}`),
        } as unknown as FileSystem.FileSystem),
      );

      let fakeNow = 1_000_000;
      const program = Effect.gen(function* () {
        const sweep = yield* makePlacementSweep({
          prismStream: false,
          fetchImpl: fakeFetch,
          nowMs: () => fakeNow,
        });
        const settingsSvc = yield* ServerSettingsService.ServerSettingsService;

        // Sweep 1: syncs with Prism, writes settings, and moves the running thread through its
        // queue at once: /compact on the account it leaves, the continuation on the new one,
        // then the interrupt. Nothing waits for a later sweep.
        yield* sweep();
        const afterFirst = yield* settingsSvc.getSettings;
        expect(Object.keys(afterFirst.placementProfiles)).toEqual(["coding"]);
        expect(afterFirst.placementPolicy.switchAtPercent).toBe(90);
        expect(requests).toHaveLength(1);
        expect(requests[0]?.auth).toBe("Bearer secret-machine-token");
        expect(requests[0]?.body.models[0]?.reasoning).toEqual({
          optionId: "effort",
          levels: ["low", "high"],
          default: "high",
        });
        expect(requests[0]?.body.threads).toHaveLength(1);
        expect(dispatched.map((c) => (c as { type: string }).type)).toEqual([
          "message.dispatch",
          "message.dispatch",
          "run.interrupt",
        ]);
        expect(dispatched[0]).toMatchObject({
          text: "/compact",
          modelSelection: prismResponse.moves?.[0]?.from,
          dispatchMode: { type: "queue_after_active" },
        });
        expect(dispatched[1]).toMatchObject({
          modelSelection: prismResponse.moves?.[0]?.to,
          dispatchMode: { type: "queue_after_active" },
        });

        // Sweep 2: acknowledge the move without applying it again.
        fakeNow += 31_000;
        yield* sweep();
        expect(requests).toHaveLength(2);
        expect(requests[1]?.body.moves).toEqual([
          { id: "mac:thr-1:claude-1:1", state: "continued" },
        ]);
        expect(dispatched).toHaveLength(3);
      }).pipe(Effect.provide(layer), Effect.provideService(PlacementBookRef, book));

      return program;
    },
  );

  it.effect.each([
    { name: "Prism asks for no move", withPrismMove: false },
    { name: "Prism also asks for the move", withPrismMove: true },
  ])("continues a run that hit its usage limit exactly once when $name", ({ withPrismMove }) => {
    const threadId = ThreadId.make("thr-limit");
    const runId = RunId.make("run-limit");
    const fakeNow = 1_000_000;
    const thread = {
      id: threadId,
      projectId: "proj-1" as never,
      title: "Fix build",
      modelSelection: claude("claude-david/claude-opus-5-5"),
      runtimeMode: "full-access",
      interactionMode: "default",
      status: "failed",
      activeRunId: null,
      latestRunId: runId,
      latestRunCompletedAt: DateTime.makeUnsafe(fakeNow - 60_000),
      lastErrorClass: "usage_limit",
      pendingRuntimeRequest: null,
      tags: ["placement:coding"],
      archivedAt: null,
      updatedAt: DateTime.makeUnsafe(fakeNow - 60_000),
      lineage: { parentThreadId: null, relationshipToParent: null },
    } as unknown as OrchestrationV2ThreadShell;
    // Prism's readings lag: it still ranks the account the run just failed on first.
    const response: PrismSyncResponse = {
      v: 1,
      checkedAt: "2026-11-21T18:20:00Z",
      profiles: [
        {
          id: "coding",
          label: "Coding",
          entries: [
            { selection: claude("claude-david/claude-opus-5-5"), enabled: true },
            { selection: claude("claude-1/claude-opus-5-5"), enabled: true },
          ],
          next: claude("claude-david/claude-opus-5-5"),
          ranked: [
            {
              selection: claude("claude-david/claude-opus-5-5"),
              state: "ok",
              reason: "Session window at 80%.",
              runningThreads: 0,
            },
            {
              selection: claude("claude-1/claude-opus-5-5"),
              state: "ok",
              reason: "Session window at 10%.",
              runningThreads: 0,
            },
          ],
        },
      ],
      moves: withPrismMove
        ? [
            {
              id: "mac:thr-limit:claude-1:1",
              threadId: "thr-limit",
              from: claude("claude-david/claude-opus-5-5"),
              to: claude("claude-1/claude-opus-5-5"),
              reason: "Out of usage.",
            },
          ]
        : [],
    };
    const dispatched: Array<{ readonly type: string }> = [];
    const layer = Layer.mergeAll(
      ServerSettingsService.layerTest({
        placementSource: { url: "https://prism.example.test", tokenFile: "/t", enabled: true },
      }),
      Layer.succeed(ProviderRegistry.ProviderRegistry, {
        getProviders: Effect.succeed([provider]),
      } as unknown as ProviderRegistry.ProviderRegistry["Service"]),
      Layer.succeed(UsageLimitSources.UsageLimitSources, {
        current: Effect.succeed([]),
      } as unknown as UsageLimitSources.UsageLimitSources["Service"]),
      Layer.succeed(ProjectionStore.ProjectionStoreV2, {
        getShellSnapshot: () => Effect.succeed({ threads: [thread] }),
      } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
      Layer.succeed(ThreadManagement.ThreadManagementService, {
        dispatch: (cmd: { readonly type: string }) => {
          dispatched.push(cmd);
          return Effect.void;
        },
      } as unknown as ThreadManagement.ThreadManagementService["Service"]),
      Layer.succeed(Orchestrator.OrchestratorV2, {
        dispatch: () => Effect.void,
      } as unknown as Orchestrator.OrchestratorV2["Service"]),
      Layer.succeed(FileSystem.FileSystem, {
        readFileString: () => Effect.succeed("token"),
      } as unknown as FileSystem.FileSystem),
    );
    return Effect.gen(function* () {
      const sweep = yield* makePlacementSweep({
        prismStream: false,
        fetchImpl: async () =>
          new Response(JSON.stringify(response), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        nowMs: () => fakeNow,
      });
      yield* sweep();
      expect(dispatched.filter((c) => c.type === "message.dispatch")).toHaveLength(1);
    }).pipe(Effect.provide(layer), Effect.provideService(PlacementBookRef, makePlacementBook()));
  });

  /** One Prism sync against a thread whose run is live, with `queued` runs behind it. */
  const sweepOnce = (input: {
    readonly thread: OrchestrationV2ThreadShell;
    readonly move: NonNullable<PrismSyncResponse["moves"]>[number];
    readonly queued: ReadonlyArray<{ readonly id: string; readonly userMessageId: string }>;
  }) => {
    const dispatched: Array<Record<string, unknown> & { readonly type: string }> = [];
    let runs: Array<Record<string, unknown>> = input.queued.map((run, index) => ({
      ...run,
      status: "queued",
      ordinal: 10 + index,
      queuePosition: index + 1,
      requestedAt: DateTime.makeUnsafe("2026-11-21T18:00:00.000Z"),
    }));
    const response: PrismSyncResponse = {
      v: 1,
      checkedAt: "2026-11-21T18:20:00Z",
      profiles: [
        {
          id: "coding",
          label: "Coding",
          entries: [
            { selection: claude("claude-david/claude-opus-5-5"), enabled: true },
            { selection: claude("claude-1/claude-opus-5-5"), enabled: true },
          ],
          next: claude("claude-1/claude-opus-5-5"),
          ranked: [
            {
              selection: claude("claude-david/claude-opus-5-5"),
              state: "over_threshold",
              reason: "Past switch point",
              runningThreads: 1,
            },
            {
              selection: claude("claude-1/claude-opus-5-5"),
              state: "ok",
              reason: "Ready",
              runningThreads: 0,
            },
          ],
        },
      ],
      moves: [input.move],
    };
    const layer = Layer.mergeAll(
      ServerSettingsService.layerTest({
        placementSource: { url: "https://prism.example.test", tokenFile: "/t", enabled: true },
      }),
      Layer.succeed(ProviderRegistry.ProviderRegistry, {
        getProviders: Effect.succeed([provider]),
      } as unknown as ProviderRegistry.ProviderRegistry["Service"]),
      Layer.succeed(UsageLimitSources.UsageLimitSources, {
        current: Effect.succeed([]),
      } as unknown as UsageLimitSources.UsageLimitSources["Service"]),
      Layer.succeed(ProjectionStore.ProjectionStoreV2, {
        getShellSnapshot: () => Effect.succeed({ threads: [input.thread] }),
        getThreadRecords: () => Effect.sync(() => ({ runs, messages: [] })),
      } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
      Layer.succeed(ThreadManagement.ThreadManagementService, {
        dispatch: (cmd: Record<string, unknown> & { readonly type: string }) =>
          Effect.sync(() => {
            dispatched.push(cmd);
            const mode = cmd.dispatchMode as { readonly type: string } | undefined;
            if (cmd.type === "message.dispatch" && mode?.type === "queue_after_active") {
              runs = [
                ...runs,
                {
                  id: `run-for-${String(cmd.messageId)}`,
                  userMessageId: cmd.messageId,
                  status: "queued",
                  ordinal: 10 + runs.length,
                  queuePosition: runs.length + 1,
                  requestedAt: DateTime.makeUnsafe("2026-11-21T18:30:00.000Z"),
                },
              ];
            }
          }),
      } as unknown as ThreadManagement.ThreadManagementService["Service"]),
      Layer.succeed(Orchestrator.OrchestratorV2, {
        dispatch: () => Effect.void,
      } as unknown as Orchestrator.OrchestratorV2["Service"]),
      Layer.succeed(FileSystem.FileSystem, {
        readFileString: () => Effect.succeed("token"),
      } as unknown as FileSystem.FileSystem),
    );
    return Effect.gen(function* () {
      const sweep = yield* makePlacementSweep({
        prismStream: false,
        fetchImpl: async () =>
          new Response(JSON.stringify(response), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        nowMs: () => 1_000_000,
      });
      yield* sweep();
      return dispatched;
    }).pipe(Effect.provide(layer), Effect.provideService(PlacementBookRef, makePlacementBook()));
  };

  const liveThread = (overrides: Record<string, unknown>) =>
    ({
      id: ThreadId.make("thr-q"),
      projectId: "proj-1" as never,
      title: "Long task",
      modelSelection: claude("claude-david/claude-opus-5-5"),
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

  it.effect("moves a running thread with messages queued behind it ahead of the queue", () =>
    Effect.gen(function* () {
      // The queued follow-up is the shell's newest run, so its status is "queued"; the
      // active run is still working.
      const dispatched = yield* sweepOnce({
        thread: liveThread({ status: "queued", latestRunId: RunId.make("run-queued") }),
        move: {
          id: "mac:thr-q:claude-1:1",
          threadId: "thr-q",
          from: claude("claude-david/claude-opus-5-5"),
          to: claude("claude-1/claude-opus-5-5"),
          reason: "The session limit is at 96%, at or past the 95% switch point.",
        },
        queued: [{ id: "run-queued", userMessageId: "msg-user" }],
      });
      expect(dispatched.map((cmd) => cmd.type)).toEqual([
        "message.dispatch",
        "message.dispatch",
        "queued-run.reorder",
        "queued-run.reorder",
        "run.interrupt",
      ]);
      expect(dispatched[0]).toMatchObject({
        text: "/compact",
        modelSelection: claude("claude-david/claude-opus-5-5"),
        dispatchMode: { type: "queue_after_active" },
      });
      expect(dispatched[1]).toMatchObject({
        modelSelection: claude("claude-1/claude-opus-5-5"),
        dispatchMode: { type: "queue_after_active" },
      });
      // Both go ahead of the queued message, the compaction first.
      expect(dispatched[2]).toMatchObject({
        runId: "run-for-placement-compact:thr-q:run-active",
        beforeRunId: "run-queued",
      });
      expect(dispatched[3]).toMatchObject({
        runId: "run-for-placement-move:thr-q:run-active",
        beforeRunId: "run-queued",
      });
      expect(dispatched[4]).toMatchObject({ runId: "run-active" });
    }),
  );

  it.effect(
    "compacts in place, without a parent notice, when Prism moves a thread onto its own account",
    () =>
      Effect.gen(function* () {
        const dispatched = yield* sweepOnce({
          thread: liveThread({}),
          move: {
            id: "mac:thr-q:claude-david:1",
            threadId: "thr-q",
            from: claude("claude-david/claude-opus-5-5"),
            to: claude("claude-david/claude-opus-5-5"),
            reason: "Compacting before the limit, to hand over a short context when it is reached.",
          },
          queued: [],
        });
        expect(dispatched.map((cmd) => cmd.type)).toEqual([
          "message.dispatch",
          "message.dispatch",
          "run.interrupt",
        ]);
        expect(dispatched[0]).toMatchObject({
          text: "/compact",
          modelSelection: claude("claude-david/claude-opus-5-5"),
        });
        expect(String(dispatched[1]?.text)).toContain("Placement compacted this thread");
        expect(String(dispatched[2]?.reason)).toContain("compacting before the limit");
      }),
  );

  it("words an in-place continuation as a compaction", () => {
    const david = claude("claude-david/claude-opus-5-5");
    expect(continuationText(david, david, "Close to the limit.")).toContain(
      "Placement compacted this thread on claude-david/claude-opus-5-5: Close to the limit",
    );
  });
  /** A worker against one profile thread, with the queue's runs kept as dispatches change them. */
  const harness = (input: {
    readonly thread: OrchestrationV2ThreadShell;
    readonly response: PrismSyncResponse;
    readonly nowMs?: () => number;
    readonly prismStream?: ReturnType<typeof fakeSocketFactory>["factory"];
    readonly parentRecord?:
      | {
          readonly archivedAt: DateTime.Utc | null;
          readonly deletedAt: DateTime.Utc | null;
          readonly settledOverride: "settled" | null;
          readonly cancelledRunId?: RunId;
        }
      | null
      | undefined;
  }) =>
    Effect.gen(function* () {
      const dispatched: Array<Record<string, unknown> & { readonly type: string }> = [];
      const fetched: Array<PrismSyncRequest> = [];
      const state = {
        thread: input.thread,
        response: input.response,
        httpDown: false,
        runs: [] as Array<Record<string, unknown>>,
      };
      const layer = Layer.mergeAll(
        ServerSettingsService.layerTest({
          placementSource: { url: "https://prism.example.test", tokenFile: "/t", enabled: true },
        }),
        Layer.succeed(ProviderRegistry.ProviderRegistry, {
          getProviders: Effect.succeed([provider]),
        } as unknown as ProviderRegistry.ProviderRegistry["Service"]),
        Layer.succeed(UsageLimitSources.UsageLimitSources, {
          current: Effect.succeed([]),
        } as unknown as UsageLimitSources.UsageLimitSources["Service"]),
        Layer.succeed(ProjectionStore.ProjectionStoreV2, {
          getShellSnapshot: () => Effect.sync(() => ({ threads: [state.thread] })),
          getThreadRecords: () => {
            if (input.parentRecord === null) {
              return Effect.fail({ _tag: "ParentLookupError" } as const);
            }
            const parent = input.parentRecord ?? {
              archivedAt: null,
              deletedAt: null,
              settledOverride: null,
            };
            return Effect.sync(() => ({
              thread: {
                archivedAt: parent.archivedAt,
                deletedAt: parent.deletedAt,
                settledOverride: parent.settledOverride,
              },
              subagents:
                parent.cancelledRunId === undefined
                  ? []
                  : [
                      {
                        id: "sub-1",
                        origin: "app_owned",
                        childThreadId: state.thread.id,
                        cancelledRunId: parent.cancelledRunId,
                      },
                    ],
              runs: state.runs,
              messages: [],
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
          dispatch: () => Effect.void,
        } as unknown as Orchestrator.OrchestratorV2["Service"]),
        Layer.succeed(FileSystem.FileSystem, {
          readFileString: () => Effect.succeed("token"),
        } as unknown as FileSystem.FileSystem),
      );
      const book = makePlacementBook();
      const worker = yield* makePlacementWorker({
        prismStream: input.prismStream ?? false,
        streamReconnectDelay: () => Duration.zero,
        fetchImpl: async (_url, init) => {
          fetched.push(JSON.parse(String(init?.body)) as PrismSyncRequest);
          if (state.httpDown) return new Response("try again", { status: 503 });
          return new Response(JSON.stringify(state.response), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
        nowMs: input.nowMs ?? (() => 1_000_000),
      }).pipe(Effect.provide(layer), Effect.provideService(PlacementBookRef, book));
      return {
        book,
        worker,
        dispatched,
        fetched,
        state,
      };
    });

  const davidToOne = {
    id: "mac:thr-q:claude-1:1",
    threadId: "thr-q",
    from: claude("claude-david/claude-opus-5-5"),
    to: claude("claude-1/claude-opus-5-5"),
    reason: "The session limit is at 96%, at or past the 95% switch point.",
  };
  const codingResponse = (moves: PrismSyncResponse["moves"]): PrismSyncResponse => ({
    v: 1,
    checkedAt: "2026-11-21T18:20:00Z",
    profiles: [
      {
        id: "coding",
        label: "Coding",
        entries: [
          { selection: claude("claude-david/claude-opus-5-5"), enabled: true },
          { selection: claude("claude-1/claude-opus-5-5"), enabled: true },
        ],
        next: claude("claude-1/claude-opus-5-5"),
        ranked: [
          {
            selection: claude("claude-david/claude-opus-5-5"),
            state: "over_threshold",
            reason: "Past switch point",
            runningThreads: 1,
          },
          {
            selection: claude("claude-1/claude-opus-5-5"),
            state: "ok",
            reason: "Ready",
            runningThreads: 0,
          },
        ],
      },
    ],
    moves,
  });

  it.effect("waits for a destination to reset rather than continuing onto nearly spent quota", () =>
    Effect.gen(function* () {
      const failedAt = Date.parse("2026-11-27T12:40:00Z");
      let now = failedAt;
      const readyAt = failedAt + 29 * 60_000;
      const david = claude("claude-david/claude-opus-5-5");
      const one = claude("claude-1/claude-opus-5-5");
      const response = (ready: boolean): PrismSyncResponse => {
        const base = codingResponse([]);
        return {
          ...base,
          profiles: base.profiles.map((p) => ({
            ...p,
            next: ready ? one : null,
            ranked: [
              { selection: david, state: "exhausted", reason: "Spent", runningThreads: 0 },
              {
                selection: one,
                state: "ok",
                reason: "Near reset",
                runningThreads: 0,
                acceptsNewWork: ready,
                session: {
                  usedPercent: ready ? 0 : 97,
                  resetsAt: DateTime.formatIso(DateTime.makeUnsafe(readyAt)),
                },
              },
            ],
          })),
        };
      };
      const { worker, dispatched } = yield* harness({
        thread: liveThread({
          status: "failed",
          activityRunStatus: undefined,
          activeRunId: null,
          lastErrorClass: "usage_limit",
          latestRunCompletedAt: DateTime.makeUnsafe(failedAt),
          usageLimitResetAt: DateTime.formatIso(DateTime.makeUnsafe(failedAt + 2 * 3_600_000)),
        }),
        response: response(false),
        nowMs: () => now,
      });
      yield* worker.sweep();
      expect(dispatched).toHaveLength(0);
      now = readyAt;
      yield* worker.sweep({ kind: "pushed", response: response(true) });
      expect(dispatched.find((cmd) => cmd.type === "message.dispatch")).toMatchObject({
        modelSelection: one,
        dispatchMode: { type: "start_immediately" },
      });
    }),
  );

  it.effect("starts the continuation on its own when the run before it hit its limit", () =>
    Effect.gen(function* () {
      const { worker, dispatched, state } = yield* harness({
        thread: liveThread({}),
        response: codingResponse([davidToOne]),
      });
      yield* worker.sweep();
      expect(dispatched.map((cmd) => cmd.type)).toEqual([
        "message.dispatch",
        "message.dispatch",
        "run.interrupt",
      ]);

      // The run failed on its limit before the interrupt ended it. The Orchestrator stops the
      // queue while the provider is limited, without marking the runs held.
      state.thread = liveThread({
        status: "failed",
        activityRunStatus: undefined,
        activeRunId: null,
        lastErrorClass: "usage_limit",
        latestRunCompletedAt: DateTime.makeUnsafe(999_000),
      });
      yield* worker.sweep();
      const after = dispatched.slice(3);
      expect(after.map((cmd) => cmd.type)).toEqual([
        "queued-run.cancel",
        "queued-run.cancel",
        "message.dispatch",
      ]);
      expect(after[2]).toMatchObject({
        modelSelection: claude("claude-1/claude-opus-5-5"),
        dispatchMode: { type: "start_immediately" },
      });

      // Nothing continues it a second time.
      yield* worker.sweep();
      expect(dispatched).toHaveLength(6);
    }),
  );

  it.effect("syncs over the Prism stream and carries out a pushed move at once", () =>
    Effect.gen(function* () {
      const created = yield* Queue.unbounded<FakePrismSocket>();
      const { factory } = fakeSocketFactory((socket) => {
        Queue.offerUnsafe(created, socket);
      });
      const { book, worker, dispatched, fetched, state } = yield* harness({
        thread: liveThread({}),
        response: codingResponse([]),
        prismStream: factory,
      });

      // Use HTTP during startup without showing a lost-connection warning.
      yield* worker.sweep();
      expect(fetched).toHaveLength(1);
      expect(yield* SubscriptionRef.get(book.prismConnection)).toBeNull();
      const socket = yield* Queue.take(created);
      socket.answer = (request) => ({
        jsonrpc: "2.0",
        id: request.id,
        result: codingResponse([]),
      });

      // Connected: the worker reports to Prism over the stream right away.
      socket.open();
      const connected = yield* Queue.take(worker.triggers);
      expect(connected.kind).toBe("connected");
      yield* worker.sweep(connected);
      expect(fetched).toHaveLength(1);
      expect(yield* SubscriptionRef.get(book.prismConnection)).toBe("connected");
      expect(socket.sent).toHaveLength(1);
      expect(socket.sent[0]).toMatchObject({ method: "placement.sync" });

      // Prism pushes a move: the thread moves without another sync.
      socket.receive({
        jsonrpc: "2.0",
        method: "placement.update",
        params: codingResponse([davidToOne]),
      });
      const pushed = yield* Queue.take(worker.triggers);
      expect(pushed.kind).toBe("pushed");
      yield* worker.sweep(pushed);
      expect(socket.sent).toHaveLength(1);
      expect(dispatched.map((cmd) => cmd.type)).toEqual([
        "message.dispatch",
        "message.dispatch",
        "run.interrupt",
      ]);

      const ack = yield* Queue.take(worker.triggers);
      expect(ack.kind).toBe("changed");
      yield* worker.sweep(ack);
      expect(socket.sent).toHaveLength(2);
      const acked = socket.sent[1]?.params as PrismSyncRequest | undefined;
      expect(acked?.moves).toEqual([{ id: davidToOne.id, state: "continued" }]);
      expect(fetched).toHaveLength(1);

      socket.close();
      const lost = yield* Queue.take(worker.triggers);
      expect(lost.kind).toBe("stream-error");
      yield* worker.sweep(lost);
      expect(yield* SubscriptionRef.get(book.prismConnection)).toBe("http");
      expect(fetched).toHaveLength(2);

      state.httpDown = true;
      const reconnect = yield* Queue.take(created);
      reconnect.answer = (request) => ({
        jsonrpc: "2.0",
        id: request.id,
        error: { code: -32000, message: "Placement sync failed; try again." },
      });
      reconnect.open();
      yield* worker.sweep(yield* Queue.take(worker.triggers));
      expect(yield* SubscriptionRef.get(book.prismConnection)).toBe("offline");
      expect(book.remoteCheckedAt).toBe(0);

      reconnect.answer = (request) => ({
        jsonrpc: "2.0",
        id: request.id,
        result: codingResponse([]),
      });
      reconnect.receive({ jsonrpc: "2.0", method: "placement.update", params: codingResponse([]) });
      yield* worker.sweep(yield* Queue.take(worker.triggers));
      expect(yield* SubscriptionRef.get(book.prismConnection)).toBe("connected");
      expect(book.remoteCheckedAt).toBeGreaterThan(0);
      yield* worker.close;
    }),
  );

  it("reports delegate restart state only for app-owned local and remote delegates", () => {
    const nowMs = Date.parse("2026-11-21T18:30:00.000Z");
    const parentId = ThreadId.make("thr-parent");
    const longError = "e".repeat(300);
    const parent = liveThread({
      id: parentId,
      status: "completed",
      activeRunId: null,
      settledOverride: "settled",
      tags: ["placement:coding"],
    });
    const localDelegate = liveThread({
      id: ThreadId.make("thr-local-del"),
      status: "failed",
      activeRunId: null,
      latestRunId: RunId.make("run-del-1"),
      latestRunCompletedAt: null,
      updatedAt: DateTime.makeUnsafe("2026-11-21T18:20:00.000Z"),
      latestRunStopRequested: true,
      pendingRuntimeRequest: { requestId: "req-1" },
      pendingBackgroundTasks: [{ id: "bg-1" }],
      snoozedUntil: DateTime.makeUnsafe(nowMs + 60_000),
      lastErrorClass: "provider_error",
      lastError: longError,
      usageLimitResetAt: "2026-11-21T19:00:00.000Z",
      creationSource: "mcp",
      lineage: { parentThreadId: parentId, relationshipToParent: "subagent" },
    });
    const remoteDelegate = liveThread({
      id: ThreadId.make("thr-remote-del"),
      status: "interrupted",
      activeRunId: null,
      latestRunId: RunId.make("run-rem-1"),
      latestRunCompletedAt: DateTime.makeUnsafe("2026-11-21T18:25:00.000Z"),
      creationSource: "server",
      delegatedFrom: { environmentId: "env-a", threadId: "parent-a", taskId: "task-a" },
      lineage: { parentThreadId: null, relationshipToParent: null },
    });
    const nativeSubagent = liveThread({
      id: ThreadId.make("thr-native-sub"),
      status: "failed",
      activeRunId: null,
      creationSource: "provider",
      lineage: { parentThreadId: parentId, relationshipToParent: "subagent" },
    });

    const request = buildPrismSyncRequest({
      environmentId: "test",
      providers: [provider],
      sources: [],
      settings,
      threads: [parent, localDelegate, remoteDelegate, nativeSubagent],
      isLive: () => false,
      moves: [],
      nowMs,
    });

    const byId = new Map(request.threads.map((t) => [t.threadId, t]));
    expect(byId.get(parentId)).not.toHaveProperty("delegate");
    expect(byId.get(parentId)).not.toHaveProperty("status");
    expect(byId.get("thr-native-sub")).not.toHaveProperty("delegate");
    expect(byId.get("thr-local-del")).toMatchObject({
      delegate: true,
      status: "failed",
      latestRunId: "run-del-1",
      latestRunCompletedAt: "2026-11-21T18:20:00.000Z",
      stopRequested: true,
      waitingForOwner: true,
      settled: true,
      snoozed: true,
      pendingBackgroundWork: true,
      lastErrorClass: "provider_error",
      lastError: "e".repeat(240),
      usageLimitResetAt: "2026-11-21T19:00:00.000Z",
    });
    expect(byId.get("thr-remote-del")).toMatchObject({
      delegate: true,
      status: "interrupted",
      latestRunId: "run-rem-1",
      latestRunCompletedAt: "2026-11-21T18:25:00.000Z",
    });
    expect(byId.get("thr-remote-del")).not.toHaveProperty("settled");
    expect(byId.get("thr-remote-del")).not.toHaveProperty("stopRequested");
  });

  it.effect("decodes Prism moves both with and without restart kind and prompt", () =>
    Effect.gen(function* () {
      const decoded = yield* decodePrismStreamResponse({
        v: 1,
        checkedAt: "2026-11-21T18:20:00Z",
        profiles: [],
        moves: [
          davidToOne,
          {
            id: "mac:thr-del:run-1:restart:1",
            threadId: "thr-del",
            kind: "restart",
            from: claude("claude-david/claude-opus-5-5"),
            to: claude("claude-david/claude-opus-5-5"),
            reason: "Restarting delegate after provider error (attempt 1/3).",
            prompt: "Continue where you left off. Previous attempt failed.",
          },
        ],
      });
      expect(decoded.moves?.[0]?.kind).toBeUndefined();
      expect(decoded.moves?.[0]?.prompt).toBeUndefined();
      expect(decoded.moves?.[1]?.kind).toBe("restart");
      expect(decoded.moves?.[1]?.prompt).toBe(
        "Continue where you left off. Previous attempt failed.",
      );
    }),
  );

  it.effect("executes Prism delegate restarts on same and alternate accounts and acks once", () =>
    Effect.gen(function* () {
      const parentId = ThreadId.make("thr-parent");
      const childId = ThreadId.make("thr-del");
      const runId = RunId.make("run-fail-1");
      const david = claude("claude-david/claude-opus-5-5");
      const one = claude("claude-1/claude-opus-5-5");
      const parentNotices: Array<unknown> = [];
      const dispatched: Array<Record<string, unknown> & { readonly type: string }> = [];
      const requests: Array<PrismSyncRequest> = [];
      let nowMs = 1_000_000;
      let activeResponse: PrismSyncResponse = {
        ...codingResponse([
          {
            id: "mac|restart|thr-del|run-fail-1|1",
            threadId: childId,
            kind: "restart",
            from: david,
            to: david,
            reason: "Restarting delegate after provider error (attempt 1/3).",
            prompt: "Prism restart prompt #1",
            expectedRunId: runId,
          },
        ]),
        capabilities: { delegateRestart: true },
        profiles: [
          {
            id: "coding",
            label: "Coding",
            entries: [
              { selection: david, enabled: true },
              { selection: one, enabled: true },
            ],
            next: david,
            ranked: [
              { selection: david, state: "ok", reason: "OK", runningThreads: 0 },
              { selection: one, state: "ok", reason: "OK", runningThreads: 0 },
            ],
          },
        ],
      };
      let childThread = liveThread({
        id: childId,
        status: "failed",
        activityRunStatus: undefined,
        activeRunId: null,
        latestRunId: runId,
        latestRunCompletedAt: DateTime.makeUnsafe(nowMs - 90_000),
        lastErrorClass: "provider_error",
        creationSource: "mcp",
        lineage: { parentThreadId: parentId, relationshipToParent: "subagent" },
      });

      const layer = Layer.mergeAll(
        ServerSettingsService.layerTest({
          placementSource: { url: "https://prism.example.test", tokenFile: "/t", enabled: true },
        }),
        Layer.succeed(ProviderRegistry.ProviderRegistry, {
          getProviders: Effect.succeed([provider]),
        } as unknown as ProviderRegistry.ProviderRegistry["Service"]),
        Layer.succeed(UsageLimitSources.UsageLimitSources, {
          current: Effect.succeed([]),
        } as unknown as UsageLimitSources.UsageLimitSources["Service"]),
        Layer.succeed(ProjectionStore.ProjectionStoreV2, {
          getShellSnapshot: () => Effect.sync(() => ({ threads: [childThread] })),
          getThreadRecords: () =>
            Effect.succeed({
              thread: { archivedAt: null, deletedAt: null, settledOverride: null },
              subagents: [
                {
                  id: "sub-1",
                  origin: "app_owned",
                  childThreadId: childId,
                  status: "failed",
                },
              ],
              runs: [],
              messages: [],
            }),
        } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
        Layer.succeed(ThreadManagement.ThreadManagementService, {
          dispatch: (cmd: Record<string, unknown> & { readonly type: string }) => {
            dispatched.push(cmd);
            return Effect.void;
          },
        } as unknown as ThreadManagement.ThreadManagementService["Service"]),
        Layer.succeed(Orchestrator.OrchestratorV2, {
          dispatch: (cmd: unknown) => {
            parentNotices.push(cmd);
            return Effect.void;
          },
        } as unknown as Orchestrator.OrchestratorV2["Service"]),
        Layer.succeed(FileSystem.FileSystem, {
          readFileString: () => Effect.succeed("token"),
        } as unknown as FileSystem.FileSystem),
      );

      const sweep = yield* makePlacementSweep({
        prismStream: false,
        nowMs: () => nowMs,
        fetchImpl: async (_url, init) => {
          requests.push(JSON.parse(String(init?.body)) as PrismSyncRequest);
          return new Response(JSON.stringify(activeResponse), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      }).pipe(Effect.provide(layer), Effect.provideService(PlacementBookRef, makePlacementBook()));

      // Same-account restart: uses Prism's prompt, no parent move notice.
      yield* sweep();
      expect(dispatched).toHaveLength(1);
      expect(dispatched[0]).toMatchObject({
        type: "message.dispatch",
        threadId: childId,
        modelSelection: david,
        text: "Prism restart prompt #1",
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "server",
      });
      expect(parentNotices).toHaveLength(0);

      // A duplicate restart for the SAME failed run (even with a different instruction ID)
      // must be refused and acked failed rather than dispatched twice.
      nowMs += 31_000;
      activeResponse = {
        ...activeResponse,
        moves: [
          activeResponse.moves![0]!,
          {
            id: "mac|restart|thr-del|run-fail-1|2",
            threadId: childId,
            kind: "restart",
            from: david,
            to: one,
            reason: "Duplicate restart for already-restarted run-fail-1.",
            prompt: "Should not dispatch",
            expectedRunId: runId,
          },
        ],
      };
      yield* sweep();
      expect(requests[1]?.moves).toEqual([
        { id: "mac|restart|thr-del|run-fail-1|1", state: "continued" },
      ]);
      expect(dispatched).toHaveLength(1);
      expect(parentNotices).toHaveLength(0);

      // After a new failed run arrives, a cross-account restart with matching expectedRunId
      // dispatches on the alternate account and notifies the parent.
      const run2Id = RunId.make("run-fail-2");
      childThread = liveThread({
        ...childThread,
        latestRunId: run2Id,
        latestRunCompletedAt: DateTime.makeUnsafe(nowMs),
        lastErrorClass: "usage_limit",
      });
      nowMs += 31_000;
      activeResponse = {
        ...activeResponse,
        moves: [
          {
            id: "mac|restart|thr-del|run-fail-2|1",
            threadId: childId,
            kind: "restart",
            from: david,
            to: one,
            reason: "Restarting delegate on claude-1 after usage limit (attempt 2/3).",
            prompt: "Prism failover restart prompt #2",
            expectedRunId: run2Id,
          },
        ],
      };
      yield* sweep();
      expect(requests[2]?.moves).toEqual([
        {
          id: "mac|restart|thr-del|run-fail-1|2",
          state: "failed",
          detail: "this failed run was already restarted",
        },
      ]);
      expect(dispatched).toHaveLength(2);
      expect(dispatched[1]).toMatchObject({
        type: "message.dispatch",
        threadId: childId,
        expectedLatestRunId: run2Id,
        modelSelection: one,
        text: "Prism failover restart prompt #2",
        dispatchMode: { type: "start_immediately" },
      });
      expect(parentNotices).toHaveLength(1);
    }),
  );

  it.effect.each([
    {
      name: "run was stopped by a user",
      threadOverrides: { latestRunStopRequested: true },
      parentRecord: { archivedAt: null, deletedAt: null, settledOverride: null, cancelled: false },
      acceptsNewWork: true,
      targetInProfile: true,
      expectedRunId: "run-fail-1",
      flipRunningOnReread: false,
    },
    {
      name: "waiting on owner input",
      threadOverrides: { pendingRuntimeRequest: { requestId: "req-1" } },
      parentRecord: { archivedAt: null, deletedAt: null, settledOverride: null, cancelled: false },
      acceptsNewWork: true,
      targetInProfile: true,
      expectedRunId: "run-fail-1",
      flipRunningOnReread: false,
    },
    {
      name: "delegate is settled",
      threadOverrides: { settledOverride: "settled" },
      parentRecord: { archivedAt: null, deletedAt: null, settledOverride: null, cancelled: false },
      acceptsNewWork: true,
      targetInProfile: true,
      expectedRunId: "run-fail-1",
      flipRunningOnReread: false,
    },
    {
      name: "parent thread is archived",
      threadOverrides: {},
      parentRecord: {
        archivedAt: DateTime.makeUnsafe("2026-11-21T18:00:00.000Z"),
        deletedAt: null,
        settledOverride: null,
        cancelled: false,
      },
      acceptsNewWork: true,
      targetInProfile: true,
      expectedRunId: "run-fail-1",
      flipRunningOnReread: false,
    },
    {
      name: "delegated task was cancelled on parent",
      threadOverrides: {},
      parentRecord: { archivedAt: null, deletedAt: null, settledOverride: null, cancelled: true },
      acceptsNewWork: true,
      targetInProfile: true,
      expectedRunId: "run-fail-1",
      flipRunningOnReread: false,
    },
    {
      name: "parent lookup fails (fail closed)",
      threadOverrides: {},
      parentRecord: null,
      acceptsNewWork: true,
      targetInProfile: true,
      expectedRunId: "run-fail-1",
      flipRunningOnReread: false,
    },
    {
      name: "same-account destination no longer accepts new work",
      threadOverrides: {},
      parentRecord: { archivedAt: null, deletedAt: null, settledOverride: null, cancelled: false },
      acceptsNewWork: false,
      targetInProfile: true,
      expectedRunId: "run-fail-1",
      flipRunningOnReread: false,
    },
    {
      name: "destination model is missing from the current profile (fail closed)",
      threadOverrides: {},
      parentRecord: { archivedAt: null, deletedAt: null, settledOverride: null, cancelled: false },
      acceptsNewWork: true,
      targetInProfile: false,
      expectedRunId: "run-fail-1",
      flipRunningOnReread: false,
    },
    {
      name: "expectedRunId is missing on the restart instruction",
      threadOverrides: {},
      parentRecord: { archivedAt: null, deletedAt: null, settledOverride: null, cancelled: false },
      acceptsNewWork: true,
      targetInProfile: true,
      expectedRunId: undefined,
      flipRunningOnReread: false,
    },
    {
      name: "expectedRunId does not match the live thread's latestRunId",
      threadOverrides: {},
      parentRecord: { archivedAt: null, deletedAt: null, settledOverride: null, cancelled: false },
      acceptsNewWork: true,
      targetInProfile: true,
      expectedRunId: "run-stale-0",
      flipRunningOnReread: false,
    },
    {
      name: "live thread started running before dispatch re-read",
      threadOverrides: {},
      parentRecord: { archivedAt: null, deletedAt: null, settledOverride: null, cancelled: false },
      acceptsNewWork: true,
      targetInProfile: true,
      expectedRunId: "run-fail-1",
      flipRunningOnReread: true,
    },
  ])(
    "refuses a stale Prism delegate restart and acks failed when $name",
    ({
      threadOverrides,
      parentRecord,
      acceptsNewWork,
      targetInProfile,
      expectedRunId,
      flipRunningOnReread,
    }) =>
      Effect.gen(function* () {
        const parentId = ThreadId.make("thr-parent");
        const childId = ThreadId.make("thr-del");
        const runId = RunId.make("run-fail-1");
        const david = claude("claude-david/claude-opus-5-5");
        const one = claude("claude-1/claude-opus-5-5");
        const dispatched: Array<unknown> = [];
        const requests: Array<PrismSyncRequest> = [];
        let nowMs = 1_000_000;
        let snapshotCalls = 0;
        const childThread = liveThread({
          id: childId,
          status: "failed",
          activityRunStatus: undefined,
          activeRunId: null,
          latestRunId: runId,
          latestRunCompletedAt: DateTime.makeUnsafe(nowMs - 90_000),
          lastErrorClass: "provider_error",
          creationSource: "mcp",
          lineage: { parentThreadId: parentId, relationshipToParent: "subagent" },
          ...threadOverrides,
        });
        const response: PrismSyncResponse = {
          v: 1,
          checkedAt: "2026-11-21T18:20:00Z",
          capabilities: { delegateRestart: true },
          profiles: [
            {
              id: "coding",
              label: "Coding",
              entries: [{ selection: david, enabled: true }],
              next: acceptsNewWork ? david : null,
              ranked: [
                {
                  selection: david,
                  state: "ok",
                  reason: "Near limit",
                  runningThreads: 0,
                  acceptsNewWork,
                },
              ],
            },
          ],
          moves: [
            {
              id: "mac|restart|thr-del|run-fail-1|1",
              threadId: childId,
              kind: "restart",
              from: david,
              to: targetInProfile ? david : one,
              reason: "Restarting delegate.",
              prompt: "Continue where you left off.",
              ...(expectedRunId === undefined ? {} : { expectedRunId }),
            },
          ],
        };
        const layer = Layer.mergeAll(
          ServerSettingsService.layerTest({
            placementSource: { url: "https://prism.example.test", tokenFile: "/t", enabled: true },
          }),
          Layer.succeed(ProviderRegistry.ProviderRegistry, {
            getProviders: Effect.succeed([provider]),
          } as unknown as ProviderRegistry.ProviderRegistry["Service"]),
          Layer.succeed(UsageLimitSources.UsageLimitSources, {
            current: Effect.succeed([]),
          } as unknown as UsageLimitSources.UsageLimitSources["Service"]),
          Layer.succeed(ProjectionStore.ProjectionStoreV2, {
            getShellSnapshot: () =>
              Effect.sync(() => {
                snapshotCalls += 1;
                if (flipRunningOnReread && snapshotCalls === 2) {
                  return {
                    threads: [
                      liveThread({
                        ...childThread,
                        status: "running",
                        activityRunStatus: "running",
                        activeRunId: RunId.make("run-manual-2"),
                        latestRunId: RunId.make("run-manual-2"),
                      }),
                    ],
                  };
                }
                return { threads: [childThread] };
              }),
            getThreadRecords: () =>
              parentRecord === null
                ? Effect.fail({ _tag: "ParentLookupError" } as const)
                : Effect.succeed({
                    thread: {
                      archivedAt: parentRecord.archivedAt,
                      deletedAt: parentRecord.deletedAt,
                      settledOverride: parentRecord.settledOverride,
                    },
                    subagents: [
                      {
                        id: "sub-1",
                        origin: "app_owned",
                        childThreadId: childId,
                        ...(parentRecord.cancelled ? { cancelledRunId: runId } : {}),
                      },
                    ],
                    runs: [],
                    messages: [],
                  }),
          } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
          Layer.succeed(ThreadManagement.ThreadManagementService, {
            dispatch: (cmd: unknown) => {
              dispatched.push(cmd);
              return Effect.void;
            },
          } as unknown as ThreadManagement.ThreadManagementService["Service"]),
          Layer.succeed(Orchestrator.OrchestratorV2, {
            dispatch: () => Effect.void,
          } as unknown as Orchestrator.OrchestratorV2["Service"]),
          Layer.succeed(FileSystem.FileSystem, {
            readFileString: () => Effect.succeed("token"),
          } as unknown as FileSystem.FileSystem),
        );
        const sweep = yield* makePlacementSweep({
          prismStream: false,
          nowMs: () => nowMs,
          fetchImpl: async (_url, init) => {
            requests.push(JSON.parse(String(init?.body)) as PrismSyncRequest);
            return new Response(JSON.stringify(response), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          },
        }).pipe(
          Effect.provide(layer),
          Effect.provideService(PlacementBookRef, makePlacementBook()),
        );

        yield* sweep();
        expect(dispatched).toHaveLength(0);
        nowMs += 31_000;
        yield* sweep();
        expect(requests[1]?.moves).toHaveLength(1);
        expect(requests[1]?.moves?.[0]).toMatchObject({
          id: "mac|restart|thr-del|run-fail-1|1",
          state: "failed",
        });
      }),
  );

  it.effect(
    "defers usage-limit delegate recovery only when Prism advertises delegateRestart and preserves safety guards on legacy/offline paths",
    () =>
      Effect.gen(function* () {
        let nowMs = 1_000_000;
        const david = claude("claude-david/claude-opus-5-5");
        const one = claude("claude-1/claude-opus-5-5");
        const delegateThread = liveThread({
          id: ThreadId.make("thr-del-limit"),
          status: "failed",
          activityRunStatus: undefined,
          activeRunId: null,
          latestRunId: RunId.make("run-limit-1"),
          latestRunCompletedAt: DateTime.makeUnsafe(nowMs - 60_000),
          lastErrorClass: "usage_limit",
          creationSource: "mcp",
          lineage: {
            parentThreadId: ThreadId.make("thr-parent"),
            relationshipToParent: "subagent",
          },
        });
        const baseResponse: PrismSyncResponse = {
          v: 1,
          checkedAt: "2026-11-21T18:20:00Z",
          capabilities: { delegateRestart: true },
          profiles: [
            {
              id: "coding",
              label: "Coding",
              entries: [
                { selection: david, enabled: true },
                { selection: one, enabled: true },
              ],
              next: one,
              ranked: [
                { selection: david, state: "exhausted", reason: "Spent", runningThreads: 0 },
                { selection: one, state: "ok", reason: "Ready", runningThreads: 0 },
              ],
            },
          ],
          moves: [],
        };
        const { worker, dispatched, fetched, state } = yield* harness({
          thread: delegateThread,
          response: baseResponse,
          nowMs: () => nowMs,
        });

        // 1. Prism advertises delegateRestart and gives no restart yet -> defer locally.
        yield* worker.sweep();
        expect(dispatched).toHaveLength(0);

        // 2. Even if an in-flight legacy move (kind omitted) arrives while delegateRestart is true,
        //    T3 refuses it so it cannot bypass Prism restart backoff/cap.
        nowMs += 31_000;
        state.response = {
          ...baseResponse,
          moves: [
            {
              id: "legacy-move-1",
              threadId: delegateThread.id,
              from: david,
              to: one,
              reason: "Exhausted",
            },
          ],
        };
        yield* worker.sweep();
        expect(dispatched).toHaveLength(0);

        // 3. Talking to an older Prism that omits capabilities.delegateRestart keeps local
        //    usage-limit recovery working — unless a safety guard refuses (e.g. user stop).
        nowMs += 31_000;
        state.thread = liveThread({ ...delegateThread, latestRunStopRequested: true });
        state.response = {
          v: 1,
          checkedAt: "2026-11-21T18:20:00Z",
          profiles: baseResponse.profiles,
          moves: [],
        };
        yield* worker.sweep();
        expect(fetched[2]?.moves).toEqual([
          {
            id: "legacy-move-1",
            state: "failed",
            detail: "delegate restarts require a restart instruction",
          },
        ]);
        expect(dispatched).toHaveLength(0);

        // Clearing the user-stop flag allows older-Prism local failover to proceed.
        nowMs += 31_000;
        state.thread = delegateThread;
        yield* worker.sweep();
        expect(dispatched.filter((cmd) => cmd.type === "message.dispatch")).toHaveLength(1);
        expect(dispatched[0]).toMatchObject({
          modelSelection: one,
          dispatchMode: { type: "start_immediately" },
        });
      }),
  );

  it.effect(
    "refuses offline usage-limit reset resume and failover for stopped or parent-cancelled delegates",
    () =>
      Effect.gen(function* () {
        const nowMs = 1_000_000;
        const david = claude("claude-david/claude-opus-5-5");
        const one = claude("claude-1/claude-opus-5-5");
        const resetSoonThread = liveThread({
          id: ThreadId.make("thr-del-reset"),
          status: "failed",
          activityRunStatus: undefined,
          activeRunId: null,
          latestRunId: RunId.make("run-limit-reset"),
          latestRunCompletedAt: DateTime.makeUnsafe(nowMs - 10 * 60_000),
          usageLimitResetAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - 5_000)),
          lastErrorClass: "usage_limit",
          creationSource: "mcp",
          lineage: {
            parentThreadId: ThreadId.make("thr-parent"),
            relationshipToParent: "subagent",
          },
        });
        const response: PrismSyncResponse = {
          v: 1,
          checkedAt: "2026-11-21T18:20:00Z",
          profiles: [
            {
              id: "coding",
              label: "Coding",
              entries: [
                { selection: david, enabled: true },
                { selection: one, enabled: true },
              ],
              next: one,
              ranked: [
                { selection: david, state: "exhausted", reason: "Spent", runningThreads: 0 },
                { selection: one, state: "ok", reason: "Ready", runningThreads: 0 },
              ],
            },
          ],
          moves: [],
        };
        const { worker, dispatched, state } = yield* harness({
          thread: resetSoonThread,
          response,
          nowMs: () => nowMs,
          parentRecord: {
            archivedAt: null,
            deletedAt: null,
            settledOverride: null,
            cancelledRunId: RunId.make("run-limit-reset"),
          },
        });
        state.httpDown = true;
        yield* worker.sweep();
        expect(dispatched).toHaveLength(0);
      }),
  );

  it.effect(
    "fails closed on legacy usage-limit moves targeting an account missing from the current profile",
    () =>
      Effect.gen(function* () {
        let nowMs = 1_000_000;
        const david = claude("claude-david/claude-opus-5-5");
        const removed = claude("claude-removed/claude-opus-5-5");
        const thread = liveThread({
          id: ThreadId.make("thr-legacy-removed"),
          status: "failed",
          activityRunStatus: undefined,
          activeRunId: null,
          latestRunId: RunId.make("run-legacy-1"),
          latestRunCompletedAt: DateTime.makeUnsafe(nowMs - 60_000),
          lastErrorClass: "usage_limit",
        });
        const response: PrismSyncResponse = {
          v: 1,
          checkedAt: "2026-11-21T18:20:00Z",
          profiles: [
            {
              id: "coding",
              label: "Coding",
              entries: [{ selection: david, enabled: true }],
              next: null,
              ranked: [
                { selection: david, state: "exhausted", reason: "Spent", runningThreads: 0 },
              ],
            },
          ],
          moves: [
            {
              id: "legacy-removed-target-1",
              threadId: thread.id,
              from: david,
              to: removed,
              reason: "Stale target removed from profile",
            },
          ],
        };
        const { worker, dispatched, fetched, state } = yield* harness({
          thread,
          response,
          nowMs: () => nowMs,
        });

        yield* worker.sweep();
        expect(dispatched).toHaveLength(0);

        nowMs += 31_000;
        state.response = { ...response, moves: [] };
        yield* worker.sweep();
        expect(fetched[1]?.moves).toEqual([
          {
            id: "legacy-removed-target-1",
            state: "failed",
            detail: "the destination cannot take new work",
          },
        ]);
      }),
  );

  it.effect(
    "offline same-account reset resume requires the current account to remain in the profile and accept new work",
    () =>
      Effect.gen(function* () {
        let nowMs = 1_000_000;
        const david = claude("claude-david/claude-opus-5-5");
        const one = claude("claude-1/claude-opus-5-5");
        const resetThread = liveThread({
          id: ThreadId.make("thr-offline-reset"),
          status: "failed",
          activityRunStatus: undefined,
          activeRunId: null,
          latestRunId: RunId.make("run-reset-1"),
          latestRunCompletedAt: DateTime.makeUnsafe(nowMs - 10 * 60_000),
          usageLimitResetAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - 5_000)),
          lastErrorClass: "usage_limit",
        });

        // 1. Current account is disabled in the profile (and no other healthy account) -> refuse resume.
        const disabledResponse: PrismSyncResponse = {
          v: 1,
          checkedAt: "2026-11-21T18:20:00Z",
          profiles: [
            {
              id: "coding",
              label: "Coding",
              entries: [
                { selection: david, enabled: false },
                { selection: one, enabled: false },
              ],
              next: null,
              ranked: [
                { selection: david, state: "disabled", reason: "Switched off", runningThreads: 0 },
                { selection: one, state: "disabled", reason: "Switched off", runningThreads: 0 },
              ],
            },
          ],
          moves: [],
        };
        const disabledHarness = yield* harness({
          thread: resetThread,
          response: disabledResponse,
          nowMs: () => nowMs,
        });
        yield* disabledHarness.worker.sweep();
        disabledHarness.state.httpDown = true;
        nowMs += 31_000;
        yield* disabledHarness.worker.sweep();
        expect(disabledHarness.dispatched).toHaveLength(0);

        // 2. Current account is enabled and healthy after reset -> offline resume dispatches with expectedLatestRunId.
        const futureResetThread = liveThread({
          ...resetThread,
          latestRunCompletedAt: DateTime.makeUnsafe(nowMs - 5 * 60_000),
          usageLimitResetAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs + 10_000)),
        });
        const healthyResponse: PrismSyncResponse = {
          v: 1,
          checkedAt: "2026-11-21T18:20:00Z",
          profiles: [
            {
              id: "coding",
              label: "Coding",
              entries: [{ selection: david, enabled: true }],
              next: david,
              ranked: [
                { selection: david, state: "exhausted", reason: "Spent", runningThreads: 0 },
              ],
            },
          ],
          moves: [],
        };
        const healthyHarness = yield* harness({
          thread: futureResetThread,
          response: healthyResponse,
          nowMs: () => nowMs,
        });
        // Seed local settings via sync before reset (still waiting -> 0 dispatches).
        yield* healthyHarness.worker.sweep();
        expect(healthyHarness.dispatched).toHaveLength(0);

        // Now Prism goes offline and the reset time passes -> local decision marks account ok and resumes.
        healthyHarness.state.httpDown = true;
        nowMs += 35_000;
        yield* healthyHarness.worker.sweep();
        expect(healthyHarness.dispatched).toHaveLength(1);
        expect(healthyHarness.dispatched[0]).toMatchObject({
          type: "message.dispatch",
          threadId: futureResetThread.id,
          expectedLatestRunId: RunId.make("run-reset-1"),
          modelSelection: david,
        });
      }),
  );

  it.effect(
    "settleQueuedMoves fails closed and acks failed when the saved destination is removed or unavailable",
    () =>
      Effect.gen(function* () {
        let nowMs = 1_000_000;
        const david = claude("claude-david/claude-opus-5-5");
        const { worker, dispatched, fetched, state } = yield* harness({
          thread: liveThread({}),
          response: codingResponse([davidToOne]),
          nowMs: () => nowMs,
        });
        yield* worker.sweep();
        expect(dispatched.map((cmd) => cmd.type)).toEqual([
          "message.dispatch",
          "message.dispatch",
          "run.interrupt",
        ]);

        // Before the queued move settles, the destination (`claude-1`) is removed from the profile
        // and the active run fails on a usage limit.
        nowMs += 31_000;
        state.thread = liveThread({
          status: "failed",
          activityRunStatus: undefined,
          activeRunId: null,
          lastErrorClass: "usage_limit",
          latestRunCompletedAt: DateTime.makeUnsafe(nowMs - 1_000),
        });
        state.response = {
          v: 1,
          checkedAt: "2026-11-21T18:21:00Z",
          profiles: [
            {
              id: "coding",
              label: "Coding",
              entries: [{ selection: david, enabled: true }],
              next: null,
              ranked: [
                { selection: david, state: "exhausted", reason: "Spent", runningThreads: 0 },
              ],
            },
          ],
          moves: [],
        };
        yield* worker.sweep();
        const after = dispatched.slice(3);
        expect(after.map((cmd) => cmd.type)).toEqual(["queued-run.cancel", "queued-run.cancel"]);
        expect(after.some((cmd) => cmd.type === "message.dispatch")).toBe(false);

        // Next sync reports the failed ack for the settled move.
        nowMs += 31_000;
        yield* worker.sweep();
        expect(fetched.at(-1)?.moves).toEqual([
          {
            id: davidToOne.id,
            state: "failed",
            detail: "the destination cannot take new work",
          },
        ]);
      }),
  );
});
