import {
  fromRunner,
  decodeJsonReply,
} from "@t3tools/provider-core/server/textGenerationOperations";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as FileSystem from "effect/FileSystem";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as Stream from "effect/Stream";
import { describe, it, expect } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EventId,
  ScheduledTaskId,
  ProjectId,
  MessageId,
  TextGenerationError,
  ProviderInstanceId,
  ProviderDriverKind,
  EnvironmentId,
  ThreadId,
  ThreadPullRequestLink,
  WorkstreamDigest,
  WorkstreamError,
  WorkstreamThread,
  WorkstreamBrief,
  type ServerProvider,
  type WorkstreamActivity,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as ProviderRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as Settings from "../../serverSettings.ts";
import * as Config from "../../config.ts";
import * as Identity from "../../environment/ServerEnvironment.ts";
import * as Projects from "../../orchestration-v2/ProjectStore.ts";
import * as SourceControl from "../../sourceControl/SourceControlProviderRegistry.ts";
import * as TextGeneration from "../../textGeneration/TextGeneration.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as Organizer from "./WorkstreamOrganizer.ts";
import { handlers } from "./rpc.ts";
import { CHEAP_MODELS, cheapModelStatus, signedInAccounts } from "./cheapModels.ts";
import { readEvidence, readDigests, stepHint } from "./WorkstreamEvidence.ts";
import { WorkstreamDb } from "./WorkstreamDb.ts";

