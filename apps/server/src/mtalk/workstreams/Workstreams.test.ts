import {
  fromRunner,
  decodeJsonReply,
} from "@t3tools/provider-core/server/textGenerationOperations";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Option from "effect/Option";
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
    ).toBe("gpt-6-luna");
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
    db.release("Feature", "a");
    expect(db.brief("Feature")).toEqual(brief);
    expect(db.claim("Feature", "b", now + 600000, activity)).toBe(false);
    const changed = { ...activity, prs: [{ key: "pr", state: "merged" }] };
    expect(db.claim("Feature", "b", now + 599999, changed)).toBe(false);
    expect(db.claim("Feature", "b", now + 600000, changed)).toBe(true);
    db.release("Feature", "b");
    expect(db.claim("Feature", "b", now + 1, activity, true)).toBe(true);
    db.release("Feature", "wrong-owner");
    expect(db.claim("Feature", "c", now + 2, changed)).toBe(false);
  } finally {
    db.close();
  }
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
            projectId: ProjectId.make("project"),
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
      let fail = false;
      let gate: Deferred.Deferred<void> | undefined;
      const entered = yield* Deferred.make<void>();
      const fake = fromRunner(
        "WorkstreamTest",
        Effect.fn(function* (request) {
          calls++;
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
            request.prompt.startsWith("Sort")
              ? '{"placements":[{"key":"[\\"test-machine\\",\\"t\\"]","name":"Feature","goal":"Ship it"}]}'
              : '{"goal":"Ship it","where":"Ready","nextStep":"Review","replies":[]}',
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
      const source = {
        discover: Effect.succeed([]),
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
        pullRequests: [],
        messageCount: 2,
        latestMessageId: "m2",
        finished: true,
      });
      expect(
        (yield* rpc["mtalk.workstreams.place"]({ threads: [t], digests: [], accounts: [] }))[0]
          ?.name,
      ).toBe("Feature");
      expect(
        yield* rpc["mtalk.workstreams.place"]({ threads: [t], digests: [], accounts: [] }),
      ).toEqual([]);
      expect(calls).toBe(1);
      const input = { name: "Feature", activity, digests: [], prs: [], refresh: false };
      const brief = yield* rpc["mtalk.workstreams.brief.write"](input);
      expect(brief?.goal).toBe("Ship it");
      yield* rpc["mtalk.workstreams.brief.write"](input);
      expect(calls).toBe(2);
      gate = yield* Deferred.make<void>();
      const [first, second] = yield* Effect.all(
        [
          rpc["mtalk.workstreams.brief.write"]({ ...input, refresh: true }),
          rpc["mtalk.workstreams.brief.write"]({ ...input, refresh: true }),
          Deferred.await(entered).pipe(Effect.andThen(Deferred.succeed(gate, undefined))),
        ],
        { concurrency: "unbounded" },
      );
      expect(first?.goal).toBe("Ship it");
      expect(second).toEqual(first);
      expect(calls).toBe(3);
      gate = undefined;
      fail = true;
      yield* Effect.flip(rpc["mtalk.workstreams.brief.write"]({ ...input, refresh: true }));
      expect((yield* rpc["mtalk.workstreams.brief.read"]({ name: "Feature" }))?.goal).toBe(
        "Ship it",
      );
    }).pipe(Effect.scoped, Effect.provide(base)),
);
