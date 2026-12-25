import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  ProjectId,
  ScheduledTaskId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId, ChatFileAttachment } from "@t3tools/contracts/chatAttachment";
import { OrchestratorMcpThreadReadResult } from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { parseSessionUpdateEvent } from "@t3tools/provider-acp/server/runtimeModel";
import * as McpSchema from "effect/ai/McpSchema";
// oxlint-disable-next-line t3code/no-raw-mcp-registration -- This story only calls the tool registered by McpHttpServer.
import * as McpServer from "effect/ai/McpServer";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as McpHttpServer from "../src/mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../src/mcp/McpInvocationContext.ts";
import * as Orchestrator from "../src/orchestration-v2/Orchestrator.ts";
import * as ProjectOverview from "../src/project/ProjectOverview.ts";
import * as ProjectService from "../src/project/ProjectService.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import { makeMcpTestBaseLayer } from "../testkit/McpToolkitSupport.ts";
import type { ProviderEventBuilder } from "../testkit/story/ProviderEvents.ts";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";

const decodeThreadRead = Schema.decodeUnknownEffect(OrchestratorMcpThreadReadResult);

const readAnswers = Effect.fn("test.readAnswers")(function* (threadId: ThreadId, target: ThreadId) {
  const projection = yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(threadId);

  const active = projection.providerThreads.find(
    (pt) => pt.id === projection.thread.activeProviderThreadId,
  )!;
  const clientInfo = { name: "history-test", version: "1" };
  const protocolVersion = "2025-06-18";
  const response = yield* (yield* McpServer.McpServer)
    .callTool({
      name: "t3_thread_read",
      arguments: { threadId: target, view: "messages" },
    })
    .pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        environmentId: EnvironmentId.make("env-local"),
        requestNamespace: "history",
        thread: {
          threadId,
          providerSessionId: active.providerSessionId!,
          providerInstanceId: active.providerInstanceId,
        },
        client: undefined,
        capabilities: new Set(["orchestration"] as const),
        issuedAt: 1,
      }),
      Effect.provideService(
        McpSchema.McpServerClient,
        McpSchema.McpServerClient.of({
          clientId: 1,
          protocolVersion,
          clientCapabilities: {},
          clientInfo,
          initializePayload: { protocolVersion, capabilities: {}, clientInfo },
          getClient: Effect.die("unused"),
        }),
      ),
    );
  assert.isFalse(response.isError);
  const { items } = yield* decodeThreadRead(response.structuredContent);
  return items.filter((item) => item.type === "assistant_message").map((item) => item.text);
});