const decodePr = Schema.decodeSync(ThreadPullRequestLink);
const decodeDigest = Schema.decodeEffect(WorkstreamDigest);
const decodeBrief = Schema.decodeSync(WorkstreamBrief);
const decodeThread = Schema.decodeEffect(WorkstreamThread);
const settings = {
  ...DEFAULT_SERVER_SETTINGS,
  providerInstances: {
    ...DEFAULT_SERVER_SETTINGS.providerInstances,
    antigravity: { driver: ProviderDriverKind.make("antigravity"), enabled: true },
  },
};
const now = Date.parse("2026-12-07T12:00:00Z");
function provider(index: number, patch: Partial<ServerProvider> = {}): ServerProvider {
  const c = CHEAP_MODELS[index]!;
  return {
    instanceId: ProviderInstanceId.make(c.driver),
    driver: ProviderDriverKind.make(c.driver),
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    version: null,
    checkedAt: "2026-12-07T12:00:00Z",
    models: [{ slug: c.model, name: c.model, isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
    ...patch,
  };
}
describe("cheap workstream models", () => {
  it("chooses Luna then Haiku then Hydrogen and never the title setting", () => {
    const list = [provider(2), provider(1), provider(0)];
    expect(cheapModelStatus(list, settings, now).model).toBe("Luna");
    expect(
      cheapModelStatus(
        list.filter((p) => p.driver !== "codex"),
        settings,
        now,
      ).model,
    ).toBe("Haiku");
    expect(cheapModelStatus([provider(2)], settings, now).model).toBe("Hydrogen");
    expect(cheapModelStatus([], settings, now).state).toBe("unconfigured");
    for (const patch of [
      { enabled: false },
      { models: [] },
      { installed: false },
      { auth: { status: "unauthenticated" as const } },
      { supportsTextGeneration: false },
      {
        models: [
          {
            slug: "gpt-6-luna",
            name: "Luna",
            isCustom: false,
            capabilities: null,
            supportsTextGeneration: false,
          },
        ],
      },
    ])
      expect(cheapModelStatus([provider(0, patch)], settings, now).state).toBe("unconfigured");
    expect(cheapModelStatus([provider(0, { status: "error" })], settings, now).state).toBe(
      "paused",
    );
    const exhausted = provider(0, {
      usageLimits: {
        checkedAt: "2026-12-07T12:00:00Z",
        windows: [
          {
            id: "session",
            kind: "session",
            label: "Session",
            usedPercent: 100,
            resetsAt: "2026-12-08T00:00:00Z",
          },
        ],
      },
    });
    expect(cheapModelStatus([exhausted], settings, now).unavailableUntil).toBe(
      "2026-12-08T00:00:00Z",
    );
    expect(cheapModelStatus([exhausted, provider(1)], settings, now).model).toBe("Haiku");
    expect(
      cheapModelStatus(
        [
          provider(0, {
            models: [{ slug: "expensive", name: "Expensive", isCustom: false, capabilities: null }],
          }),
        ],
        settings,
        now,
      ).selection?.model,
    ).toBeUndefined();
  });
});
it("counts authenticated source-control accounts across hosts, including legacy single-account snapshots", () => {
  const auth = {
    status: "authenticated" as const,
    account: Option.some("Owner"),
    host: Option.some("github.com"),
    detail: Option.none<string>(),
  };
  expect(
    signedInAccounts([
      auth,
      {
        ...auth,
        status: "unauthenticated",
        accounts: [
          { host: "gitlab.com", account: "other", active: false, authenticated: true },
          { host: "github.com", account: "signed-out", active: true, authenticated: false },
        ],
      },
    ]),
  ).toEqual(["github.com/owner", "gitlab.com/other"]);
});
const env = EnvironmentId.make("test-machine");
const activity: WorkstreamActivity = {
  threads: [{ key: '["test-machine","t"]', messageCount: 2, latestMessageId: "m2", waiting: true }],
  prs: [],
};
it("persists real brief records and refuses duplicates, the ten-minute floor and concurrent leases", () => {
  const db = new WorkstreamDb(":memory:");
  try {
    const brief = decodeBrief({
      name: "Feature",
      goal: "Goal",
      where: "Here",
      nextStep: "Next",
      replies: [],
      model: "Luna",
      writtenAt: now,
      activity,
    });
    expect(db.claim("Feature", "a", now, activity)).toBe(true);
    expect(db.claim("Feature", "b", now, activity, true)).toBe(false);
    db.saveBrief(brief);
    db.release("Feature", "a", true);
    expect(db.brief("Feature")).toEqual(brief);
    expect(db.claim("Feature", "b", now + 600000, activity)).toBe(false);
    const changed = { ...activity, prs: [{ key: "pr", state: "merged" }] };
    expect(db.claim("Feature", "b", now + 599999, changed)).toBe(false);
    expect(db.claim("Feature", "b", now + 600000, changed)).toBe(true);
    db.release("Feature", "b", true);
    expect(db.claim("Feature", "b", now + 1, activity, true)).toBe(true);
    db.release("Feature", "wrong-owner", true);
    expect(db.claim("Feature", "c", now + 2, changed)).toBe(false);
  } finally {
    db.close();
  }
});
it("keeps placement leases separate from every brief name", () => {
  const db = new WorkstreamDb(":memory:");
  try {
    for (const name of ["placement-run", "@placement", "__proto__", "constructor"]) {
      expect(db.claim(name, "brief", now, activity)).toBe(true);
      expect(db.claim("@placement", "placement", now, undefined, true)).toBe(true);
      db.release("@placement", "placement");
      db.release(name, "brief", true);
    }
  } finally {
    db.close();
  }
});
it("renames brief and goal rows, reads legacy identities exactly, and keeps the merge target's brief", () => {
  const db = new WorkstreamDb(":memory:");
  const brief = decodeBrief({
    name: "Feature",
    goal: "Real goal",
    where: "Here",
    nextStep: "Next",
    replies: [],
    model: "Luna",
    writtenAt: now,
    activity,
  });
  try {
    for (const [index, name] of ["Feature", "x".repeat(61), " Feature "].entries()) {
      db.saveBrief(decodeBrief({ ...brief, name }));
      db.saveGoal(name, "Stub goal");
      db.savePlacement({
        environmentId: env,
        threadId: ThreadId.make(`legacy-${index}`),
        name,
        model: "Luna",
        reason: "model",
        messageCount: 2,
      });
      expect(db.placements().some((p) => p.name === name)).toBe(true);
      expect(db.brief(name)?.name).toBe(name);
      const target = `Renamed ${index}`;
      db.saveBrief({ ...brief, name: target, goal: "Dissolved goal" });
      db.saveGoal(target, "Dissolved goal");
      db.rename(name, target);
      expect(db.brief(name)).toBeNull();
      expect(db.goal(name)).toBeNull();
      expect(db.brief(target)).toEqual({ ...brief, name: target });
      expect(db.goal(target)).toBe("Stub goal");
      db.rename(name, target);
      expect(db.brief(target)).toEqual({ ...brief, name: target });
      expect(db.goal(target)).toBe("Stub goal");
    }
    db.saveBrief(brief);
    db.saveGoal("Feature", "Target goal");
    db.rename("Renamed 0", "Feature", true);
    expect(db.brief("Feature")).toEqual(brief);
    expect(db.goal("Feature")).toBe("Target goal");
    expect(db.brief("Renamed 0")).toBeNull();
    db.saveGoal("Goal only", "No brief yet");
    db.rename("Goal only", "Goal renamed");
    expect(db.brief("Goal renamed")).toBeNull();
    expect(db.goal("Goal renamed")).toBe("No brief yet");
    db.rename("Feature", "Goal renamed", true);
    expect(db.brief("Goal renamed")).toEqual({ ...brief, name: "Goal renamed" });
    expect(db.goal("Goal renamed")).toBe("No brief yet");
    db.saveGoal("Reused", "Old goal");
    db.saveGoal("Reused", "New goal");
    expect(db.goal("Reused")).toBe("New goal");
    db.rename("Absent", "Goal renamed");
    expect(db.brief("Goal renamed")).toEqual({ ...brief, name: "Goal renamed" });
    expect(db.goal("Goal renamed")).toBe("No brief yet");
  } finally {
    db.close();
  }
});
const createEvidenceThread = Effect.fn("test.createEvidenceThread")(function* (
  id: string,
  projectId: ProjectId,
  parent: string | null = null,
  root = id,
  deleted = false,
) {
  const projection = yield* ProjectionStore.ProjectionStoreV2;
  const at = DateTime.makeUnsafe("2026-12-07T12:00:00Z");
  const threadId = ThreadId.make(id);
  yield* projection.apply({
    id: EventId.make(`create-${id}`),
    type: "thread.created",
    threadId,
    occurredAt: at,
    payload: {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: projectId,
      title: id,
      providerInstanceId: ProviderInstanceId.make("codex"),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-luna" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: {
        parentThreadId: parent ? ThreadId.make(parent) : null,
        rootThreadId: ThreadId.make(root),
        relationshipToParent: id === "fork" ? "fork" : parent ? "subagent" : null,
      },
      forkedFrom: null,
      createdAt: at,
      updatedAt: at,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: deleted ? at : null,
    },
  });
});
const base = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, Sqlite.layerMemory);
it.effect(
  "reads launch evidence, resolves subagent senders, skips deleted threads and bounds digests",
  () =>
    Effect.gen(function* () {
      const projection = yield* ProjectionStore.ProjectionStoreV2;
      const at = DateTime.makeUnsafe("2026-12-07T12:00:00Z");
      for (const [id, parent, root, deleted] of [
        ["root", null, "root", null],
        ["child", "root", "root", null],
        ["fork", "root", "root", null],
        ["fork-launch", null, "fork-launch", null],
        ["launched", null, "launched", null],
        ["scheduled", null, "scheduled", null],
        ["deleted", null, "deleted", "yes"],
      ] as const) {
        yield* createEvidenceThread(id, ProjectId.make("project"), parent, root, !!deleted);
      }
      const message = Effect.fn("test.message")(function* (
        id: string,
        thread: string,
        role: "user" | "assistant",
        text: string,
        extra: {
          senderThreadId?: import("@t3tools/contracts").ThreadId;
          scheduledTaskId?: import("@t3tools/contracts").ScheduledTaskId;
          createdBy?: "user" | "agent";
        } = {},
      ) {
        const threadId = ThreadId.make(thread);
        yield* projection.apply({
          id: EventId.make(`message-${id}`),
          type: "message.updated",
          threadId,
          occurredAt: at,
          payload: {
            id: MessageId.make(id),
            threadId,
            runId: null,
            nodeId: null,
            role,
            text,
            attachments: [],
            streaming: false,
            createdBy: "user",
            creationSource: "web",
            createdAt: at,
            updatedAt: at,
            ...extra,
          },
        });
      });
      yield* message("1", "launched", "user", "do this", {
        senderThreadId: ThreadId.make("child"),
        createdBy: "agent",
      });
      yield* message("2", "launched", "user", "code-architect " + "x".repeat(1000));
      yield* message("3", "launched", "assistant", "answer " + "y".repeat(1000));
      yield* message("5", "fork-launch", "user", "launched from fork", {
        senderThreadId: ThreadId.make("fork"),
        createdBy: "agent",
      });
      yield* message("4", "scheduled", "user", "run", {
        scheduledTaskId: ScheduledTaskId.make("task"),
      });
      const evidence = yield* readEvidence(env);
      expect(evidence.find((e) => e.threadId === "launched")?.launchedBy?.threadId).toBe("root");
      expect(evidence.find((e) => e.threadId === "launched")?.stepHint).toBe("architect");
      expect(evidence.find((e) => e.threadId === "scheduled")?.scheduled).toBe(true);
      expect(evidence.find((e) => e.threadId === "fork-launch")?.launchedBy?.threadId).toBe("fork");
      expect(evidence.some((e) => e.threadId === "child" || e.threadId === "deleted")).toBe(false);
      expect(evidence.every((e) => !("text" in e))).toBe(true);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json='invalid json' WHERE thread_id='scheduled'`;
      expect(yield* readEvidence(env, [])).toEqual([]);
      const changed = yield* readEvidence(env, [ThreadId.make("launched")]);
      expect(changed).toHaveLength(1);
      expect(changed[0]?.stepHint).toBe("architect");
      expect(changed[0]?.launchedBy?.threadId).toBe("root");
      const [d] = yield* readDigests(env, [ThreadId.make("launched")]);
      expect(d?.messageCount).toBe(2);
      expect(d?.firstUser).toBe("do this");
      expect(d?.lastUser.length).toBe(600);
      expect(d?.lastAssistant.length).toBe(800);
      expect(stepHint("lab then full-send then babysit-pr")).toBe("babysit");
    }).pipe(Effect.provide(ProjectionStore.layer.pipe(Layer.provideMerge(base)))),
);

it.effect(
  "runs placement and brief RPC handlers with a fake generator and preserves the old brief on failure",
  () =>
    Effect.gen(function* () {
      let calls = 0;
      let firstPlacementPrompt = "";
      let firstBriefPrompt = "";
      let fail = false;
      let stall = false;
      const stalled = yield* Deferred.make<void>();
      let placementReply = JSON.stringify({
        workstreams: [
          { name: "Feature", goal: "Ship it", keys: ["1", "2"] },
          { name: "Solo", goal: "Alone", keys: ["3"] },
        ],
      });
      let gate: Deferred.Deferred<void> | undefined;
      const entered = yield* Deferred.make<void>();
      const fake = fromRunner(
        "WorkstreamTest",
        Effect.fn(function* (request) {
          calls++;
          if (request.prompt.startsWith("Group") && !firstPlacementPrompt)
            firstPlacementPrompt = request.prompt;
          if (!request.prompt.startsWith("Group") && !firstBriefPrompt)
            firstBriefPrompt = request.prompt;
          if (request.prompt.startsWith("Group"))
            expect(Schema.toJsonSchemaDocument(Schema.toType(request.outputSchema))).toMatchObject({
              schema: {
                type: "object",
                properties: {
                  workstreams: {
                    type: "array",
                    items: {
                      type: "object",
                      properties: { name: { type: "string" }, goal: { type: "string" } },
                    },
                  },
                },
              },
            });
          if (stall) {
            yield* Deferred.succeed(stalled, undefined);
            return yield* Effect.never;
          }
          if (fail)
            return yield* new TextGenerationError({
              operation: "generateWorkstreamJson",
              detail: "test failure",
            });
          if (gate) {
            yield* Deferred.succeed(entered, undefined);
            yield* Deferred.await(gate);
          }
          return yield* decodeJsonReply(
            request,
            "WorkstreamTest",
            request.prompt.startsWith("Group")
              ? placementReply
              : '{"goal":"Ship it","where":"Ready","nextStep":"Review","replies":[{"key":"1","suggestions":["Go ahead"]},{"key":"unknown","suggestions":["Ignore"]}]}',
          );
        }),
      );
      const snapshot = provider(0);
      const registry = {
        listInstances: Effect.succeed([
          { snapshot: { getSnapshot: Effect.succeed(snapshot) } } as ProviderInstance,
        ]),
        listUnavailable: Effect.succeed([]),
        getInstance: () => Effect.undefined,
        streamChanges: Stream.empty,
        subscribeChanges: Effect.die("unused"),
      } satisfies ProviderRegistry.ProviderInstanceRegistry["Service"];
      let discoveries = 0;
      const source = {
        discover: Effect.sync(() => {
          discoveries++;
          return [];
        }),
      } as unknown as SourceControl.SourceControlProviderRegistry["Service"];
      const projectStore = {
        list: () => Effect.succeed([]),
      } as unknown as Projects.ProjectStoreV2["Service"];
      const identity = {
        getDescriptor: Effect.succeed({ environmentId: env }),
      } as Identity.ServerEnvironment["Service"];
      const service = yield* Organizer.make.pipe(
        Effect.provideService(ProviderRegistry.ProviderInstanceRegistry, registry),
        Effect.provideService(TextGeneration.TextGeneration, fake),
        Effect.provideService(SourceControl.SourceControlProviderRegistry, source),
        Effect.provideService(Projects.ProjectStoreV2, projectStore),
        Effect.provideService(Identity.ServerEnvironment, identity),
        Effect.provide(
          Layer.mergeAll(
            Settings.layerTest(),
            Config.layerTest("/private/tmp", { prefix: "mtalk-workstreams-test-" }),
          ),
        ),
      );
      const rpc = yield* handlers.pipe(
        Effect.provideService(Organizer.WorkstreamOrganizer, service),
      );
      const linkedPr = (
        number: number,
        source: ThreadPullRequestLink["source"],
        login: string | null,
      ) =>
        decodePr({
          host: "github.com",
          repository: "acme/app",
          number,
          url: `https://github.com/acme/app/pull/${number}`,
          source,
          linkedAt: "2026-12-07T10:00:00Z",
          stack: null,
          snapshot: {
            state: "open",
            title: "PR",
            headBranch: "feature",
            baseBranch: "main",
            isDraft: false,
            syncedAt: "2026-12-07T10:00:00Z",
            updatedAt: null,
            author: login ? { login, name: null, avatarUrl: null } : null,
          },
        });
      const t = yield* decodeThread({
        environmentId: env,
        threadId: ThreadId.make("t"),
        title: "Feature",
        project: "App",
        repository: "acme/app",
        defaultBranch: "main",
        branch: null,
        worktreePath: null,
        tags: [],
        personal: false,
        excluded: false,
        scheduled: false,
        settledAt: null,
        updatedAt: "2026-12-07T00:00:00Z",
        snoozed: false,
        waiting: false,
        reply: false,
        working: false,
        failed: false,
        plan: false,
        pullRequests: [
          linkedPr(1, "created", null),
          linkedPr(2, "manual", "other"),
          linkedPr(3, "stack-dismissed", "owner"),
        ],
        messageCount: 2,
        latestMessageId: "m2",
        finished: true,
      });
      const t2 = { ...t, threadId: ThreadId.make("t2"), title: "Feature follow-up" };
      const t3 = { ...t, threadId: ThreadId.make("t3"), title: "Unrelated" };
      const firstRun = yield* rpc["mtalk.workstreams.place"]({
        threads: [t, t2, t3],
        digests: [],
        accounts: [],
      });
      // A new workstream needs two threads; the lone "Solo" proposal is recorded as none.
      expect(firstRun.placements.map((p) => [p.threadId, p.name])).toEqual([
        ["t", "Feature"],
        ["t2", "Feature"],
        ["t3", null],
      ]);
      expect(
        yield* rpc["mtalk.workstreams.place"]({ threads: [t], digests: [], accounts: [] }),
      ).toMatchObject({ placements: [], ran: false });
      expect(calls).toBe(1);
      expect(yield* service.briefRead("Feature")).toEqual({ brief: null, goal: "Ship it" });
      expect(firstRun.placements.find((p) => p.name === null)?.nameSet).toBe('["Feature"]');
      expect(firstRun.ran).toBe(true);
      expect(firstRun.nextAt).toBeGreaterThan(0);
      const context = JSON.parse(firstPlacementPrompt.split(". Threads: ")[1]!) as {
        key: string;
        links: string[];
        prs: { number: number }[];
      }[];
      expect(context.every((t) => !t.links.includes(t.key))).toBe(true);
      expect(context[0]?.prs.map((p) => p.number)).toEqual([1]);
      const digest = yield* decodeDigest({
        environmentId: env,
        threadId: t.threadId,
        title: t.title,
        messageCount: 2,
        latestMessageId: "m2",
        firstUser: "goal",
        lastUser: "goal",
        ownerMessages: [],
        lastAssistant: "ready",
        finished: true,
      });
      const input = { name: "Feature", activity, digests: [digest], prs: [], refresh: false };
      const brief = yield* rpc["mtalk.workstreams.brief.write"](input);
      expect(brief.brief?.goal).toBe("Ship it");
      expect(brief.brief?.replies).toEqual([
        { environmentId: env, threadId: t.threadId, suggestions: ["Go ahead"] },
      ]);
      expect(firstBriefPrompt).toContain('"key":"1"');
      expect(firstBriefPrompt).not.toContain('"threadId"');
      yield* rpc["mtalk.workstreams.brief.write"](input);
      expect(calls).toBe(2);
      expect(discoveries).toBe(0);
      yield* Effect.all([service.status(), service.status()], { concurrency: "unbounded" });
      expect(discoveries).toBe(1);
      yield* TestClock.adjust("10 minutes");
      yield* service.status();
      expect(discoveries).toBe(2);
      gate = yield* Deferred.make<void>();
      const [first, second] = yield* Effect.all(
        [
          rpc["mtalk.workstreams.brief.write"]({ ...input, refresh: true }),
          rpc["mtalk.workstreams.brief.write"]({ ...input, refresh: true }),
          Deferred.await(entered).pipe(Effect.andThen(Deferred.succeed(gate, undefined))),
        ],
        { concurrency: "unbounded" },
      );
      expect(first.brief?.goal).toBe("Ship it");
      expect(first.written).toBe(true);
      expect(second.written).toBe(false);
      expect(second.brief?.goal).toBe("Ship it");
      expect(calls).toBe(3);
      gate = undefined;
      fail = true;
      yield* Effect.flip(rpc["mtalk.workstreams.brief.write"]({ ...input, refresh: true }));
      expect((yield* rpc["mtalk.workstreams.brief.read"]({ name: "Feature" })).brief?.goal).toBe(
        "Ship it",
      );
      fail = false;
      yield* TestClock.adjust("2 minutes");
      const makeThread = (id: string) => ({ ...t, pullRequests: [], threadId: ThreadId.make(id) });
      const batch = [
        makeThread("case"),
        makeThread("reserved"),
        makeThread("omitted"),
        makeThread("invalid"),
        makeThread("new"),
        makeThread("new2"),
      ];
      placementReply = JSON.stringify({
        workstreams: [
          { name: " feature ", goal: "Existing goal", keys: ["1"] },
          { name: "ungrouped", goal: "Bad", keys: ["2"] },
          { name: 123, goal: "Bad", keys: ["4"] },
          { name: "  New/\\?#%  name  ", goal: "New goal", keys: ["5", "6"] },
        ],
      });
      const anchor = { ...t, threadId: ThreadId.make("anchor"), tags: ["ws:Feature"] };
      const placed = yield* service.place({
        threads: [...batch, anchor],
        digests: [],
        accounts: [],
      });
      expect(placed.placements.map((p) => [p.threadId, p.name, p.messageCount])).toEqual([
        ["case", "Feature", 2],
        ["reserved", null, 2],
        ["omitted", null, 2],
        ["invalid", null, 2],
        ["new", "New name", 2],
        ["new2", "New name", 2],
      ]);
      expect((yield* service.briefRead("New name")).goal).toBe("New goal");
      expect(
        (yield* service.status()).placements.find((p) => p.threadId === "omitted")?.name,
      ).toBeNull();
      yield* service.forget([batch[0]!]);
      expect((yield* service.status()).placements.some((p) => p.threadId === "case")).toBe(false);
      // Whole-call failures preserve launch placements, and retries back off independently of the run lease.
      fail = true;
      yield* TestClock.adjust("2 minutes");
      const child = {
        ...makeThread("child"),
        launchedBy: { environmentId: env, threadId: anchor.threadId },
      };
      const inputPlace = {
        threads: [anchor, child, makeThread("failure")],
        digests: [],
        accounts: [],
      };
      const before = calls;
      expect(
        (yield* service.place(inputPlace)).placements.map((p) => [p.threadId, p.reason]),
      ).toEqual([["child", "rule"]]);
      expect((yield* service.status()).placements.some((p) => p.threadId === "child")).toBe(true);
      expect(calls).toBe(before + 1);
      yield* service.place(inputPlace);
      expect(calls).toBe(before + 1);
      yield* TestClock.adjust("2 minutes");
      yield* service.place(inputPlace);
      expect(calls).toBe(before + 2);
      yield* TestClock.adjust("2 minutes");
      yield* service.place(inputPlace);
      expect(calls).toBe(before + 2);
      yield* TestClock.adjust("8 minutes");
      yield* service.place(inputPlace);
      expect(calls).toBe(before + 3);
      yield* TestClock.adjust("10 minutes");
      yield* service.place(inputPlace);
      expect(calls).toBe(before + 3);
      yield* TestClock.adjust("50 minutes");
      fail = false;
      placementReply = '{"workstreams":[]}';
      yield* service.place(inputPlace);
      expect(calls).toBe(before + 4);
      yield* TestClock.adjust("2 minutes");
      fail = true;
      yield* service.place({
        ...inputPlace,
        threads: [...inputPlace.threads, makeThread("after-success")],
      });
      expect(calls).toBe(before + 5);
      yield* TestClock.adjust("1 hour");
      fail = false;
      yield* service.place({
        ...inputPlace,
        threads: [...inputPlace.threads, makeThread("reset-backoff")],
      });
      yield* TestClock.adjust("2 minutes");
      stall = true;
      const slowInput = { ...inputPlace, threads: [...inputPlace.threads, makeThread("timeout")] };
      const slow = yield* service.place(slowInput).pipe(Effect.forkScoped);
      yield* Deferred.await(stalled);
      yield* TestClock.adjust("3 minutes");
      yield* Fiber.join(slow);
      const afterTimeout = calls;
      stall = false;
      fail = false;
      yield* service.place(slowInput);
      expect(calls).toBe(afterTimeout);
    }).pipe(Effect.scoped, Effect.provide(base)),
);

