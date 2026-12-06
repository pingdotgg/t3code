import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  BOT_PLATFORM_WS_METHODS,
  BotId,
  BotMemoryFactId,
  BotMcpConnectionId,
  BotSectionId,
  BotSignInCardId,
  CLIENT_GUARDED_RPC_SCOPES,
  EnvironmentId,
  ThreadId,
  type AuthEnvironmentScope,
  type AuthSessionState,
  type BotMemoryFact,
  type BotMcpConnection,
  type BotPlatformPushEvent,
  type BotProfile,
  type BotSection,
  type BotSignInCard,
  type ClientGuardedRpcTag,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { vi } from "vite-plus/test";

import { AVAILABLE_CONNECTION_STATE, BearerConnectionTarget } from "../connection/model.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import type { RpcSession } from "../rpc/session.ts";
import {
  buildBotConnectionRows,
  buildBotRosterView,
  createBotPlatformEnvironmentAtoms,
  deriveBotAvatarMonogram,
  describeSignInCardWindow,
  filterBotMemoryFacts,
  selectLiveBotSignInCards,
} from "./botPlatform.ts";

vi.mock("./session.ts", () => ({
  createEnvironmentSessionAtoms: () => ({ sessionStateAtom: sessions }),
}));

const sessions = Atom.family((_id: EnvironmentId) =>
  Atom.make<AsyncResult.AsyncResult<AuthSessionState, string>>(AsyncResult.initial()),
);

const env = EnvironmentId.make("bot-platform-test");
const otherEnv = EnvironmentId.make("bot-platform-other");
const iso = "2026-01-01T00:00:00.000Z";

type TestBot = BotProfile & { readonly sortOrder?: number };
type TestSection = BotSection & { readonly collapsed?: boolean };

const makeBot = (id: string, overrides: Partial<TestBot> = {}): TestBot => ({
  id: BotId.make(id),
  name: id,
  description: "",
  instructions: "",
  avatar: { shape: "circle", coverColor: "blue", faceColor: "white" },
  modelSelection: null,
  workspacePath: `/bots/${id}`,
  sectionId: null,
  isPrimary: false,
  pinnedAt: null,
  hidden: false,
  unread: false,
  createdAt: iso,
  updatedAt: iso,
  deletedAt: null,
  ...overrides,
});

const makeSection = (
  id: string,
  name: string,
  sortOrder: number,
  overrides: Partial<TestSection> = {},
): TestSection => ({
  id: BotSectionId.make(id),
  name,
  sortOrder,
  createdAt: iso,
  ...overrides,
});

const makeMemoryFact = (id: string, overrides: Partial<BotMemoryFact> = {}): BotMemoryFact => ({
  id: BotMemoryFactId.make(id),
  botId: null,
  projectId: null,
  kind: "profile",
  scope: "shared",
  tier: "essential",
  state: "active",
  author: "user",
  via: "app",
  text: id,
  userLocked: false,
  expiresAt: null,
  createdAt: iso,
  updatedAt: iso,
  forgottenAt: null,
  ...overrides,
});

const makeConnection = (
  id: string,
  overrides: Partial<BotMcpConnection> = {},
): BotMcpConnection => ({
  id: BotMcpConnectionId.make(id),
  serviceKey: id,
  name: id,
  serverUrl: `https://${id}.example.test/mcp`,
  state: "connected",
  tools: [],
  createdAt: iso,
  updatedAt: iso,
  lastConnectedAt: iso,
  lastError: null,
  ...overrides,
});

const makeSignInCard = (overrides: Partial<BotSignInCard> = {}): BotSignInCard => ({
  id: BotSignInCardId.make("card"),
  connectionId: BotMcpConnectionId.make("connection"),
  botId: null,
  threadId: null,
  serviceName: "service",
  providerDomain: "example.test",
  state: "waiting",
  createdAt: iso,
  expiresAt: "2026-01-01T00:01:00.000Z",
  completedAt: null,
  error: null,
  ...overrides,
});

const grant = (scopes: ReadonlyArray<AuthEnvironmentScope>): AuthSessionState => ({
  authenticated: true,
  auth: {
    policy: "remote-reachable",
    bootstrapMethods: [],
    sessionMethods: [],
    sessionCookieName: "test",
  },
  scopes: [...scopes],
  permissions: [...scopes],
});