describe("Spec: Provider Switch & Context Handoff", () => {
  const codexModel = {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-5.4",
  };
  const claudeModel = {
    instanceId: ProviderInstanceId.make("claude"),
    model: "claude-sonnet-4-6",
  };

  const story = Story.make({
    name: "provider-switch",
    defaultModel: codexModel,
    providers: {
      codex: { driver: "codex" },
      claude: { driver: "claudeAgent" },
    },
  });
  const { codex, claude } = story.providers;

  it.effect(
    "rolls a coordinator over within its thread without repeating a large bootstrap",
    () => {
      const threadId = Thread.ref("coordinator");
      const coordinate = Story.make({
        name: "project-rollover",
        coordinator: { threadId, tokenThreshold: 42000, rolloverOnCacheExpiry: false },
      });
      const usage = Provider.contextUsage(threadId, { usedTokens: 42000, maxTokens: 200000 });
      return coordinate(
        Story.when(Thread.create(threadId)),
        Story.when(Thread.send(threadId, "begin")),
        Story.turnStarts(threadId, /^(?!.*ON_DEMAND_ONLY).*VERIFY_FIRST.*PROJECT_MAP.*begin/s),
        Story.emit(usage),
        Story.emit(Provider.assistantMessage(threadId, "RESULT_ONE")),
        Story.emit(Provider.turnCompleted(threadId)),
        Story.when(Thread.send(threadId, "continue")),
        Story.turnStarts(
          threadId,
          /^(?!.*ON_DEMAND_ONLY).*VERIFY_FIRST.*PROJECT_MAP.*t3_thread_read.*RESULT_ONE.*continue/s,
        ),
        Story.emit(usage),
        Story.emit(Provider.turnCompleted(threadId)),
        Story.when(Thread.send(threadId, "finish")),
        Story.turnStarts(threadId, /finish/),
        Story.projection(threadId, ({ thread, runs, messages, providerThreads }) => {
          assert.lengthOf(providerThreads, 2);
          assert.notEqual(runs[1]?.providerThreadId, runs[0]?.providerThreadId);
          assert.notEqual(
            providerThreads[0]?.nativeThreadRef?.nativeId,
            providerThreads[1]?.nativeThreadRef?.nativeId,
          );
          assert.equal(runs[2]?.providerThreadId, runs[1]?.providerThreadId);
          assert.equal(thread.activeProviderThreadId, runs[2]?.providerThreadId);
          assert.isTrue(messages.some((message) => message.text === "RESULT_ONE"));
        }),
      );
    },
  );

  it.effect("reads both native sessions through t3_thread_read after reopening SQLite", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const file = path.join(yield* fs.makeTempDirectoryScoped(), "statev2.sqlite");
      const databaseLayer = SqlitePersistence.layerFromPath(file).pipe(
        Layer.provide(NodeServices.layer),
      );
      const threadId = Thread.ref("coordinator-history");
      yield* Story.make({
        name: "project-history",
        databaseLayer,
        coordinator: { threadId, tokenThreshold: 1000, rolloverOnCacheExpiry: false },
      })(
        Story.when(Thread.create(threadId)),
        Story.when(Thread.send(threadId, "begin")),
        Story.turnStarts(threadId),
        Story.emit(Provider.assistantMessage(threadId, "Earlier answer")),
        Story.emit(Provider.turnRunning(threadId, 1200)),
        Story.emit(Provider.turnCompleted(threadId)),
        Story.when(Thread.send(threadId, "continue")),
        Story.turnStarts(threadId),
        Story.emit(Provider.assistantMessage(threadId, "Later answer")),
        Story.emit(Provider.turnCompleted(threadId)),
      );
      const toolkit = McpHttpServer.layerOrchestratorToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provideMerge(makeMcpTestBaseLayer({ databaseLayer })),
      );
      yield* Effect.gen(function* () {
        const projection = yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(
          threadId,
        );
        assert.lengthOf(projection.providerThreads, 2);
        const answers = yield* readAnswers(threadId, threadId);
        assert.include(answers, "Earlier answer");
        assert.include(answers, "Later answer");
      }).pipe(Effect.provide(toolkit));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect(
    "reports a completed manually linked worker and its canonical PR in coordinator bootstrap",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const databaseLayer = SqlitePersistence.layerFromPath(
          path.join(yield* fs.makeTempDirectoryScoped(), "statev2.sqlite"),
        ).pipe(Layer.provide(NodeServices.layer));
        const t = Thread.ref("manual-lead");
        const worker = Thread.ref("existing");
        const projectId = ProjectId.make("project:manual");
        const url = "https://github.com/owner/repo/pull/9";
        const summary = "Decision: ready for review";
        yield* Story.make({
          name: "manual",
          databaseLayer,
          coordinator: { threadId: t, tokenThreshold: 1000, rolloverOnCacheExpiry: false },
        })(
          Story.when(Thread.create(t), Thread.create(worker), Thread.send(worker, "review")),
          Story.turnStarts(worker),
          Story.emit(Provider.assistantMessage(worker, summary)),
          Story.emit(Provider.turnCompleted(worker)),
        );
        yield* Effect.gen(function* () {
          const projects = yield* ProjectService.ProjectService;
          const store = yield* Orchestrator.OrchestratorV2;
          yield* projects.update({
            projectId,
            commandId: CommandId.make("manual:link"),
            worker: { threadId: worker, coordinatorId: t, linked: true },
          });
          const before = yield* ProjectOverview.workers(store, projectId, t, {});
          assert.equal(before.workers[0]?.summary, summary);
          assert.equal(before.workers[0]?.state, "review");
          assert.isUndefined(before.workers[0]?.pullRequest);
          yield* store.dispatch({
            type: "thread.pull-request.link",
            threadId: worker,
            commandId: CommandId.make("manual:pr"),
            host: "github.com",
            repository: "owner/repo",
            number: 9,
            source: "manual",
            url,
          });
          const linked = yield* ProjectOverview.workers(store, projectId, t, {});
          assert.equal(linked.workers[0]?.pullRequest, url);
        }).pipe(Effect.provide(makeMcpTestBaseLayer({ databaseLayer })));
        yield* Story.make({ name: "manual-reopened", databaseLayer })(
          Story.reconcile("startup"),
          Story.when(Thread.send(t, "progress")),
          Story.turnStarts(
            t,
            /Active and recent workers.*Decision: ready for review.*https:\/\/github\.com\/owner\/repo\/pull\/9.*progress$/s,
          ),
        );
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect(
    "preserves a nested worker's decision and PR and can read the full report from the coordinator",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const databaseLayer = SqlitePersistence.layerFromPath(
          path.join(yield* fs.makeTempDirectoryScoped(), "statev2.sqlite"),
        ).pipe(Layer.provide(NodeServices.layer));
        const t = Thread.ref("lead");
        const child = Thread.ref("reviewer");
        const nested = Thread.ref("investigator");
        const decision = "Decision: hold for review https://example.org/pull/56";
        const report = "Verified the build. ".repeat(16) + "\n" + decision;
        let nestedId = nested;
        yield* Story.make({
          name: "nested-review",
          databaseLayer,
          coordinator: { threadId: t, tokenThreshold: 1000, rolloverOnCacheExpiry: false },
        })(
          Story.when(Thread.create(t), Thread.send(t, "plan")),
          Story.turnStarts(t),
          Story.when(Thread.delegate(t, "review", { as: child })),
          Story.turnStarts(child),
          Story.when(Thread.delegate(child, "investigate", { as: nested })),
          Story.turnStarts(nested),
          Story.shell(nested, (shell) => {
            nestedId = shell.id;
          }),
          Story.emit(Provider.assistantMessage(nested, report)),
          Story.emit(Provider.turnCompleted(nested)),
          Story.call(Provider.steerTurn, { threadId: child, delegatedCompletion: true }),
          Story.succeed(Provider.steerTurn),
        );
        const toolkit = McpHttpServer.layerOrchestratorToolkit.pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provideMerge(makeMcpTestBaseLayer({ databaseLayer })),
        );
        yield* Effect.gen(function* () {
          const store = yield* Orchestrator.OrchestratorV2;
          const page = yield* ProjectOverview.workers(
            store,
            ProjectId.make("project:nested-review"),
            t,
            {},
          );
          const context = ProjectOverview.workerContext(page.workers);
          assert.include(context, decision);
          assert.include(context, nestedId);
          assert.include(context, "t3_thread_read");
          assert.notInclude(context, "task_status");
          assert.include(yield* readAnswers(t, nestedId), report);
        }).pipe(Effect.provide(toolkit));
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect(
    "drops obsolete cache expiry, uses newer snapshots and permits rotation after cooldown",
    () => {
      const t = Thread.ref("fresh-usage");
      return Story.make({
        name: "fresh-usage",
        coordinator: { threadId: t, tokenThreshold: 1000, rolloverOnCacheExpiry: true },
      })(
        Story.when(Thread.create(t)),
        Story.when(Thread.send(t, "begin")),
        Story.turnStarts(t),
        Story.emit(Provider.turnRunning(t, 400, "1970-01-01T00:01:00.000Z")),
        Story.emit(Provider.turnCompleted(t)),
        Story.advance("30 seconds"),
        Story.when(Thread.send(t, "second")),
        Story.turnStarts(t),
        Story.emit(Provider.contextUsage(t, { usedTokens: 500, maxTokens: 4000 })),
        Story.emit(Provider.turnCompleted(t)),
        Story.advance("35 seconds"),
        Story.when(Thread.send(t, "third")),
        Story.turnStarts(t, "third"),
        Story.emit(Provider.contextUsage(t, { usedTokens: 1500, maxTokens: 4000 })),
        Story.emit(Provider.turnCompleted(t)),
        Story.when(Thread.send(t, "fourth")),
        Story.turnStarts(t, /PROJECT_MAP.*fourth/s),
        Story.emit(Provider.turnRunning(t, 1200)),
        Story.emit(Provider.turnCompleted(t)),
        Story.advance("1 hour"),
        Story.when(Thread.send(t, "fifth")),
        Story.turnStarts(t, /PROJECT_MAP.*fifth/s),
        Story.projection(t, ({ providerThreads }) => assert.lengthOf(providerThreads, 3)),
      );
    },
  );

  it.effect.each([500, 5000])(
    "keeps the accepted coordinator bootstrap after a late ACP report of %i tokens",
    (used) => {
      const t = Thread.ref("late-usage");
      const update = parseSessionUpdateEvent({
        sessionId: "native",
        update: { sessionUpdate: "usage_update", used, size: 8192 },
      }).events.find((event) => event._tag === "UsageUpdated");
      assert.isDefined(update);
      let accepted: string | undefined;
      return Story.make({
        name: "late-usage",
        providers: { acp: { modelContextWindow: 8192 } },
        coordinator: { threadId: t, tokenThreshold: 7000, rolloverOnCacheExpiry: false },
      })(
        Story.when(Thread.create(t), Thread.send(t, "plan")),
        Story.turnStarts(t, /VERIFY_FIRST.*PROJECT_MAP.*plan$/s),
        Story.emit(Provider.turnCompleted(t)),
        Story.projection(t, ({ providerThreads }) => {
          accepted = providerThreads[0]?.projectContextRevision;
          assert.isDefined(accepted);
        }),
        Story.advance("1 second"),
        Story.emit(Provider.contextUsage(t, update.usage, "after-terminal")),
        Story.projection(t, ({ providerThreads }) => {
          assert.equal(providerThreads[0]?.contextUsage?.usedTokens, used);
          assert.equal(providerThreads[0]?.projectContextRevision, accepted);
        }),
        Story.when(Thread.send(t, "next")),
        Story.turnStarts(t, "next"),
        Story.emit(Provider.turnCompleted(t)),
        Story.projection(t, ({ providerThreads, runs }) => {
          assert.lengthOf(providerThreads, 1);
          assert.deepEqual(
            runs.map((run) => run.status),
            ["completed", "completed"],
          );
        }),
      );
    },
  );

  it.effect("ignores cached ACP usage republished after a smaller current turn", () => {
    const t = Thread.ref("cached-usage");
    const event = parseSessionUpdateEvent({
      sessionId: "native",
      update: { sessionUpdate: "usage_update", used: 1500, size: 4000 },
    }).events.find((e) => e._tag === "UsageUpdated");
    assert.isDefined(event);
    const cached = Provider.contextUsage(t, event.usage, "cached");
    return Story.make({
      name: "cached-usage",
      coordinator: { threadId: t, tokenThreshold: 1000, rolloverOnCacheExpiry: false },
    })(
      Story.when(Thread.create(t)),
      Story.when(Thread.send(t, "plan")),
      Story.turnStarts(t),
      Story.emit(Provider.turnRunning(t, 1500)),
      Story.emit(Provider.turnCompleted(t)),
      Story.when(Thread.send(t, "rotate")),
      Story.turnStarts(t, /PROJECT_MAP/),
      Story.emit(cached),
      Story.emit(Provider.turnCompleted(t)),
      Story.advance("30 seconds"),
      Story.when(Thread.send(t, "within cooldown")),
      Story.turnStarts(t),
      Story.emit(Provider.turnRunning(t, 100)),
      Story.advance("1 second"),
      Story.emit(cached),
      Story.emit(Provider.turnCompleted(t)),
      Story.advance("6 minutes"),
      Story.when(Thread.send(t, "continue")),
      Story.turnStarts(t),
      Story.projection(t, (p) => assert.lengthOf(p.providerThreads, 2)),
    );
  });

  for (const command of ["/status", "/team.status now"]) {
    it.effect(`defers the threshold across ${command} until an ordinary message`, () => {
      const t = Thread.ref("slash");
      return Story.make({
        name: "slash",
        coordinator: { threadId: t, tokenThreshold: 1000, rolloverOnCacheExpiry: false },
      })(
        Story.when(Thread.create(t)),
        Story.when(Thread.send(t, "begin")),
        Story.turnStarts(t),
        Story.emit(Provider.turnRunning(t, 1500)),
        Story.emit(Provider.turnCompleted(t)),
        Story.when(Thread.send(t, command)),
        Story.turnStarts(t, command),
        Story.projection(t, ({ providerThreads }) => assert.lengthOf(providerThreads, 1)),
        Story.emit(Provider.turnCompleted(t)),
        Story.when(Thread.send(t, "next")),
        Story.turnStarts(t, /PROJECT_MAP.*next/s),
        Story.projection(t, ({ providerThreads }) => assert.lengthOf(providerThreads, 2)),
      );
    });
  }

  for (const [window, length] of [
    [8192, 4],
    [16384, 3900],
    [8192, 3900],
  ] as const) {
    it.effect(
      `boots a ${window}-token rollover with standing context before a ${length}-character request`,
      () => {
        const t = Thread.ref("small");
        return Story.make({
          name: "small-window",
          providers: { codex: { modelContextWindow: window } },
          coordinator: { threadId: t, tokenThreshold: 1000, rolloverOnCacheExpiry: false },
        })(
          Story.when(Thread.create(t)),
          Story.when(Thread.send(t, "begin")),
          Story.turnStarts(t, /VERIFY_FIRST.*PROJECT_MAP.*begin/s),
          Story.emit(Provider.turnRunning(t, 1500)),
          Story.emit(Provider.assistantMessage(t, "PRIOR_RESULT")),
          Story.emit(Provider.turnCompleted(t)),
          Story.when(Thread.send(t, "X".repeat(length))),
          Story.turnStarts(t, (text) => {
            assert.isAtMost(Buffer.byteLength(JSON.stringify(text)), window / 2);
            assert.match(text, /VERIFY_FIRST.*PROJECT_MAP.*You are the project coordinator/s);
            if (window / 2 - length > 2000) assert.match(text, /PRIOR_RESULT.*XXXX$/s);
            else assert.match(text, /X+.*\[truncated\].*t3_thread_read.*X+$/s);
          }),
          Story.emit(Provider.turnCompleted(t)),
          Story.projection(t, ({ runs, providerThreads, messages }) => {
            assert.isTrue(messages.some((message) => message.text === "X".repeat(length)));
            assert.notEqual(runs[0]?.providerThreadId, runs[1]?.providerThreadId);
            assert.isDefined(
              providerThreads.find((row) => row.id === runs[1]?.providerThreadId)
                ?.projectContextRevision,
            );
          }),
          Story.when(Thread.send(t, "another")),
          Story.turnStarts(
            t,
            window === 8192 && length === 3900 ? /PRIOR_RESULT.*another$/s : "another",
          ),
          Story.emit(Provider.turnCompleted(t)),
          Story.when(Thread.send(t, "one more")),
          Story.turnStarts(t, "one more"),
        );
      },
    );
  }

  it.effect("makes room for standing context on the first turn of a crowded rollover", () => {
    const t = Thread.ref("retry-standing");
    return Story.make({
      name: "retry-standing",
      providers: { codex: { modelContextWindow: 8192 } },
      coordinator: { threadId: t, tokenThreshold: 1000, rolloverOnCacheExpiry: false },
    })(
      Story.when(Thread.create(t)),
      Story.when(Thread.send(t, "begin")),
      Story.turnStarts(t, /VERIFY_FIRST.*PROJECT_MAP/s),
      Story.emit(Provider.turnRunning(t, 1500)),
      Story.emit(Provider.assistantMessage(t, "BEFORE_ROTATION")),
      Story.emit(Provider.turnCompleted(t)),
      Story.when(Thread.send(t, "X".repeat(4020))),
      Story.turnStarts(t, (text) => {
        assert.match(text, /VERIFY_FIRST.*PROJECT_MAP.*X+.*t3_thread_read.*X+$/s);
        assert.isAtMost(Buffer.byteLength(JSON.stringify(text)), 4096);
      }),
      Story.emit(Provider.turnCompleted(t)),
      Story.projection(t, ({ runs, providerThreads }) => {
        assert.notEqual(runs[0]?.providerThreadId, runs[1]?.providerThreadId);
        assert.isDefined(
          providerThreads.find((row) => row.id === runs[1]?.providerThreadId)
            ?.projectContextRevision,
        );
      }),
      Story.when(Thread.send(t, "another")),
      Story.turnStarts(t, /^(?!.*VERIFY_FIRST).*BEFORE_ROTATION.*another$/s),
      Story.emit(Provider.turnCompleted(t)),
      Story.when(Thread.send(t, "one more")),
      Story.turnStarts(t, "one more"),
    );
  });

  it.effect("retries incomplete standing rules when a shorter request leaves room", () => {
    const t = Thread.ref("partial");
    return Story.make({
      name: "partial-standing",
      projectInstructions: "RULE ".repeat(100) + "END_RULE",
      providers: { codex: { modelContextWindow: 8192 } },
      coordinator: { threadId: t, tokenThreshold: 1000, rolloverOnCacheExpiry: false },
    })(
      Story.when(Thread.create(t), Thread.send(t, "X".repeat(3900))),
      Story.turnStarts(t, (text) => {
        assert.match(text, /RULE .*\[truncated\].*PROJECT_MAP.*XXXX$/s);
        assert.notInclude(text, "END_RULE");
        assert.isAtMost(Buffer.byteLength(JSON.stringify(text)), 4096);
      }),
      Story.emit(Provider.turnCompleted(t)),
      Story.projection(t, ({ providerThreads }) =>
        assert.isUndefined(providerThreads[0]?.projectContextRevision),
      ),
      Story.when(Thread.send(t, "continue")),
      Story.turnStarts(t, /RULE .*END_RULE.*PROJECT_MAP.*continue$/s),
      Story.emit(Provider.turnCompleted(t)),
      Story.projection(t, ({ providerThreads }) =>
        assert.isDefined(providerThreads[0]?.projectContextRevision),
      ),
      Story.when(Thread.send(t, "done")),
      Story.turnStarts(t, "done"),
    );
  });

  it.effect(
    "preserves literal filesystem paths in both standing files and the Codex prompt",
    () => {
      const t = Thread.ref("paths");
      const instruction = "Use /workspace as the root and read /README.md before starting.";
      return Story.make({
        name: "literal-paths",
        defaultModel: codexModel,
        coordinator: { threadId: t, tokenThreshold: 7000, rolloverOnCacheExpiry: false },
        projectInstructions: instruction,
        projectMemory: instruction,
      })(
        Story.when(Thread.create(t), Thread.send(t, "Review /workspace and /README.md")),
        Story.turnStarts(t, (text) => {
          assert.lengthOf(text.split(instruction), 3);
          assert.include(text, "Review /workspace and /README.md");
          assert.notInclude(text, "\u2060");
        }),
      );
    },
  );

  it.effect(
    "quotes native commands in standing files and worker reports before sending them",
    () => {
      const lead = Thread.ref("lead");
      const worker = Thread.ref("worker");
      return Story.make({
        name: "quoted-project-context",
        coordinator: { threadId: lead, tokenThreshold: 1000, rolloverOnCacheExpiry: false },
        projectInstructions: "Goals /goal",
        projectMemory: "Swarms /swarm",
      })(
        Story.when(Thread.create(lead), Thread.send(lead, "plan")),
        Story.turnStarts(lead, /Goals \/\u2060goal.*Swarms \/\u2060swarm.*plan$/su),
        Story.emit(Provider.turnRunning(lead, 1500)),
        Story.when(Thread.delegate(lead, "review", { as: worker })),
        Story.turnStarts(worker, /Goals \/\u2060goal.*Swarms \/\u2060swarm.*review$/su),
        Story.emit(Provider.assistantMessage(worker, "Agent teams /teamwork")),
        Story.emit(Provider.turnCompleted(worker)),
        Story.call(Provider.steerTurn, { threadId: lead, text: /Agent teams \/\u2060teamwork/u }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.turnCompleted(lead)),
        Story.when(Thread.send(lead, "status")),
        Story.turnStarts(lead, (text) => {
          assert.match(
            text,
            /Goals \/\u2060goal.*Swarms \/\u2060swarm.*Active and recent workers.*Agent teams \/\u2060teamwork/su,
          );
          assert.notMatch(text, /(?:^|\s)\/(?:goal|swarm|teamwork)\b/u);
        }),
      );
    },
  );

  it.effect(
    "bounds initial project instructions by the model window and keeps the memory index",
    () => {
      const t = Thread.ref("small-initial");
      return Story.make({
        name: "small-initial",
        projectInstructions: "RULE ".repeat(12000),
        providers: { codex: { modelContextWindow: 8192 } },
        coordinator: { threadId: t, tokenThreshold: 1000, rolloverOnCacheExpiry: false },
      })(
        Story.when(Thread.create(t)),
        Story.when(Thread.send(t, "begin")),
        Story.turnStarts(
          t,
          /^(?=.{1,4096}$).*RULE .*truncated.*PROJECT_MAP.*You are the project coordinator.*begin$/s,
        ),
        Story.emit(Provider.turnCompleted(t)),
        Story.when(Thread.send(t, "continue")),
        Story.turnStarts(t, "continue"),
      );
    },
  );

  for (const defer of [false, true]) {
    it.effect(
      `retains ${defer ? "deferred" : "current"} coordinator usage across fresh scheduled work`,
      () => {
        const t = Thread.ref("scheduled");
        return Story.make({
          name: "scheduled-rollover",
          coordinator: { threadId: t, tokenThreshold: 1000, rolloverOnCacheExpiry: false },
        })(
          Story.when(Thread.create(t)),
          Story.when(Thread.send(t, "begin")),
          Story.turnStarts(t),
          Story.emit(Provider.turnRunning(t, 1500)),
          Story.emit(Provider.assistantMessage(t, "ORIGINAL_RESULT")),
          Story.emit(Provider.turnCompleted(t)),
          ...(defer
            ? [
                Story.when(Thread.send(t, "/status")),
                Story.turnStarts(t, "/status"),
                Story.emit(Provider.turnCompleted(t)),
              ]
            : []),
          Story.when(
            Thread.send(t, "check branches", {
              freshContext: true,
              scheduledTaskId: ScheduledTaskId.make("task:daily"),
            }),
          ),
          Story.turnStarts(t),
          Story.emit(Provider.assistantMessage(t, "checked")),
          Story.emit(Provider.turnCompleted(t)),
          Story.when(Thread.send(t, "ordinary")),
          Story.turnStarts(t, /VERIFY_FIRST.*PROJECT_MAP.*ORIGINAL_RESULT.*ordinary/s),
          Story.projection(t, ({ runs, providerThreads }) => {
            assert.lengthOf(providerThreads, 3);
            assert.notEqual(runs.at(-1)?.providerThreadId, runs[0]?.providerThreadId);
            assert.notEqual(runs.at(-1)?.providerThreadId, runs.at(-2)?.providerThreadId);
          }),
        );
      },
    );
  }

  it.effect("fits a 64,600-byte instruction file and handoff into a 65,536-token session", () => {
    const t = Thread.ref("large-instructions");
    return Story.make({
      name: "large-instructions",
      projectInstructions: "Follow the project specification. ".repeat(1900),
      providers: { codex: { modelContextWindow: 65536 } },
      coordinator: { threadId: t, tokenThreshold: 1000, rolloverOnCacheExpiry: false },
    })(
      Story.when(Thread.create(t)),
      Story.when(Thread.send(t, "begin")),
      Story.turnStarts(t, /Follow the project specification.*PROJECT_MAP.*begin/s),
      Story.emit(Provider.turnRunning(t, 1500)),
      Story.emit(Provider.assistantMessage(t, "PRIOR_RESULT")),
      Story.emit(Provider.turnCompleted(t)),
      Story.when(Thread.send(t, "next")),
      Story.turnStarts(
        t,
        /Follow the project specification.*truncated.*PROJECT_MAP.*PRIOR_RESULT.*next/s,
      ),
      Story.projection(t, ({ providerThreads }) => assert.lengthOf(providerThreads, 2)),
    );
  });

  it.effect(
    "uses the reported model window without carrying the retired session's occupancy",
    () => {
      const t = Thread.ref("reported-window");
      return Story.make({
        name: "reported-window",
        coordinator: { threadId: t, tokenThreshold: 6000, rolloverOnCacheExpiry: false },
      })(
        Story.when(Thread.create(t)),
        Story.when(Thread.send(t, "begin")),
        Story.turnStarts(t),
        Story.emit(Provider.assistantMessage(t, "earlier answer ".repeat(1200))),
        Story.emit(Provider.contextUsage(t, { usedTokens: 6500, maxTokens: 8192 })),
        Story.emit(Provider.turnCompleted(t)),
        Story.when(Thread.send(t, "next")),
        Story.turnStarts(t, /^(?=.{1,4096}$).*PROJECT_MAP.*Context handoff.*next$/s),
        Story.projection(t, ({ runs }) =>
          assert.notEqual(runs[0]?.providerThreadId, runs[1]?.providerThreadId),
        ),
      );
    },
  );

  it.effect("keeps both explicitly selected queued messages on the new coordinator session", () => {
    const t = Thread.ref("explicit-queue");
    const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "test-model" };
    return Story.make({
      name: "explicit-queue",
      providers: { codex: { modelContextWindow: 8192 } },
      coordinator: { threadId: t, tokenThreshold: 1000, rolloverOnCacheExpiry: false },
    })(
      Story.when(Thread.create(t)),
      Story.when(Thread.send(t, "begin")),
      Story.turnStarts(t),
      Story.emit(Provider.turnRunning(t, 1500)),
      Story.when(Thread.queue(t, "X".repeat(4020), { modelSelection })),
      Story.when(Thread.queue(t, "second queued", { modelSelection })),
      Story.emit(Provider.assistantMessage(t, "BEFORE_ROTATION")),
      Story.emit(Provider.turnCompleted(t)),
      Story.turnStarts(t, (text) => {
        assert.match(text, /VERIFY_FIRST.*PROJECT_MAP.*X+.*t3_thread_read.*X+$/s);
        assert.isAtMost(Buffer.byteLength(JSON.stringify(text)), 4096);
      }),
      Story.emit(Provider.assistantMessage(t, "AFTER_ROTATION")),
      Story.emit(Provider.turnCompleted(t)),
      Story.turnStarts(t, /BEFORE_ROTATION.*second queued$/s),
      Story.projection(t, ({ runs }) => {
        const sessions = runs.map((run) => run.providerThreadId);
        assert.notEqual(sessions[0], sessions[1]);
        assert.deepEqual(sessions, [sessions[0], sessions[1], sessions[1]]);
      }),
    );
  });

  for (const deferred of ["none", "workers", "files"] as const) {
    it.effect(
      `delivers standing instructions and the worker report on rollover (deferred: ${deferred})`,
      () => {
        const lead = Thread.ref("coordinator");
        const child = Thread.ref("reviewer");
        const instructions = "RULE ".repeat(deferred === "files" ? 668 : 418) + "FINAL_RULE";
        const request = deferred === "none" ? "rotate" : "x".repeat(1680);
        return Story.make({
          name: "worker-recovery",
          coordinator: { threadId: lead, tokenThreshold: 1000, rolloverOnCacheExpiry: false },
          projectInstructions: instructions,
          providers: { codex: { modelContextWindow: 8192 } },
        })(
          Story.when(Thread.create(lead), Thread.send(lead, "begin")),
          Story.turnStarts(lead),
          Story.emit(Provider.turnRunning(lead, 1500)),
          Story.when(Thread.delegate(lead, "review", { as: child })),
          Story.turnStarts(child),
          Story.emit(Provider.assistantMessage(child, "Decision: accepted")),
          Story.emit(Provider.turnCompleted(child)),
          Story.call(Provider.steerTurn, { threadId: lead, delegatedCompletion: true }),
          Story.succeed(Provider.steerTurn),
          Story.emit(Provider.assistantMessage(lead, "PREVIOUS_RESULT")),
          Story.emit(Provider.turnCompleted(lead)),
          Story.when(Thread.send(lead, request)),
          Story.turnStarts(lead, (text) => {
            assert.isAtMost(Buffer.byteLength(JSON.stringify(text)), 4096);
            if (deferred === "files") {
              assert.include(text, "RULE ");
              assert.notInclude(text, "FINAL_RULE");
            } else assert.include(text, instructions);
            assert.include(text, "PROJECT_MAP");
            assert.include(text, request);
            if (deferred !== "workers")
              assert.match(
                text,
                /You are the project coordinator.*Active and recent workers.*Decision: accepted/s,
              );
          }),
          Story.emit(Provider.turnCompleted(lead)),
          Story.projection(lead, ({ providerThreads, runs }) => {
            assert.notEqual(runs[0]?.providerThreadId, runs[1]?.providerThreadId);
            const fresh = providerThreads.find((row) => row.id === runs[1]?.providerThreadId)!;
            if (deferred !== "none") {
              assert.isUndefined(fresh.projectContextRevision);
              assert.isDefined(fresh.projectContextPreviewRevision);
            } else assert.isDefined(fresh.projectContextRevision);
          }),
          Story.when(Thread.send(lead, "ordinary")),
          Story.turnStarts(lead, (text) => {
            assert.isAtMost(Buffer.byteLength(JSON.stringify(text)), 4096);
            if (deferred === "files") {
              assert.include(text, instructions);
              assert.notInclude(text, "Active and recent workers");
            } else if (deferred === "workers")
              assert.match(
                text,
                /You are the project coordinator.*Active and recent workers.*Decision: accepted.*ordinary$/s,
              );
            else assert.notInclude(text, "FINAL_RULE");
          }),
          Story.emit(Provider.turnCompleted(lead)),
          Story.when(Thread.send(lead, "done")),
          Story.turnStarts(lead, (text) => {
            assert.notInclude(text, "Active and recent workers");
            assert.notInclude(text, "FINAL_RULE");
            assert.match(text, /done$/);
          }),
        );
      },
    );
  }

  for (const window of [8192, 200000]) {
    it.effect(
      `includes worker status alongside large standing instructions once per ${window}-token session`,
      () => {
        const t = Thread.ref("lead");
        const worker = Thread.ref("reviewer");
        return Story.make({
          name: "large-worker",
          coordinator: { threadId: t, tokenThreshold: 1000, rolloverOnCacheExpiry: false },
          projectInstructions: "FIRST_RULE " + "abcdef ".repeat(6200) + "FINAL_RULE",
          providers: { codex: { modelContextWindow: window } },
        })(
          Story.when(Thread.create(t)),
          Story.when(Thread.send(t, "begin")),
          Story.turnStarts(t),
          Story.emit(Provider.turnRunning(t, 1500)),
          Story.when(Thread.delegate(t, "review", { as: worker })),
          Story.turnStarts(worker),
          Story.emit(Provider.assistantMessage(worker, "Decision: accepted")),
          Story.emit(Provider.turnCompleted(worker)),
          Story.call(Provider.steerTurn, { threadId: t, delegatedCompletion: true }),
          Story.succeed(Provider.steerTurn),
          Story.emit(Provider.assistantMessage(t, "DONE")),
          Story.emit(Provider.turnCompleted(t)),
          Story.when(Thread.send(t, "rotate")),
          Story.turnStarts(
            t,
            window === 200000
              ? /FIRST_RULE.*FINAL_RULE.*PROJECT_MAP.*You are the project coordinator.*Active and recent workers.*Decision: accepted.*DONE.*rotate$/s
              : /^(?=.{1,4096}$).*FIRST_RULE.*truncated.*PROJECT_MAP.*You are the project coordinator.*Active and recent workers.*Decision: accepted.*rotate$/s,
          ),
          Story.emit(Provider.turnCompleted(t)),
          Story.when(Thread.send(t, "ordinary")),
          Story.turnStarts(t, "ordinary"),
        );
      },
    );
  }

  it.effect("remembers a second threshold crossing through /status during cooldown", () => {
    const t = Thread.ref("cooldown");
    return Story.make({
      name: "cooldown",
      coordinator: { threadId: t, tokenThreshold: 1000, rolloverOnCacheExpiry: false },
    })(
      Story.when(Thread.create(t)),
      Story.when(Thread.send(t, "begin")),
      Story.turnStarts(t),
      Story.emit(Provider.turnRunning(t, 1500)),
      Story.emit(Provider.turnCompleted(t)),
      Story.when(Thread.send(t, "rotate")),
      Story.turnStarts(t, /PROJECT_MAP.*rotate/s),
      Story.emit(Provider.turnRunning(t, 1700)),
      Story.emit(Provider.turnCompleted(t)),
      Story.advance("45 seconds"),
      Story.when(Thread.send(t, "/status")),
      Story.turnStarts(t, "/status"),
      Story.emit(Provider.turnCompleted(t)),
      Story.projection(t, ({ providerThreads }) => assert.lengthOf(providerThreads, 2)),
      Story.advance("6 minutes"),
      Story.when(Thread.send(t, "next")),
      Story.turnStarts(t, /PROJECT_MAP.*next/s),
      Story.projection(t, ({ providerThreads }) => assert.lengthOf(providerThreads, 3)),
    );
  });

  it.effect.each(["threshold", "cache"] as const)(
    "rechecks deferred %s evidence after the coordinator policy changes",
    (reason) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const databaseLayer = SqlitePersistence.layerFromPath(
          path.join(yield* fs.makeTempDirectoryScoped(), "statev2.sqlite"),
        ).pipe(Layer.provide(NodeServices.layer));
        const t = Thread.ref("policy");
        const coordinator = {
          threadId: t,
          tokenThreshold: 1000,
          rolloverOnCacheExpiry: reason === "cache",
        };
        yield* Story.make({ name: "policy", databaseLayer, coordinator })(
          Story.when(Thread.create(t)),
          Story.when(Thread.send(t, "begin")),
          Story.turnStarts(t),
          Story.emit(
            reason === "cache"
              ? Provider.turnRunning(t, 100, "1970-01-01T00:00:10.000Z")
              : Provider.turnRunning(t, 1500),
          ),
          Story.emit(Provider.turnCompleted(t)),
          Story.advance("30 seconds"),
          Story.when(Thread.send(t, "/status")),
          Story.turnStarts(t, "/status"),
          Story.emit(Provider.turnCompleted(t)),
          Story.projection(t, ({ runs }) => {
            assert.equal(runs[1]?.deferredRolloverRunId, runs[0]?.id);
            assert.equal(
              runs[1]?.deferredRolloverUsage?.usedTokens,
              reason === "cache" ? 100 : 1500,
            );
          }),
        );
        yield* Effect.gen(function* () {
          const projects = yield* ProjectService.ProjectService;
          yield* projects.update({
            commandId: CommandId.make("policy:update"),
            projectId: ProjectId.make("project:policy"),
            coordinator: {
              threadId: t,
              tokenThreshold: reason === "threshold" ? 50000 : 1000,
              rolloverOnCacheExpiry: false,
            },
          });
        }).pipe(Effect.provide(makeMcpTestBaseLayer({ databaseLayer })));
        yield* Story.make({ name: "new-policy", databaseLayer })(
          Story.reconcile("startup"),
          Story.when(Thread.send(t, "next")),
          Story.turnStarts(t),
          Story.projection(t, ({ providerThreads, runs }) => {
            assert.lengthOf(providerThreads, 1);
            assert.isUndefined(runs.at(-1)?.deferredRolloverRunId);
          }),
        );
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("retains the completed root across a refused wake and SQLite reopen", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const databaseLayer = SqlitePersistence.layerFromPath(
        path.join(yield* fs.makeTempDirectoryScoped(), "statev2.sqlite"),
      ).pipe(Layer.provide(NodeServices.layer));
      const t = Thread.ref("refused-wake");
      yield* Story.make({
        name: "refused-wake",
        databaseLayer,
        coordinator: { threadId: t, tokenThreshold: 1000, rolloverOnCacheExpiry: false },
      })(
        Story.when(Thread.create(t)),
        Story.when(Thread.send(t, "begin")),
        Story.turnStarts(t),
        Story.emit(Provider.turnRunning(t, 1500)),
        Story.emit(Provider.turnCompleted(t)),
        Story.when(
          Thread.queue(t, "notice", {
            createdBy: "agent",
            creationSource: "server",
            notification: { source: { kind: "system" }, outcome: "completed", summary: "Done" },
          }),
        ),
        Story.call(Provider.startTurn, { threadId: t }),
        Story.fail(
          Provider.startTurn,
          Provider.startError("refused", { refusedBeforePrompt: true }),
        ),
        Story.runs(t, ["completed", "failed"]),
        Story.projection(t, ({ runs }) => {
          assert.equal(runs[1]?.deferredRolloverRunId, runs[0]?.id);
          assert.equal(runs[1]?.providerThreadId, runs[0]?.providerThreadId);
        }),
      );
      yield* Story.make({ name: "reopened", databaseLayer })(
        Story.reconcile("startup"),
        Story.when(Thread.send(t, "continue")),
        Story.turnStarts(t),
        Story.projection(t, ({ runs, providerThreads }) => {
          assert.lengthOf(providerThreads, 2);
          assert.notEqual(runs[2]?.providerThreadId, runs[0]?.providerThreadId);
          assert.isUndefined(runs[2]?.deferredRolloverNativeId);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("a deferred wake survives startup and a lightweight slash command", () => {
    const t = Thread.ref("deferred");
    return Story.make({
      name: "deferred",
      coordinator: { threadId: t, tokenThreshold: 1000, rolloverOnCacheExpiry: false },
    })(
      Story.when(Thread.create(t)),
      Story.when(Thread.send(t, "begin")),
      Story.turnStarts(t),
      Story.emit(Provider.turnRunning(t, 1500)),
      Story.emit(Provider.turnCompleted(t)),
      Story.when(
        Thread.queue(t, "notice", {
          createdBy: "agent",
          creationSource: "server",
          notification: { source: { kind: "system" }, outcome: "completed", summary: "Done" },
        }),
      ),
      Story.turnStarts(t),
      Story.emit(Provider.turnRunning(t, 100)),
      Story.emit(Provider.turnCompleted(t)),
      Story.reconcile("startup"),
      Story.when(Thread.send(t, "/status")),
      Story.turnStarts(t, "/status"),
      Story.emit(Provider.turnRunning(t, 150)),
      Story.emit(Provider.turnCompleted(t)),
      Story.when(Thread.send(t, "next")),
      Story.turnStarts(t, /PROJECT_MAP.*next/s),
      Story.projection(t, ({ providerThreads }) => assert.lengthOf(providerThreads, 2)),
    );
  });

  it.effect(
    "uses the newest native turn when a second turn crosses the threshold and the prompt starts with a path",
    () => {
      const t = Thread.ref("usage");
      return Story.make({
        name: "usage",
        coordinator: { threadId: t, tokenThreshold: 1000, rolloverOnCacheExpiry: false },
      })(
        Story.when(Thread.create(t)),
        Story.when(Thread.send(t, "begin")),
        Story.turnStarts(t, /PROJECT_MAP.*begin/s),
        Story.emit(Provider.turnRunning(t, 400)),
        Story.emit(Provider.turnCompleted(t)),
        Story.advance("1 minute"),
        Story.when(Thread.send(t, "second")),
        Story.turnStarts(t, "second"),
        Story.emit(Provider.turnRunning(t, 1500)),
        Story.emit(Provider.turnCompleted(t)),
        Story.when(Thread.send(t, "/workspace/src/index.ts is the file to review")),
        Story.turnStarts(t, /PROJECT_MAP.*index.ts is the file/s),
        Story.projection(t, ({ providerThreads }) => assert.lengthOf(providerThreads, 2)),
      );
    },
  );

  it.effect("retries project context after a refused or dropped prompt", () => {
    const t = Thread.ref("refusal");
    return Story.make({
      name: "refusal",
      coordinator: { threadId: t, tokenThreshold: 1000, rolloverOnCacheExpiry: false },
    })(
      Story.when(Thread.create(t)),
      Story.when(Thread.send(t, "begin")),
      Story.call(Provider.startTurn, { threadId: t, text: /VERIFY_FIRST.*PROJECT_MAP.*begin/s }),
      Story.fail(
        Provider.startTurn,
        Provider.startError("Prompt refused", { refusedBeforePrompt: true }),
      ),
      Story.runs(t, ["failed"]),
      Story.when(Thread.send(t, "retry")),
      Story.turnStarts(t, /VERIFY_FIRST.*PROJECT_MAP.*retry/s),
      Story.emit(Provider.turnInterrupted(t, { promptDropped: true })),
      Story.when(Thread.send(t, "again")),
      Story.turnStarts(t, /VERIFY_FIRST.*PROJECT_MAP.*again/s),
      Story.emit(Provider.turnCompleted(t)),
      Story.when(Thread.send(t, "next")),
      Story.turnStarts(t, "next"),
    );
  });

  const daily = { freshContext: true, scheduledTaskId: ScheduledTaskId.make("task:daily") };

  for (const enabled of [false, true]) {
    it.effect(`rechecks persisted prompt cache expiry after startup (enabled: ${enabled})`, () => {
      const threadId = Thread.ref("cache-coordinator");
      const coordinate = Story.make({
        name: "cache-expiry",
        coordinator: { threadId, tokenThreshold: 50000, rolloverOnCacheExpiry: enabled },
      });
      return coordinate(
        Story.when(Thread.create(threadId)),
        Story.when(Thread.send(threadId, "prepare")),
        Story.turnStarts(threadId, /prepare/),
        Story.emit(Provider.turnRunning(threadId, 1000, "1970-01-01T00:01:00.000Z")),
        Story.emit(Provider.assistantMessage(threadId, "EARLIER")),
        Story.emit(Provider.turnCompleted(threadId)),
        Story.advance("2 minutes"),
        Story.reconcile("startup"),
        Story.when(Thread.send(threadId, "resume")),
        Story.turnStarts(threadId, enabled ? /PROJECT_MAP.*EARLIER.*resume/s : "resume"),
        Story.projection(threadId, ({ providerThreads }) =>
          assert.lengthOf(providerThreads, enabled ? 2 : 1),
        ),
      );
    });
  }

  it.effect("a coordinator waits for the active turn before rolling queued work", () => {
    const threadId = Thread.ref("queue-coordinator");
    const coordinate = Story.make({
      name: "queued-rollover",
      coordinator: { threadId, tokenThreshold: 1000, rolloverOnCacheExpiry: false },
    });
    return coordinate(
      Story.when(Thread.create(threadId)),
      Story.when(Thread.send(threadId, "prepare")),
      Story.turnStarts(threadId, /prepare/),
      Story.emit(Provider.turnRunning(threadId, 1500)),
      ...Array.from({ length: 16 }, (_, i) =>
        Story.when(Thread.send(threadId, `/workspace/src/index.ts queued ${i}`)),
      ),
      Story.projection(threadId, ({ providerThreads }) => assert.lengthOf(providerThreads, 1)),
      Story.emit(Provider.assistantMessage(threadId, "READY")),
      Story.emit(Provider.turnCompleted(threadId)),
      Story.turnStarts(threadId, /PROJECT_MAP.*READY.*index.ts queued 0/s),
      Story.projection(threadId, ({ runs }) =>
        assert.notEqual(runs[0]?.providerThreadId, runs[1]?.providerThreadId),
      ),
    );
  });

  const askToDelete = (t: ThreadId): ProviderEventBuilder => {
    const request = Provider.userInputRequest(t, { id: "ask", responseMode: "message" });
    const questions = [{ id: "q", header: "Clean up", question: "Delete these?", options: [] }];
    return {
      ...request,
      build: (turn, ctx) =>
        Effect.map(request.build(turn, ctx), (built) => ({
          ...built,
          events: built.events.map((event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "user_input_request"
              ? { ...event, turnItem: { ...event.turnItem, questions } }
              : event,
          ),
        })),
    };
  };

  const scheduledRunAsks = (t: ThreadId) =>
    [
      Story.runningTurn(t, "plan the release"),
      Story.emit(Provider.turnCompleted(t)),
      Story.when(Thread.send(t, "check the branches", daily)),
      Story.turnStarts(t, /check the branches/),
      Story.emit(askToDelete(t)),
      Story.emit(Provider.assistantMessage(t, "REPORT_1")),
      Story.emit(Provider.turnCompleted(t)),
    ] as const;

  it.effect(
    "[#63583] the answer to a scheduled run's question continues the session that asked",
    () => {
      const t = Thread.ref("scheduled-ask");
      return story(
        ...scheduledRunAsks(t),
        Story.when(Thread.respond(t, "ask", { answers: { q: "Yes" } })),
        Story.turnStarts(t, /Delete these\?\nYes$/),
        Story.projection(t, ({ runs }) => {
          assert.equal(runs[2]?.providerThreadId, runs[1]?.providerThreadId);
        }),
      );
    },
  );

  it.effect("[#63583] the answer to a scheduled run's question does not quote a later run", () => {
    const t = Thread.ref("scheduled-ask-rerun");
    return story(
      ...scheduledRunAsks(t),
      Story.when(Thread.send(t, "check the branches", daily)),
      Story.turnStarts(t, /check the branches/),
      Story.emit(Provider.assistantMessage(t, "REPORT_2")),
      Story.emit(Provider.turnCompleted(t)),
      Story.when(Thread.respond(t, "ask", { answers: { q: "Yes" } })),
      Story.turnStarts(t, /^(?![\s\S]*REPORT_2)[\s\S]*Delete these\?\nYes$/),
    );
  });

  it.effect(
    "[#63583] an answer given during a conversation turn waits for the session that asked",
    () => {
      const t = Thread.ref("scheduled-ask-busy");
      return story(
        ...scheduledRunAsks(t),
        Story.when(Thread.send(t, "keep planning")),
        Story.turnStarts(t, /keep planning$/),
        Story.when(Thread.respond(t, "ask", { answers: { q: "Yes" } })),
        Story.emit(Provider.turnCompleted(t)),
        Story.turnStarts(t, /Delete these\?\nYes$/),
        Story.emit(Provider.assistantMessage(t, "Deleted A. Delete B too?")),
        Story.emit(Provider.turnCompleted(t)),
        // The conversation never saw the session's reply, so a bare "yes" needs it quoted.
        Story.when(Thread.send(t, "yes")),
        Story.turnStarts(t, /Deleted A\. Delete B too\?[\s\S]*User message:\nyes$/),
        Story.projection(t, ({ runs }) => {
          assert.equal(runs[3]?.providerThreadId, runs[1]?.providerThreadId);
          assert.equal(runs[4]?.providerThreadId, runs[0]?.providerThreadId);
        }),
      );
    },
  );

  it.effect("[#63583] resuming a stopped answer turn stays on the session that asked", () => {
    const t = Thread.ref("scheduled-ask-resume");
    return story(
      ...scheduledRunAsks(t),
      Story.when(Thread.respond(t, "ask", { answers: { q: "Yes" } })),
      Story.turnStarts(t, /Delete these\?\nYes$/),
      Story.emit(Provider.turnInterrupted(t, { promptDropped: true })),
      Story.when(Thread.continue(t)),
      Story.turnStarts(t, /Delete these\?\nYes$/),
      Story.projection(t, ({ runs }) => {
        assert.equal(runs[3]?.providerThreadId, runs[1]?.providerThreadId);
      }),
    );
  });

  it.effect("keeps the scheduled question through a refused reply until acceptance", () => {
    const t = Thread.ref("scheduled-question");
    return story(
      Story.runningTurn(t, "Check the draft"),
      Story.emit(Provider.assistantMessage(t, "Should I publish the draft?")),
      Story.emit(Provider.turnCompleted(t)),
      Story.when(
        Thread.send(t, "Check the build", {
          freshContext: true,
          scheduledTaskId: ScheduledTaskId.make("task:build"),
        }),
      ),
      Story.turnStarts(t, /Check the build/),
      Story.emit(Provider.assistantMessage(t, "Should I retry the build?")),
      Story.emit(Provider.turnCompleted(t)),
      Story.when(Thread.send(t, "yes")),
      Story.call(codex.startTurn, {
        threadId: t,
        text: /Should I retry the build\?[\s\S]*User message:\nyes$/,
      }),
      Story.fail(
        codex.startTurn,
        Provider.startError("rate limit exceeded", { refusedBeforePrompt: true }),
      ),
      Story.runs(t, ["completed", "completed", "failed"]),
      Story.when(Thread.send(t, "yes")),
      Story.turnStarts(t, /Should I retry the build\?[\s\S]*yes$/),
      // Delivery is the first write of a retry handoff, so it must carry the body.
      Story.projection(t, ({ contextHandoffs }) => {
        assert.equal(contextHandoffs.at(-1)?.delivery?.status, "inline");
        assert.isNotEmpty(contextHandoffs.at(-1)?.history?.messages ?? []);
      }),
      Story.emit(Provider.assistantMessage(t, "Which action do you mean?")),
      Story.emit(Provider.turnCompleted(t)),
      Story.when(Thread.send(t, "Retry the build")),
      Story.turnStarts(t, "Retry the build"),
      Story.emit(Provider.turnCompleted(t)),
      Story.projection(t, ({ runs }) => {
        assert.notEqual(runs[0]?.providerThreadId, runs[1]?.providerThreadId);
        assert.equal(runs[0]?.providerThreadId, runs[2]?.providerThreadId);
        assert.equal(runs[0]?.providerThreadId, runs[3]?.providerThreadId);
        assert.equal(runs[0]?.providerThreadId, runs[4]?.providerThreadId);
      }),
    );
  });

  it.effect("hands conversation context to the new provider and back again across switches", () => {
    const t1 = Thread.ref("round-trip-switch");
    return story(
      Story.runningTurn(t1, "investigate memory leak"),
      Story.emit(Provider.assistantMessage(t1, "Found leak in cache.ts")),
      Story.emit(Provider.turnCompleted(t1)),

      // Switch Codex -> Claude: old Codex thread unloads, Claude receives the Codex handoff context.
      Story.when(Thread.switchProvider(t1, claudeModel)),
      Story.when(Thread.send(t1, "patch cache.ts")),
      Story.call(codex.unloadThread, { threadId: t1 }),
      Story.succeed(codex.unloadThread),
      Story.turnStarts(t1, /Found leak in cache\.ts[\s\S]*patch cache\.ts/, {
        provider: claude,
        model: "claude-sonnet-4-6",
      }),
      Story.emit(Provider.assistantMessage(t1, "Patched cache.ts cleanly")),
      Story.emit(Provider.turnCompleted(t1)),

      // Switch Claude -> Codex: Claude unloads, Codex receives Claude's summary.
      Story.when(Thread.switchProvider(t1, codexModel)),
      Story.when(Thread.send(t1, "verify patch")),
      Story.call(claude.unloadThread, { threadId: t1 }),
      Story.succeed(claude.unloadThread),
      Story.turnStarts(t1, /Patched cache\.ts cleanly[\s\S]*verify patch/, {
        provider: codex,
        model: "gpt-5.4",
      }),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed", "completed", "completed"]),
    );
  });

  it.effect(
    "[#64439] the handoff ends its sources with the model used right before the switch",
    () => {
      const t = Thread.ref("model-return-switch");
      const miniModel = { ...codexModel, model: "gpt-5.4-mini" };
      return story(
        Story.runningTurn(t, "first"),
        Story.emit(Provider.turnCompleted(t)),
        Story.when(Thread.switchProvider(t, miniModel)),
        Story.when(Thread.send(t, "second")),
        Story.turnStarts(t, /second/),
        Story.emit(Provider.turnCompleted(t)),
        Story.when(Thread.switchProvider(t, codexModel)),
        Story.when(Thread.send(t, "third")),
        Story.turnStarts(t, /third/),
        Story.emit(Provider.turnCompleted(t)),
        Story.when(Thread.switchProvider(t, claudeModel)),
        Story.when(Thread.send(t, "fourth")),
        Story.call(codex.unloadThread, { threadId: t }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(t, /fourth/, { provider: claude, model: "claude-sonnet-4-6" }),
        Story.emit(Provider.turnCompleted(t)),
        Story.projection(t, ({ runs, turnItems }) => {
          assert.deepEqual(
            runs.map((run) => run.modelSelection.model),
            ["gpt-5.4", "gpt-5.4-mini", "gpt-5.4", "claude-sonnet-4-6"],
          );
          const handoff = turnItems.find((item) => item.type === "handoff");
          assert(handoff?.type === "handoff");
          assert.equal(handoff.fromModelSelections?.at(-1)?.model, "gpt-5.4");
        }),
      );
    },
  );

  it.effect("reads only the newest tool items of a long history for the new provider", () => {
    const t1 = Thread.ref("long-history-switch");
    const command = (index: number) =>
      Provider.commandItem(t1, {
        id: `command-${index}`,
        command: `step ${index}`,
        status: "completed",
      });
    return story(
      Story.runningTurn(t1, "run every step"),
      ...Array.from({ length: 300 }, (_, index) => Story.emit(command(index))),
      Story.emit(Provider.assistantMessage(t1, "All steps passed")),
      Story.emit(Provider.turnCompleted(t1)),
      Story.when(Thread.switchProvider(t1, claudeModel)),
      Story.when(Thread.send(t1, "summarize")),
      Story.call(codex.unloadThread, { threadId: t1 }),
      Story.succeed(codex.unloadThread),
      Story.turnStarts(t1, /run every step[\s\S]*step 299\n[\s\S]*All steps passed/, {
        provider: claude,
        model: "claude-sonnet-4-6",
      }),
      Story.projection(t1, ({ contextHandoffs, runs }) => {
        const history = contextHandoffs.at(-1)?.history;
        assert.isDefined(history);
        // Every item is still accounted for; the unread ones are covered by their run, not by ID.
        assert.equal(history.messages.length + history.omittedItems, 302);
        assert.equal(history.omittedItems - (history.omittedItemIds?.length ?? 0), 300 - 256);
        assert.deepEqual(
          history.omittedRuns?.map((run) => run.runId),
          [runs[0]!.id],
        );
      }),
      Story.emit(Provider.turnCompleted(t1)),
    );
  });

  it.effect(
    "a retry carries messages added to a run after its restart handoff left items out",
    () => {
      const t1 = Thread.ref("restart-then-retry");
      return story(
        Story.runningTurn(t1, "run every step"),
        ...Array.from({ length: 300 }, (_, index) =>
          Story.emit(
            Provider.commandItem(t1, {
              id: `restart-command-${index}`,
              command: `step ${index}`,
              status: "completed",
            }),
          ),
        ),
        // The restart keeps the run, so its handoff and the later steer share one run ID.
        Story.when(Thread.restart(t1, "continue on Claude", { modelSelection: claudeModel })),
        Story.turnInterrupts(t1),
        Story.call(codex.unloadThread, { threadId: t1 }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(t1, /run every step[\s\S]*continue on Claude/, { provider: claude }),
        Story.when(Thread.restart(t1, "SKIP_THE_LINTER", { modelSelection: claudeModel })),
        Story.turnInterrupts(t1, { provider: claude }),
        Story.call(claude.startTurn, { threadId: t1, text: /SKIP_THE_LINTER/ }),
        Story.fail(
          claude.startTurn,
          Provider.startError("rate limit exceeded", { refusedBeforePrompt: true }),
        ),
        Story.runs(t1, ["failed"]),
        Story.when(Thread.send(t1, "go on")),
        Story.turnStarts(t1, /SKIP_THE_LINTER[\s\S]*go on/, { provider: claude }),
        Story.emit(Provider.turnCompleted(t1)),
      );
    },
  );

  it.effect(
    "a queued message steered onto another provider hands over every run in context",
    () => {
      const t1 = Thread.ref("promote-across-providers");
      return story(
        Story.when(Thread.create(t1)),
        // The handoff picks its runs from the fresh session on, so a run left unread is lost.
        ...["first", "second", "third"].flatMap((name, index) => [
          Story.when(Thread.send(t1, `${name} request`, index === 0 ? { freshContext: true } : {})),
          Story.turnStarts(t1, new RegExp(`${name} request`)),
          Story.emit(Provider.assistantMessage(t1, `${name} reply`)),
          Story.emit(Provider.turnCompleted(t1)),
        ]),
        Story.when(Thread.send(t1, "active request")),
        Story.turnStarts(t1, /active request/),
        Story.when(Thread.queue(t1, "continue on Claude", { modelSelection: claudeModel })),
        Story.when(Thread.promoteQueued(t1)),
        Story.turnInterrupts(t1),
        Story.call(codex.unloadThread, { threadId: t1 }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(
          t1,
          /first reply[\s\S]*second reply[\s\S]*third reply[\s\S]*continue on Claude/,
          { provider: claude },
        ),
        Story.emit(Provider.turnCompleted(t1)),
      );
    },
  );

  const recording = ChatFileAttachment.make({
    type: "file",
    id: ChatAttachmentId.make("voice-note-12345678-1234-1234-1234-123456789abc"),
    name: "recording.wav",
    mimeType: "audio/wav",
    sizeBytes: 1,
  });

  it.effect("carries an unanswered voice note to the new provider after a usage limit", () => {
    const t1 = Thread.ref("limited-voice-note");
    return story(
      Story.when(Thread.create(t1)),
      Story.when(Thread.send(t1, "", { attachments: [recording] })),
      Story.turnStarts(t1, "", { provider: codex }),
      Story.emit(
        Provider.turnFailed(t1, { message: "429 Too Many Requests", class: "usage_limit" }),
      ),
      Story.runs(t1, ["failed"]),

      Story.when(Thread.switchProvider(t1, claudeModel)),
      Story.when(Thread.send(t1, "continue")),
      Story.call(codex.unloadThread, { threadId: t1 }),
      Story.succeed(codex.unloadThread),
      Story.call(claude.startTurn, {
        threadId: t1,
        text: /continue$/,
        attachments: ["recording.wav"],
      }),
      Story.succeed(claude.startTurn),
      Story.emit(Provider.turnRunning(t1)),
      // The provider drops the switched prompt, so the retry still owes the recording.
      Story.emit(Provider.turnInterrupted(t1, { promptDropped: true })),

      Story.when(Thread.send(t1, "retry")),
      Story.call(claude.startTurn, {
        threadId: t1,
        text: /retry$/,
        attachments: ["recording.wav"],
      }),
      Story.succeed(claude.startTurn),
      Story.emit(Provider.turnRunning(t1)),
      Story.emit(Provider.turnCompleted(t1)),

      // Once accepted, an unrelated question no longer carries it.
      Story.when(Thread.send(t1, "unrelated question")),
      Story.call(claude.startTurn, { threadId: t1, text: /unrelated question$/, attachments: [] }),
      Story.succeed(claude.startTurn),
      Story.emit(Provider.turnRunning(t1)),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["failed", "interrupted", "completed", "completed"]),
    );
  });

  it.effect("a merge-back with a switch does not resend a voice note a provider answered", () => {
    const parent = Thread.ref("merge-voice-parent");
    const child = Thread.ref("merge-voice-child");
    return story(
      Story.when(Thread.create(parent)),
      Story.when(Thread.send(parent, "", { attachments: [recording] })),
      Story.turnStarts(parent, "", { provider: codex }),
      Story.emit(
        Provider.turnFailed(parent, { message: "429 Too Many Requests", class: "usage_limit" }),
      ),

      Story.when(Thread.switchProvider(parent, claudeModel)),
      Story.when(Thread.send(parent, "continue")),
      Story.call(codex.unloadThread, { threadId: parent }),
      Story.succeed(codex.unloadThread),
      Story.call(claude.startTurn, { threadId: parent, attachments: ["recording.wav"] }),
      Story.succeed(claude.startTurn),
      Story.emit(Provider.turnRunning(parent)),
      Story.emit(Provider.turnCompleted(parent)),

      Story.when(Thread.fork(parent, child, { title: "Spike" })),
      Story.when(Thread.send(child, "explore")),
      Story.call(claude.forkThread, { threadId: child }),
      Story.succeed(claude.forkThread),
      Story.turnStarts(child, "explore", { provider: claude }),
      Story.emit(Provider.assistantMessage(child, "FORK_FINDINGS")),
      Story.emit(Provider.turnCompleted(child)),

      Story.when(Thread.switchProvider(parent, codexModel)),
      Story.when(Thread.send(parent, "text only")),
      Story.call(claude.unloadThread, { threadId: parent }),
      Story.succeed(claude.unloadThread),
      Story.call(codex.startTurn, { threadId: parent, attachments: [] }),
      Story.succeed(codex.startTurn),
      Story.emit(Provider.turnRunning(parent)),
      Story.emit(
        Provider.turnFailed(parent, { message: "429 Too Many Requests", class: "usage_limit" }),
      ),

      Story.when(Thread.mergeBack(child, parent)),
      Story.when(Thread.switchProvider(parent, claudeModel)),
      Story.when(Thread.send(parent, "apply the fork findings")),
      Story.call(codex.unloadThread, { threadId: parent }),
      Story.succeed(codex.unloadThread),
      Story.call(claude.startTurn, {
        threadId: parent,
        text: /FORK_FINDINGS[\s\S]*apply the fork findings$/,
        attachments: [],
      }),
      Story.succeed(claude.startTurn),
      Story.emit(Provider.turnRunning(parent)),
      Story.emit(Provider.turnCompleted(parent)),
    );
  });

  it.effect(
    "finishes earlier queued turns on the current provider before handing context to a switched queued turn",
    () => {
      const t1 = Thread.ref("queued-before-switch");
      return story(
        Story.runningTurn(t1, "codex turn 1"),
        Story.when(Thread.queue(t1, "codex turn 2")),
        Story.when(Thread.queue(t1, "claude turn 3", { modelSelection: claudeModel })),
        Story.runs(t1, ["running", "queued", "queued"]),

        // Turn 1 completes -> turn 2 still runs on Codex first.
        Story.emit(Provider.assistantMessage(t1, "codex answer 1")),
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "codex turn 2", { provider: codex }),
        Story.emit(Provider.assistantMessage(t1, "codex answer 2")),
        Story.emit(Provider.turnCompleted(t1)),

        // Only after Codex finishes both turns does Codex unload and hand full context to Claude.
        Story.call(codex.unloadThread, { threadId: t1 }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(t1, /codex answer 2[\s\S]*claude turn 3/, {
          provider: claude,
          model: "claude-sonnet-4-6",
        }),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["completed", "completed", "completed"]),
      );
    },
  );

  it.effect(
    "changes the runtime mode during a run when only another provider's idle session detaches",
    () => {
      let claudeBusy = true;
      const fixedModeClaude = Story.make({
        name: "provider-switch-fixed-mode-claude",
        defaultModel: claudeModel,
        providers: {
          claude: {
            driver: "claudeAgent",
            capabilities: {
              sessions: {
                supportsRuntimeModeSwitchInSession: false,
                supportsMultipleProviderThreadsPerSession: false,
              },
            },
            hasPendingBackgroundWork: Effect.sync(() => claudeBusy),
          },
          codex: { driver: "codex" },
        },
      });
      const t1 = Thread.ref("runtime-mode-other-session");
      return fixedModeClaude(
        Story.runningTurn(t1, "claude turn 1"),
        Story.when(Thread.queue(t1, "codex turn 2", { modelSelection: codexModel })),
        // Claude's background work keeps its session bound while the queued handoff runs Codex.
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, /codex turn 2/, { provider: fixedModeClaude.providers.codex }),
        Story.projection(t1, () => {
          claudeBusy = false;
        }),
        Story.when(Thread.setRuntimeMode(t1, "approval-required")),
        Story.projection(t1, (p) => assert.equal(p.thread.runtimeMode, "approval-required")),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["completed", "completed"]),
      );
    },
  );

  it.effect(
    "starts a clean context boundary on freshContext and never leaks earlier runs to a later provider",
    () => {
      const t1 = Thread.ref("fresh-context-boundary");
      return story(
        Story.runningTurn(t1, "secret earlier turn"),
        Story.emit(Provider.assistantMessage(t1, "TOP_SECRET_EARLIER_CONTEXT")),
        Story.emit(Provider.turnCompleted(t1)),

        // Fresh context starts a clean boundary on Codex.
        Story.when(Thread.send(t1, "clean slate task", { freshContext: true })),
        Story.turnStarts(t1, "clean slate task", { provider: codex }),
        Story.emit(Provider.assistantMessage(t1, "Fresh answer only")),
        Story.emit(Provider.turnCompleted(t1)),

        // Switching to Claude after freshContext unloads both Codex threads and hands only post-boundary context.
        Story.when(Thread.switchProvider(t1, claudeModel)),
        Story.when(Thread.send(t1, "continue after fresh")),
        Story.call(codex.unloadThread, { threadId: t1 }),
        Story.succeed(codex.unloadThread),
        Story.call(codex.unloadThread, { threadId: t1 }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(t1, /Fresh answer only[\s\S]*continue after fresh/, { provider: claude }),
        Story.emit(Provider.turnCompleted(t1)),
        Story.projection(t1, (p) => {
          const handoff = p.contextHandoffs.at(-1);
          assert.isDefined(handoff);
          assert.notInclude(handoff.summaryText, "TOP_SECRET_EARLIER_CONTEXT");
          // Delivery events leave the body out; the stored record keeps it.
          assert.equal(handoff.delivery?.status, "inline");
          assert.include(handoff.summaryText, "Fresh answer only");
          assert.isNotEmpty(handoff.history?.messages ?? []);
          assert.isUndefined(handoff.bodyOmitted);
        }),
        Story.events(t1, (events) => {
          const written = events.flatMap((event) =>
            event.type === "context-handoff.updated" ? [event.payload] : [],
          );
          assert.deepEqual(
            written.map(({ delivery, history }) => [delivery?.status, history !== undefined]),
            [
              [undefined, true],
              ["pending", false],
              ["inline", false],
            ],
          );
        }),
      );
    },
  );

  it.effect(
    "applies a same-provider model change on the next turn without unloading the thread",
    () => {
      const t1 = Thread.ref("same-provider-model-change");
      const nextCodexModel = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.4-mini",
      };
      return story(
        Story.runningTurn(t1, "first"),
        Story.emit(Provider.turnCompleted(t1)),

        Story.when(Thread.setModel(t1, nextCodexModel)),
        Story.when(Thread.send(t1, "second on mini")),
        Story.turnStarts(t1, "second on mini", { provider: codex, model: "gpt-5.4-mini" }),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["completed", "completed"]),
      );
    },
  );

  it.effect(
    "[#62929] the first message after a fresh scheduled run on a new provider gets the conversation",
    () => {
      const t = Thread.ref("scheduled-reply");
      return story(
        Story.runningTurn(t, "plan the release"),
        Story.emit(Provider.assistantMessage(t, "CODEX_PLAN")),
        Story.emit(Provider.turnCompleted(t)),
        Story.when(Thread.switchProvider(t, claudeModel)),
        Story.when(
          Thread.send(t, "daily check", {
            freshContext: true,
            scheduledTaskId: ScheduledTaskId.make("task:daily"),
          }),
        ),
        Story.call(codex.unloadThread, { threadId: t }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(t, /daily check/, { provider: claude }),
        Story.emit(Provider.turnCompleted(t)),
        Story.when(Thread.send(t, "first reply")),
        Story.turnStarts(t, /CODEX_PLAN[\s\S]*first reply/, { provider: claude }),
      );
    },
  );

  it.effect(
    "[#62929] a message queued behind a fresh scheduled run on a new provider gets the conversation",
    () => {
      const t = Thread.ref("queued-reply");
      return story(
        Story.runningTurn(t, "plan the release"),
        Story.emit(Provider.assistantMessage(t, "CODEX_PLAN")),
        Story.emit(Provider.turnCompleted(t)),
        Story.when(Thread.switchProvider(t, claudeModel)),
        Story.when(
          Thread.send(t, "daily check", {
            freshContext: true,
            scheduledTaskId: ScheduledTaskId.make("task:daily"),
          }),
        ),
        Story.call(codex.unloadThread, { threadId: t }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(t, /daily check/, { provider: claude }),
        Story.when(Thread.queue(t, "queued reply")),
        Story.emit(Provider.turnCompleted(t)),
        Story.turnStarts(t, /CODEX_PLAN[\s\S]*queued reply/, { provider: claude }),
      );
    },
  );

  it.effect(
    "[#62929] queued messages that name their model do not follow a scheduled run queued ahead of them",
    () => {
      const t = Thread.ref("queued-behind-queued-schedule");
      return story(
        Story.runningTurn(t, "plan the release"),
        Story.when(
          Thread.queue(t, "daily check", {
            modelSelection: claudeModel,
            freshContext: true,
            scheduledTaskId: ScheduledTaskId.make("task:daily"),
          }),
        ),
        Story.when(Thread.queue(t, "queued reply", { modelSelection: claudeModel })),
        Story.when(Thread.queue(t, "second reply", { modelSelection: claudeModel })),
        Story.emit(Provider.assistantMessage(t, "CODEX_PLAN")),
        Story.emit(Provider.turnCompleted(t)),
        Story.call(codex.unloadThread, { threadId: t }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(t, /daily check/, { provider: claude }),
        Story.emit(Provider.turnCompleted(t)),
        Story.turnStarts(t, /CODEX_PLAN[\s\S]*queued reply/, { provider: claude }),
        Story.emit(Provider.turnCompleted(t)),
        Story.turnStarts(t, "second reply", { provider: claude }),
        Story.projection(t, (p) => {
          const runs = p.runs.toSorted((a, b) => a.ordinal - b.ordinal);
          assert.notEqual(runs[2]?.providerThreadId, runs[1]?.providerThreadId);
          assert.equal(runs[3]?.providerThreadId, runs[2]?.providerThreadId);
        }),
      );
    },
  );
});

describe("Spec: Turn Lifecycle, Runtime Requests & Provider Switch", () => {
  const story = Story.make({
    name: "turn-lifecycle",
    providers: {
      codex: { driver: "codex" },
      claude: { driver: "claudeAgent" },
    },
  });
  const { codex, claude } = story.providers;

  it.effect("routes the next turn to the new provider after provider.switch", () => {
    const t1 = Thread.ref("provider-switch");
    const claudeModel = {
      instanceId: ProviderInstanceId.make("claude"),
      model: "claude-sonnet-4-6",
    };
    return story(
      Story.runningTurn(t1, "start on codex"),
      Story.emit(Provider.assistantMessage(t1, "Codex reply")),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed"]),

      // Switch thread to Claude: old Codex thread unloads, then the next turn routes to Claude.
      Story.when(Thread.switchProvider(t1, claudeModel)),
      Story.when(Thread.send(t1, "continue on claude")),
      Story.call(codex.unloadThread, { threadId: t1 }),
      Story.succeed(codex.unloadThread),

      // Specifically assert Claude (and NOT Codex) receives the new turn with handoff context.
      Story.turnStarts(t1, /continue on claude/, { provider: claude, model: "claude-sonnet-4-6" }),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed", "completed"]),
    );
  });
});

/**
 * High-consequence regression guards migrated from legacy ProviderSwitch & ThreadFork suites.
 */
describe("Regressions: Provider Switch & Fork Recovery", () => {
  const codexModel = {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-5.4",
  };
  const claudeModel = {
    instanceId: ProviderInstanceId.make("claude"),
    model: "claude-sonnet-4-6",
  };

  const story = Story.make({
    name: "provider-switch-fork-regressions",
    defaultModel: codexModel,
    providers: {
      codex: { driver: "codex" },
      claude: { driver: "claudeAgent" },
    },
  });
  const { codex, claude } = story.providers;

  it.effect(
    "[PR #40670] preserves handoff context on the next turn when the first switched turn fails",
    () => {
      const t1 = Thread.ref("failed-first-handoff");
      return story(
        Story.runningTurn(t1, "analyze bug"),
        Story.emit(Provider.assistantMessage(t1, "ROOT_CAUSE_XYZ")),
        Story.emit(Provider.turnCompleted(t1)),

        Story.when(Thread.switchProvider(t1, claudeModel)),
        Story.when(Thread.send(t1, "fix xyz")),
        Story.call(codex.unloadThread, { threadId: t1 }),
        Story.succeed(codex.unloadThread),

        // First Claude turn fails before the provider accepts the prompt.
        Story.call(claude.startTurn, { threadId: t1, text: /ROOT_CAUSE_XYZ[\s\S]*fix xyz/ }),
        Story.fail(
          claude.startTurn,
          Provider.startError("rate limit exceeded", { refusedBeforePrompt: true }),
        ),
        Story.runs(t1, ["completed", "failed"]),

        // Retry on Claude still receives the Codex handoff context.
        Story.when(Thread.send(t1, "retry fix xyz")),
        Story.turnStarts(t1, /ROOT_CAUSE_XYZ[\s\S]*retry fix xyz/, { provider: claude }),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["completed", "failed", "completed"]),
      );
    },
  );

  it.effect(
    "[#22748] does not corrupt an active run when provider.switch is sent while a turn is running",
    () => {
      const t1 = Thread.ref("switch-while-running");
      return story(
        Story.runningTurn(t1, "still working on codex"),

        // Switching while a run is active is rejected rather than corrupting the live session.
        Story.when(Thread.switchProvider(t1, claudeModel)),
        Story.rejected("OrchestratorProviderSelectionBusyError"),

        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["completed"]),
      );
    },
  );

  it.effect(
    "[#58695] a provider another one compacted past starts a new session from the full handoff",
    () => {
      const t1 = Thread.ref("switch-back-after-compaction");
      return story(
        Story.runningTurn(t1, "read the big file"),
        Story.emit(Provider.assistantMessage(t1, "CODEX_FIRST_ANSWER")),
        Story.emit(Provider.turnCompleted(t1)),

        Story.when(Thread.switchProvider(t1, claudeModel)),
        Story.when(Thread.send(t1, "continue on claude")),
        Story.call(codex.unloadThread, { threadId: t1 }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(t1, /CODEX_FIRST_ANSWER[\s\S]*continue on claude/, { provider: claude }),
        Story.emit(
          Provider.turnItem(t1, {
            id: "compaction-claude",
            type: "compaction",
            driver: ProviderDriverKind.make("claudeAgent"),
            status: "completed",
          }),
        ),
        Story.emit(Provider.assistantMessage(t1, "CLAUDE_AFTER_COMPACTION")),
        Story.emit(Provider.turnCompleted(t1)),

        // Codex's own session still holds what Claude compacted away, so it is not resumed.
        Story.when(Thread.switchProvider(t1, codexModel)),
        Story.when(Thread.send(t1, "back on codex")),
        Story.call(claude.unloadThread, { threadId: t1 }),
        Story.succeed(claude.unloadThread),
        Story.turnStarts(
          t1,
          /CODEX_FIRST_ANSWER[\s\S]*CLAUDE_AFTER_COMPACTION[\s\S]*back on codex/,
          {
            provider: codex,
          },
        ),
        Story.emit(Provider.turnCompleted(t1)),
        Story.projection(t1, (p) => {
          const runs = p.runs.toSorted((left, right) => left.ordinal - right.ordinal);
          assert.notEqual(runs[2]?.providerThreadId, runs[0]?.providerThreadId);
          assert.equal(p.contextHandoffs.at(-1)?.strategy, "full_thread_summary");
        }),
      );
    },
  );

  it.effect(
    "[#58695] a compaction inside a fresh-session schedule run leaves the other provider's session resumable",
    () => {
      const t1 = Thread.ref("scheduled-compaction-switch-back");
      return story(
        Story.runningTurn(t1, "read the big file"),
        Story.emit(Provider.assistantMessage(t1, "CODEX_FIRST_ANSWER")),
        Story.emit(Provider.turnCompleted(t1)),

        Story.when(Thread.switchProvider(t1, claudeModel)),
        Story.when(Thread.send(t1, "continue on claude")),
        Story.call(codex.unloadThread, { threadId: t1 }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(t1, /CODEX_FIRST_ANSWER[\s\S]*continue on claude/, { provider: claude }),
        Story.emit(Provider.assistantMessage(t1, "CLAUDE_ANSWER")),
        Story.emit(Provider.turnCompleted(t1)),

        // The schedule's side conversation compacts; neither ordinary session did.
        Story.when(
          Thread.send(t1, "Check the build", {
            freshContext: true,
            scheduledTaskId: ScheduledTaskId.make("task:build"),
          }),
        ),
        Story.turnStarts(t1, /Check the build/, { provider: claude }),
        Story.emit(
          Provider.turnItem(t1, {
            id: "compaction-scheduled",
            type: "compaction",
            driver: ProviderDriverKind.make("claudeAgent"),
            status: "completed",
          }),
        ),
        Story.emit(Provider.turnCompleted(t1)),

        Story.when(Thread.switchProvider(t1, codexModel)),
        Story.when(Thread.send(t1, "back on codex")),
        Story.call(claude.unloadThread, { threadId: t1 }),
        Story.succeed(claude.unloadThread),
        Story.call(claude.unloadThread, { threadId: t1 }),
        Story.succeed(claude.unloadThread),
        Story.turnStarts(t1, /back on codex/, { provider: codex }),
        Story.emit(Provider.turnCompleted(t1)),
        Story.projection(t1, (p) => {
          const runs = p.runs.toSorted((left, right) => left.ordinal - right.ordinal);
          assert.equal(runs[3]?.providerThreadId, runs[0]?.providerThreadId);
        }),
      );
    },
  );

  it.effect(
    "[#58695] queued turns reserved before and after another provider's compaction share one new session",
    () => {
      const t1 = Thread.ref("queued-across-compaction");
      return story(
        Story.runningTurn(t1, "first on codex"),
        Story.emit(Provider.assistantMessage(t1, "CODEX_FIRST_ANSWER")),
        Story.emit(Provider.turnCompleted(t1)),

        Story.when(Thread.switchProvider(t1, claudeModel)),
        Story.when(Thread.send(t1, "long claude turn")),
        Story.call(codex.unloadThread, { threadId: t1 }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(t1, /long claude turn/, { provider: claude }),

        // Reserved on Codex's old session, then Claude compacts, then a second Codex turn queues.
        Story.when(Thread.queue(t1, "remember code 7319", { modelSelection: codexModel })),
        Story.emit(
          Provider.turnItem(t1, {
            id: "compaction-claude",
            type: "compaction",
            driver: ProviderDriverKind.make("claudeAgent"),
            status: "completed",
          }),
        ),
        Story.when(Thread.queue(t1, "what was the code", { modelSelection: codexModel })),
        Story.emit(Provider.assistantMessage(t1, "CLAUDE_AFTER_COMPACTION")),
        Story.emit(Provider.turnCompleted(t1)),

        Story.call(claude.unloadThread, { threadId: t1 }),
        Story.succeed(claude.unloadThread),
        Story.turnStarts(
          t1,
          /CODEX_FIRST_ANSWER[\s\S]*CLAUDE_AFTER_COMPACTION[\s\S]*remember code 7319/,
          {
            provider: codex,
          },
        ),
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "what was the code", { provider: codex }),
        Story.emit(Provider.turnCompleted(t1)),
        Story.projection(t1, (p) => {
          const runs = p.runs.toSorted((left, right) => left.ordinal - right.ordinal);
          assert.notEqual(runs[2]?.providerThreadId, runs[0]?.providerThreadId);
          assert.equal(runs[3]?.providerThreadId, runs[2]?.providerThreadId);
          assert.lengthOf(
            p.contextHandoffs.filter((handoff) => handoff.targetRunId === runs[3]?.id),
            0,
          );
        }),
      );
    },
  );

  it.effect(
    "preserves inherited parent history and side-chat context across provider switches, parent rewinds, dropped prompts, forks, and /clear",
    () => {
      const parent = Thread.ref("side-chat-switch-parent");
      const side = Thread.ref("side-chat-switch-child");
      const promoted = Thread.ref("side-chat-switch-promoted");
      return story(
        Story.runningTurn(parent, "gather constraints"),
        Story.emit(Provider.assistantMessage(parent, "PARENT_DECISION_ALPHA")),
        Story.emit(Provider.turnCompleted(parent)),

        Story.when(Thread.send(parent, "second parent step")),
        Story.turnStarts(parent, "second parent step"),
        Story.emit(Provider.assistantMessage(parent, "PARENT_TURN_TWO")),
        Story.emit(Provider.turnCompleted(parent)),

        // Side chat forks natively on Codex and keeps parent rows out of its own timeline.
        Story.when(Thread.fork(parent, side, { sideChat: true })),
        Story.when(Thread.send(side, "check side detail")),
        Story.call(codex.forkThread, { threadId: side }),
        Story.succeed(codex.forkThread),
        Story.turnStarts(
          side,
          /You are in a side chat beside the main thread\.[\s\S]*check side detail/,
        ),
        Story.emit(Provider.assistantMessage(side, "SIDE_ANSWER_BETA")),
        Story.emit(Provider.turnCompleted(side)),
        Story.projection(side, (p) => {
          assert.isFalse(p.visibleTurnItems.some((row) => row.visibility === "inherited"));
        }),

        // Rewinding the parent after the side chat forked must not drop the inherited parent run.
        Story.when(Thread.rollback(parent, 1, { restoreFiles: false })),
        Story.call(codex.rollbackThread, { threadId: parent }),
        Story.succeed(codex.rollbackThread),

        // A scheduled fresh-session run must not act as a /clear boundary or block side-chat
        // handoff redelivery when the side chat later switches providers.
        Story.when(
          Thread.send(side, "scheduled side check", {
            freshContext: true,
            scheduledTaskId: ScheduledTaskId.make("task:side-check"),
          }),
        ),
        Story.turnStarts(side, /scheduled side check/),
        Story.emit(Provider.assistantMessage(side, "SCHEDULED_SIDE_OK")),
        Story.emit(Provider.turnCompleted(side)),

        // Switching the side chat to Claude defers side-chat framing across a leading slash command
        // and hands over parent history, side chat turns, and framing on the first real prompt.
        Story.when(Thread.switchProvider(side, claudeModel)),
        Story.when(Thread.send(side, "/status")),
        Story.call(codex.unloadThread, { threadId: side }),
        Story.succeed(codex.unloadThread),
        Story.call(codex.unloadThread, { threadId: side }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(side, "/status", { provider: claude }),
        Story.emit(Provider.turnCompleted(side)),
        Story.projection(side, (p) => {
          const manual = p.contextHandoffs.find((h) => h.strategy === "manual_context");
          assert.isDefined(manual);
          assert.isUndefined(manual!.delivery);
        }),

        Story.when(Thread.send(side, "follow up on claude")),
        Story.turnStarts(
          side,
          /PARENT_DECISION_ALPHA[\s\S]*PARENT_TURN_TWO[\s\S]*SIDE_ANSWER_BETA[\s\S]*You are in a side chat beside the main thread\.[\s\S]*follow up on claude/,
          { provider: claude },
        ),
        // Dropping the switched prompt restores the side-chat context as pending for the next turn.
        Story.emit(Provider.turnInterrupted(side, { promptDropped: true })),
        Story.projection(side, (p) => {
          const manual = p.contextHandoffs.find((h) => h.strategy === "manual_context");
          assert.isDefined(manual);
          assert.isUndefined(manual!.delivery);
        }),

        Story.when(Thread.send(side, "retry on claude")),
        Story.turnStarts(
          side,
          /PARENT_DECISION_ALPHA[\s\S]*PARENT_TURN_TWO[\s\S]*SIDE_ANSWER_BETA[\s\S]*You are in a side chat beside the main thread\.[\s\S]*retry on claude/,
          { provider: claude },
        ),
        Story.emit(Provider.turnCompleted(side)),

        // Forking the side chat into a regular thread on another provider also keeps parent history.
        Story.when(Thread.fork(side, promoted, { title: "Promoted side chat" })),
        Story.when(Thread.switchProvider(promoted, codexModel)),
        Story.when(Thread.send(promoted, "continue as main thread")),
        Story.turnStarts(
          promoted,
          /PARENT_DECISION_ALPHA[\s\S]*PARENT_TURN_TWO[\s\S]*SIDE_ANSWER_BETA[\s\S]*continue as main thread/,
          { provider: codex },
        ),
        Story.emit(Provider.turnCompleted(promoted)),

        // /clear retires the active side-chat handoff so fresh context starts cleanly.
        Story.when(Thread.send(side, "fresh start", { freshContext: true })),
        Story.turnStarts(side, "fresh start", { provider: claude }),
        Story.emit(Provider.turnCompleted(side)),
        Story.projection(side, (p) => {
          const manual = p.contextHandoffs.find((h) => h.strategy === "manual_context");
          assert.equal(manual?.status, "superseded");
        }),
      );
    },
  );

  it.effect(
    "preserves inherited parent history when a natively forked side chat rewinds all local turns before switching providers",
    () => {
      const parent = Thread.ref("side-chat-rewind-switch-parent");
      const side = Thread.ref("side-chat-rewind-switch-child");
      return story(
        Story.runningTurn(parent, "gather constraints"),
        Story.emit(Provider.assistantMessage(parent, "PARENT_DECISION_ALPHA")),
        Story.emit(Provider.turnCompleted(parent)),

        Story.when(Thread.fork(parent, side, { sideChat: true })),
        Story.when(Thread.send(side, "first side question")),
        Story.call(codex.forkThread, { threadId: side }),
        Story.succeed(codex.forkThread),
        Story.turnStarts(
          side,
          /You are in a side chat beside the main thread\.[\s\S]*first side question/,
        ),
        Story.emit(Provider.assistantMessage(side, "SIDE_ANSWER_ROLLED_BACK")),
        Story.emit(Provider.turnCompleted(side)),

        // Rewinding the first side-chat message leaves zero non-rolled-back local runs.
        Story.when(Thread.rollback(side, 0, { restoreFiles: false })),
        Story.call(codex.rollbackThread, { threadId: side }),
        Story.succeed(codex.rollbackThread),

        // Switching providers before re-sending must still hand over parent history and side-chat
        // framing without replaying the rolled-back local turn.
        Story.when(Thread.switchProvider(side, claudeModel)),
        Story.when(Thread.send(side, "edited first question on claude")),
        Story.call(codex.unloadThread, { threadId: side }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(
          side,
          /^(?![\s\S]*SIDE_ANSWER_ROLLED_BACK)[\s\S]*PARENT_DECISION_ALPHA[\s\S]*You are in a side chat beside the main thread\.[\s\S]*edited first question on claude/,
          { provider: claude },
        ),
        Story.emit(Provider.turnCompleted(side)),
      );
    },
  );

  it.effect(
    "preserves inherited parent history when a queued explicit-model provider switch starts after rewinding all local side-chat turns",
    () => {
      const parent = Thread.ref("side-chat-queued-rewind-parent");
      const side = Thread.ref("side-chat-queued-rewind-child");
      return story(
        Story.runningTurn(parent, "gather constraints"),
        Story.emit(Provider.assistantMessage(parent, "PARENT_DECISION_ALPHA")),
        Story.emit(Provider.turnCompleted(parent)),

        Story.when(Thread.fork(parent, side, { sideChat: true })),
        Story.when(Thread.send(side, "first side question")),
        Story.call(codex.forkThread, { threadId: side }),
        Story.succeed(codex.forkThread),
        Story.turnStarts(
          side,
          /You are in a side chat beside the main thread\.[\s\S]*first side question/,
        ),

        // Queue a follow-up with an explicit Claude model selection while Codex is still running.
        Story.when(
          Thread.queue(side, "queued explicit claude question", { modelSelection: claudeModel }),
        ),

        // Stop Codex (holding the queue) and rewind all local turns, leaving the explicit-model
        // queued run intact.
        Story.when(Thread.stop(side)),
        Story.call(codex.interruptTurn, { threadId: side }),
        Story.succeed(codex.interruptTurn),
        Story.emit(Provider.turnInterrupted(side)),
        Story.when(Thread.rollback(side, 0, { restoreFiles: false })),
        Story.call(codex.rollbackThread, { threadId: side }),
        Story.succeed(codex.rollbackThread),

        // Starting the held explicit-model queued run must still hand over inherited parent history
        // and side-chat framing.
        Story.when(Thread.startQueued(side)),
        Story.call(codex.unloadThread, { threadId: side }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(
          side,
          /PARENT_DECISION_ALPHA[\s\S]*You are in a side chat beside the main thread\.[\s\S]*queued explicit claude question/,
          { provider: claude },
        ),
        Story.emit(Provider.turnCompleted(side)),
      );
    },
  );

  it.effect(
    "re-injects project instructions and memory after a rewind removes the delivering turn",
    () => {
      const t = Thread.ref("rewind-delivery");
      return Story.make({
        name: "rewind-delivery",
        coordinator: { threadId: t, tokenThreshold: 7000, rolloverOnCacheExpiry: false },
      })(
        Story.when(Thread.create(t), Thread.send(t, "first")),
        Story.turnStarts(t, /VERIFY_FIRST.*PROJECT_MAP.*first$/s),
        Story.emit(Provider.turnCompleted(t)),
        Story.projection(t, ({ providerThreads }) => {
          assert.isDefined(providerThreads[0]?.projectContextRevision);
        }),
        Story.when(Thread.send(t, "second")),
        Story.turnStarts(t, "second"),
        Story.emit(Provider.turnCompleted(t)),

        // Rewind to the thread start: the turn that received the project context is gone.
        Story.when(Thread.rollback(t, 0, { restoreFiles: false })),
        Story.call(Provider.rollbackThread, { threadId: t }),
        Story.succeed(Provider.rollbackThread),
        Story.projection(t, ({ providerThreads }) => {
          assert.isUndefined(providerThreads[0]?.projectContextRevision);
          assert.isUndefined(providerThreads[0]?.projectContextPreviewRevision);
        }),

        Story.when(Thread.send(t, "third")),
        Story.turnStarts(t, /VERIFY_FIRST.*PROJECT_MAP.*third$/s),
        Story.emit(Provider.turnCompleted(t)),
      );
    },
  );
});