it.effect(
  "resolves default branches only for requested projects and caches each project for one hour",
  () =>
    Effect.gen(function* () {
      const projectStore = yield* Projects.make;
      for (const id of ["requested", "unrequested"]) {
        const projectId = ProjectId.make(id);
        yield* projectStore.apply({
          sequence: 1,
          eventId: EventId.make(`project-${id}`),
          aggregateKind: "project",
          aggregateId: projectId,
          occurredAt: "2026-12-07T12:00:00Z",
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "project.created",
          payload: {
            projectId,
            title: id,
            workspaceRoot: `/private/tmp/${id}`,
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-12-07T12:00:00Z",
            updatedAt: "2026-12-07T12:00:00Z",
          },
        });
        yield* createEvidenceThread(id, projectId);
      }
      const resolved: string[] = [];
      let branchFailure = false;
      const source = {
        discover: Effect.succeed([]),
        resolve: ({ cwd }: { cwd: string }) =>
          Effect.sync(() => {
            resolved.push(cwd);
            return {
              getDefaultBranch: () =>
                branchFailure
                  ? Effect.fail(new WorkstreamError({ stage: "lookup", cause: "test failure" }))
                  : Effect.succeed("main"),
            };
          }),
      } as unknown as SourceControl.SourceControlProviderRegistry["Service"];
      const service = yield* Organizer.make.pipe(
        Effect.provideService(
          ProviderRegistry.ProviderInstanceRegistry,
          {} as ProviderRegistry.ProviderInstanceRegistry["Service"],
        ),
        Effect.provideService(
          TextGeneration.TextGeneration,
          {} as TextGeneration.TextGeneration["Service"],
        ),
        Effect.provideService(SourceControl.SourceControlProviderRegistry, source),
        Effect.provideService(Projects.ProjectStoreV2, projectStore),
        Effect.provideService(Identity.ServerEnvironment, {
          getDescriptor: Effect.succeed({ environmentId: env }),
        } as Identity.ServerEnvironment["Service"]),
        Effect.provide(
          Layer.mergeAll(
            Settings.layerTest(),
            Config.layerTest("/private/tmp", { prefix: "mtalk-workstreams-branches-test-" }),
          ),
        ),
      );
      expect(yield* service.evidence([])).toEqual([]);
      expect(resolved).toEqual([]);
      const input = [ThreadId.make("requested")];
      const results = yield* Effect.all([service.evidence(input), service.evidence(input)], {
        concurrency: "unbounded",
      });
      expect(results[0]?.[0]?.defaultBranch).toBe("main");
      expect(resolved).toEqual(["/private/tmp/requested"]);
      yield* TestClock.adjust("59 minutes");
      yield* service.evidence(input);
      expect(resolved).toHaveLength(1);
      yield* TestClock.adjust("1 minute");
      yield* service.evidence(input);
      expect(resolved).toEqual(["/private/tmp/requested", "/private/tmp/requested"]);
      const failedInput = [ThreadId.make("unrequested")];
      branchFailure = true;
      expect((yield* service.evidence(failedInput))[0]?.defaultBranch).toBeNull();
      branchFailure = false;
      yield* TestClock.adjust("2 minutes");
      expect((yield* service.evidence(failedInput))[0]?.defaultBranch).toBe("main");
    }).pipe(Effect.scoped, Effect.provide(ProjectionStore.layer.pipe(Layer.provideMerge(base)))),
);

it.effect("migrates legacy timestamp-zero goals out of briefs", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({
      directory: "/private/tmp",
      prefix: "mtalk-workstreams-stub-test-",
    });
    yield* Effect.sync(() => {
      const path = `${dir}/workstreams.sqlite`;
      const old = new WorkstreamDb(path);
      old.saveBrief(
        decodeBrief({
          name: "Feature",
          goal: "Stub goal",
          where: "",
          nextStep: "",
          replies: [],
          model: "Luna",
          writtenAt: 0,
          activity,
        }),
      );
      old.close();
      const current = new WorkstreamDb(path);
      try {
        expect(current.brief("Feature")).toBeNull();
        expect(current.goal("Feature")).toBe("Stub goal");
        expect(current.claim("Feature", "first", now, activity)).toBe(true);
      } finally {
        current.close();
      }
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