const unconnectedRuntime = Atom.runtime(
  Layer.succeed(EnvironmentRegistry, {
    run: (_id: EnvironmentId, effect: Effect.Effect<unknown>) => effect,
  } as unknown as EnvironmentRegistry["Service"]),
);

describe("bot platform roster view model", () => {
  it("excludes soft-deleted bots and orders pinned, sectioned, and ungrouped bots", () => {
    const zeta = makeSection("zeta", "Zeta", 2);
    const alpha = makeSection("alpha", "Alpha", 1, { collapsed: true });
    const deleted = makeBot("deleted", { deletedAt: iso, pinnedAt: iso });
    const pinnedLate = makeBot("pinned-late", { pinnedAt: iso, sortOrder: 2 });
    const pinnedEarly = makeBot("pinned-early", { pinnedAt: iso, sortOrder: 1 });
    const alphaZ = makeBot("alpha-z", { sectionId: alpha.id, sortOrder: 2 });
    const alphaA = makeBot("alpha-a", { sectionId: alpha.id, sortOrder: 1 });
    const alphaPrimary = makeBot("alpha-primary", {
      sectionId: alpha.id,
      sortOrder: 1,
      isPrimary: true,
    });
    const missingSection = makeBot("missing-section", { sectionId: BotSectionId.make("missing") });
    const unsectioned = makeBot("unsectioned");

    const view = buildBotRosterView({
      bots: [
        deleted,
        pinnedLate,
        pinnedEarly,
        alphaZ,
        alphaA,
        alphaPrimary,
        missingSection,
        unsectioned,
      ],
      sections: [zeta, alpha],
    });

    expect(view.pinnedBots.map((bot) => bot.id)).toEqual(["pinned-early", "pinned-late"]);
    expect(view.groupedSections.map(({ section }) => section.id)).toEqual(["alpha", "zeta"]);
    expect(view.groupedSections[0]?.section.collapsed).toBe(true);
    expect(view.groupedSections[0]?.bots.map((bot) => bot.id)).toEqual([
      "alpha-primary",
      "alpha-a",
      "alpha-z",
    ]);
    expect(view.ungroupedBots.map((bot) => bot.id)).toEqual(["missing-section", "unsectioned"]);
    expect(view.pinnedBots.some((bot) => bot.id === deleted.id)).toBe(false);
  });
});

describe("deriveBotAvatarMonogram", () => {
  it.each([
    ["lilos", "LI"],
    ["Lil Bot", "LB"],
    ["LilBot", "LB"],
    ["work_lilos", "WL"],
    ["  theo’s bot  ", "TB"],
    ["🤖", "?"],
    ["   ", "?"],
  ])("derives %s as %s", (name, expected) => {
    expect(deriveBotAvatarMonogram(name)).toBe(expected);
  });
});

describe("filterBotMemoryFacts", () => {
  const botId = BotId.make("bot-a");
  const facts = [
    makeMemoryFact("active-typescript", {
      botId,
      text: "Loves TypeScript",
      scope: "bot",
      kind: "profile",
      tier: "essential",
    }),
    makeMemoryFact("active-react", {
      botId,
      text: "Uses React",
      scope: "bot",
      kind: "journal",
      tier: "essential",
    }),
    makeMemoryFact("paused-pnpm", {
      botId,
      state: "paused",
      text: "Prefers pnpm",
      scope: "bot",
    }),
    makeMemoryFact("forgotten-python", {
      botId,
      state: "forgotten",
      text: "Writes Python",
      scope: "shared",
      tier: "searchable",
    }),
  ];

  it("filters dimensions and search text while counting states before the status filter", () => {
    const result = filterBotMemoryFacts(facts, { botId, status: "active" });
    expect(result.facts.map((fact) => fact.id)).toEqual(["active-typescript", "active-react"]);
    expect(result.counts).toEqual({ active: 2, paused: 1, forgotten: 1 });
  });

  it("applies scope, kind, tier, and case-insensitive search together", () => {
    const result = filterBotMemoryFacts(facts, {
      scope: "bot",
      kind: "profile",
      tier: "essential",
      query: "typescript",
    });
    expect(result.facts.map((fact) => fact.id)).toEqual(["active-typescript"]);
    expect(result.counts).toEqual({ active: 1, paused: 0, forgotten: 0 });
  });
});

describe("buildBotConnectionRows", () => {
  it("merges catalog rows with the selected bot's switches", () => {
    const botId = BotId.make("bot-a");
    const otherBotId = BotId.make("bot-b");
    const connected = makeConnection("connected");
    const needsSignIn = makeConnection("needs-sign-in", { state: "needs_sign_in" });
    const expired = makeConnection("expired", { state: "sign_in_expired" });
    const rows = buildBotConnectionRows({
      connections: [connected, needsSignIn, expired],
      switches: [
        { botId, connectionId: connected.id, enabled: true },
        { botId, connectionId: expired.id, enabled: false },
        { botId: otherBotId, connectionId: needsSignIn.id, enabled: true },
      ],
      botId,
    });

    expect(rows).toEqual([
      { connection: connected, enabled: true, needsSignIn: false, expired: false },
      { connection: needsSignIn, enabled: false, needsSignIn: true, expired: false },
      { connection: expired, enabled: false, needsSignIn: false, expired: true },
    ]);
  });
});

describe("describeSignInCardWindow", () => {
  it("describes actionable, live, terminal, and expired windows", () => {
    const nowMs = Date.parse("2026-01-01T00:00:00.500Z");
    expect(describeSignInCardWindow(makeSignInCard(), nowMs)).toEqual({
      actionable: true,
      remainingSeconds: 60,
      expired: false,
    });
    expect(describeSignInCardWindow(makeSignInCard({ state: "connected" }), nowMs)).toEqual({
      actionable: false,
      remainingSeconds: 60,
      expired: false,
    });
    expect(
      describeSignInCardWindow(makeSignInCard(), Date.parse("2026-01-01T00:01:00.000Z")),
    ).toEqual({ actionable: false, remainingSeconds: 0, expired: true });
    expect(
      describeSignInCardWindow(
        makeSignInCard({ state: "expired", expiresAt: "2026-01-01T00:02:00.000Z" }),
        nowMs,
      ),
    ).toEqual({ actionable: false, remainingSeconds: 120, expired: true });
  });
});

describe("selectLiveBotSignInCards", () => {
  it("keeps this thread's and threadless waiting cards, newest per service", () => {
    const threadId = ThreadId.make("thread-a");
    const card = (id: string, overrides: Partial<BotSignInCard>) =>
      makeSignInCard({ id: BotSignInCardId.make(id), ...overrides });
    const notion = BotMcpConnectionId.make("notion");
    const linear = BotMcpConnectionId.make("linear");
    const slack = BotMcpConnectionId.make("slack");
    const newestNotion = card("notion-new", { connectionId: notion, threadId });
    const threadlessLinear = card("linear", { connectionId: linear });
    const cards = [
      newestNotion,
      card("other-thread", { connectionId: slack, threadId: ThreadId.make("thread-b") }),
      card("slack-done", { connectionId: slack, state: "connected" }),
      card("notion-old", { connectionId: notion }),
      threadlessLinear,
    ];
    expect(selectLiveBotSignInCards(cards, threadId)).toEqual([newestNotion, threadlessLinear]);
  });
});

describe("createBotPlatformEnvironmentAtoms", () => {
  const expectCommandScopes = (
    command: { readonly requiredScopes: (input?: unknown) => readonly AuthEnvironmentScope[] },
    method: ClientGuardedRpcTag,
    scope: AuthEnvironmentScope,
  ) => {
    expect(command.requiredScopes()).toEqual([scope]);
    expect(command.requiredScopes()).toEqual([CLIENT_GUARDED_RPC_SCOPES[method]]);
  };

  it("preserves operate and manage permission scopes on every mutation command", () => {
    const atoms = createBotPlatformEnvironmentAtoms(unconnectedRuntime);
    const operateCommands = [
      [atoms.botsCreate, BOT_PLATFORM_WS_METHODS.botsCreate],
      [atoms.botsUpdate, BOT_PLATFORM_WS_METHODS.botsUpdate],
      [atoms.botsDelete, BOT_PLATFORM_WS_METHODS.botsDelete],
      [atoms.botsSetRosterPrefs, BOT_PLATFORM_WS_METHODS.botsSetRosterPrefs],
      [atoms.botsSetPrimary, BOT_PLATFORM_WS_METHODS.botsSetPrimary],
      [atoms.sectionsCreate, BOT_PLATFORM_WS_METHODS.sectionsCreate],
      [atoms.sectionsUpdate, BOT_PLATFORM_WS_METHODS.sectionsUpdate],
      [atoms.sectionsDelete, BOT_PLATFORM_WS_METHODS.sectionsDelete],
      [atoms.projectBindingsSet, BOT_PLATFORM_WS_METHODS.projectBindingsSet],
      [atoms.sessionsStartNewSession, BOT_PLATFORM_WS_METHODS.sessionsStartNewSession],
      [atoms.memoryCreate, BOT_PLATFORM_WS_METHODS.memoryCreate],
      [atoms.memoryUpdate, BOT_PLATFORM_WS_METHODS.memoryUpdate],
      [atoms.memoryPause, BOT_PLATFORM_WS_METHODS.memoryPause],
      [atoms.memoryRestore, BOT_PLATFORM_WS_METHODS.memoryRestore],
      [atoms.memoryForget, BOT_PLATFORM_WS_METHODS.memoryForget],
      [atoms.memorySetReviewSettings, BOT_PLATFORM_WS_METHODS.memorySetReviewSettings],
      [atoms.botsMarkRead, BOT_PLATFORM_WS_METHODS.botsMarkRead],
      [atoms.stateSet, BOT_PLATFORM_WS_METHODS.stateSet],
      [atoms.stateDelete, BOT_PLATFORM_WS_METHODS.stateDelete],
      [atoms.decisionsResolve, BOT_PLATFORM_WS_METHODS.decisionsResolve],
      [atoms.triggersCreate, BOT_PLATFORM_WS_METHODS.triggersCreate],
      [atoms.triggersUpdate, BOT_PLATFORM_WS_METHODS.triggersUpdate],
      [atoms.triggersDelete, BOT_PLATFORM_WS_METHODS.triggersDelete],
      [atoms.triggersRunNow, BOT_PLATFORM_WS_METHODS.triggersRunNow],
      [atoms.usageRecord, BOT_PLATFORM_WS_METHODS.usageRecord],
    ] as const;
    const settingsCommands = [
      [atoms.autonomySetPolicy, BOT_PLATFORM_WS_METHODS.autonomySetPolicy],
    ] as const;
    const manageCommands = [
      [atoms.connectionsAdd, BOT_PLATFORM_WS_METHODS.connectionsAdd],
      [atoms.connectionsRefresh, BOT_PLATFORM_WS_METHODS.connectionsRefresh],
      [atoms.connectionsRemove, BOT_PLATFORM_WS_METHODS.connectionsRemove],
      [atoms.connectionsSetBotSwitch, BOT_PLATFORM_WS_METHODS.connectionsSetBotSwitch],
      [atoms.signInStart, BOT_PLATFORM_WS_METHODS.signInStart],
      [atoms.signInOpen, BOT_PLATFORM_WS_METHODS.signInOpen],
      [atoms.signInFinish, BOT_PLATFORM_WS_METHODS.signInFinish],
      [atoms.signInCancel, BOT_PLATFORM_WS_METHODS.signInCancel],
      [atoms.signInRestart, BOT_PLATFORM_WS_METHODS.signInRestart],
    ] as const;
    for (const [command, method] of operateCommands) {
      expectCommandScopes(command, method, AuthOrchestrationOperateScope);
    }
    for (const [command, method] of manageCommands) {
      expectCommandScopes(command, method, AuthProvidersManageScope);
    }
    for (const [command, method] of settingsCommands) {
      expectCommandScopes(command, method, AuthSettingsWriteScope);
    }
    expect(typeof atoms.botsCreate.permissionAtom).toBe("function");
    expect(typeof atoms.connectionsAdd.permissionAtom).toBe("function");
  });

  it.effect("refreshes only the changed topic from push events and local command success", () =>
    Effect.gen(function* () {
      interface BotsListPage {
        readonly bots: ReadonlyArray<BotProfile>;
      }
      interface MemoryListPage {
        readonly facts: ReadonlyArray<BotMemoryFact>;
        readonly nextCursor: string | null;
      }
      let botRows: ReadonlyArray<BotProfile> = [];
      let memoryRows: ReadonlyArray<BotMemoryFact> = [];
      let botsListCalls = 0;
      let memoryListCalls = 0;
      const pushEvents = yield* Queue.unbounded<BotPlatformPushEvent>();
      const memoryFact = makeMemoryFact("memory-fact", { botId: BotId.make("bot-a") });
      const client = {
        [BOT_PLATFORM_WS_METHODS.botsList]: vi.fn(() =>
          Effect.sync((): BotsListPage => {
            botsListCalls += 1;
            return { bots: botRows };
          }),
        ),
        [BOT_PLATFORM_WS_METHODS.memoryList]: vi.fn(() =>
          Effect.sync((): MemoryListPage => {
            memoryListCalls += 1;
            return { facts: memoryRows, nextCursor: null };
          }),
        ),
        [BOT_PLATFORM_WS_METHODS.memoryPause]: vi.fn(() =>
          Effect.succeed({ fact: { ...memoryFact, state: "paused" as const } }),
        ),
        [BOT_PLATFORM_WS_METHODS.subscribe]: vi.fn(() => Stream.fromQueue(pushEvents)),
      };
      const supervisor = {
        target: new BearerConnectionTarget({
          environmentId: env,
          label: "Test",
          connectionId: "test",
        }),
        session: yield* SubscriptionRef.make(Option.some({ client } as unknown as RpcSession)),
        state: yield* SubscriptionRef.make({
          ...AVAILABLE_CONNECTION_STATE,
          phase: "connected" as const,
        }),
      } as EnvironmentSupervisor["Service"];
      const runtime = Atom.runtime(
        Layer.succeed(EnvironmentRegistry, {
          run: (id: EnvironmentId, effect: Effect.Effect<unknown>) => {
            expect(id).toBe(env);
            return Effect.provideService(effect, EnvironmentSupervisor, supervisor);
          },
          runStream: (id: EnvironmentId, stream: Stream.Stream<unknown>) => {
            expect(id).toBe(env);
            return Stream.provideService(stream, EnvironmentSupervisor, supervisor);
          },
          followStream: (id: EnvironmentId, stream: Stream.Stream<unknown>) => {
            expect(id).toBe(env);
            return Stream.provideService(stream, EnvironmentSupervisor, supervisor);
          },
        } as unknown as EnvironmentRegistry["Service"]),
      );
      const atoms = createBotPlatformEnvironmentAtoms(runtime);
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      registry.mount(sessions(env));
      registry.mount(sessions(otherEnv));
      registry.set(
        sessions(env),
        AsyncResult.success(
          grant([
            AuthOrchestrationReadScope,
            AuthOrchestrationOperateScope,
            AuthProvidersManageScope,
          ]),
        ),
      );
      registry.set(sessions(otherEnv), AsyncResult.success(grant([])));
      const botsList = atoms.botsList({ environmentId: env, input: {} });
      const memoryList = atoms.memoryList({ environmentId: env, input: {} });
      registry.mount(botsList);
      registry.mount(memoryList);
      // Subscription queues drain every settled page in order, so each phase of the
      // test waits on exactly the refresh it triggered without sleeps or polling.
      const botsViews = yield* Queue.unbounded<BotsListPage>();
      const memoryViews = yield* Queue.unbounded<MemoryListPage>();
      registry.subscribe(botsList, (result) => {
        if (AsyncResult.isSuccess(result) && !result.waiting) {
          Queue.offerUnsafe(botsViews, result.value as BotsListPage);
        }
      });
      registry.subscribe(memoryList, (result) => {
        if (AsyncResult.isSuccess(result) && !result.waiting) {
          Queue.offerUnsafe(memoryViews, result.value as MemoryListPage);
        }
      });

      expect(yield* Queue.take(botsViews)).toEqual({ bots: [] });
      expect(yield* Queue.take(memoryViews)).toEqual({ facts: [], nextCursor: null });

      const memoryListCallsBeforeBotPush = memoryListCalls;
      const pushedBot = makeBot("pushed-bot");
      botRows = [pushedBot];
      yield* Queue.offer(pushEvents, { type: "botsChanged" });
      const afterPush = yield* Queue.take(botsViews).pipe(
        Effect.repeat({ until: (page) => page.bots.length === 1 }),
      );
      expect(afterPush).toEqual({ bots: [pushedBot] });
      expect(memoryListCalls).toBe(memoryListCallsBeforeBotPush);

      memoryRows = [memoryFact];
      const botsListCallsBeforeMemoryWrite = botsListCalls;
      yield* atoms.memoryPause.run(registry, {
        environmentId: env,
        input: { factId: memoryFact.id },
      });
      const afterWrite = yield* Queue.take(memoryViews).pipe(
        Effect.repeat({ until: (page) => page.facts.length === 1 }),
      );
      expect(afterWrite).toEqual({ facts: [memoryFact], nextCursor: null });
      expect(botsListCalls).toBe(botsListCallsBeforeMemoryWrite);
    }),
  );
});
