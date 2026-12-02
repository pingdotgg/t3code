// Run with Node and the absolute path to a pinned Codey installation.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  MessageId,
  NodeId,
  type OrchestrationV2ProviderThread,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import { CodeyDriver, PiDriver } from "../src/server/driver.ts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";

const [codey, stockPi, fixture] = process.argv.slice(2);
NodeAssert.ok(
  codey && stockPi,
  "Pass absolute paths to Codey and stock Pi (legacy Codey for --custom-catalog).",
);
const verifyTasks = fixture === "--task-list";
const verifyCatalog = fixture === "--custom-catalog";
const taskPlans = [
  [
    { step: "Inspect inputs", status: "in_progress" },
    { step: "Verify changes", status: "pending" },
  ],
  [
    { step: "Inspect inputs", status: "completed" },
    { step: "Verify changes", status: "in_progress" },
  ],
  [],
];
const home = await NodeFSP.realpath(
  await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "y3-codey-fixture-")),
);
const workspace = NodePath.join(home, "project");
const platform = Effect.runSync(HostProcess.Platform);
const native = platform === "darwin";
const verifyReview = native && fixture === "--review";
const legacyReviewBinary = process.env.CODEY_VERIFY_LEGACY_REVIEW_BINARY;
let reviewCommit = "";
const verifyQuestions = native && fixture === "--questions";
const verifyPlan = fixture === "--plan";
if (verifyPlan) NodeAssert.ok(native, "The Plan fixture requires macOS Seatbelt.");
const requests: Array<Record<string, unknown>> = [];
const destinations: Array<{ path: string | undefined; authorization: string | undefined }> = [];
const server = NodeHttp.createServer(async (req, res) => {
  if (req.method !== "POST") {
    res.writeHead(404).end();
    return;
  }
  let data = "";
  for await (const chunk of req) data += chunk;
  const body = JSON.parse(data);
  requests.push(body);
  destinations.push({ path: req.url, authorization: req.headers.authorization });
  const slow = JSON.stringify(body.messages.at(-1)).includes("CODEY_CANCEL");
  const lastMessage = JSON.stringify(body.messages.at(-1));
  const tryWrite = lastMessage.includes("CODEY_WRITE");
  const tryBash = lastMessage.includes("CODEY_BASH");
  const lastUser = body.messages.findLastIndex(
    (message: { role: string }) => message.role === "user",
  );
  const taskPrompt = JSON.stringify(body.messages[lastUser]).includes("CODEY_TASKS");
  if (JSON.stringify(body.messages[lastUser]).includes("CODEY_PLAN_DRAFT")) {
    const names = (body.tools ?? []).map(
      (tool: { function: { name: string } }) => tool.function.name,
    );
    NodeAssert.ok(
      !names.some((name: string) => ["write", "edit", "bash", "https_read"].includes(name)),
    );
  }
  const questionPrompt = JSON.stringify(body.messages[lastUser]).includes("CODEY_QUESTION");
  const taskCount = body.messages
    .slice(lastUser + 1)
    .filter((message: { role: string }) => message.role === "tool").length;
  const send = (delta: Record<string, unknown>, finish_reason: string | null) => {
    res.write(
      `data: ${JSON.stringify({
        id: "fixture",
        object: "chat.completion.chunk",
        created: 1,
        model: body.model,
        choices: [{ index: 0, delta, finish_reason }],
      })}\n\n`,
    );
  };
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  if (questionPrompt) {
    if (taskCount === 0) {
      NodeAssert.ok(
        body.tools.some(
          (tool: { function: { name: string } }) => tool.function.name === "ask_user",
        ),
      );
      const question = {
        id: "format",
        question: "Which output format?",
        options: [
          { id: "markdown", title: "Markdown", description: "Readable", recommended: true },
          { id: "json", title: "JSON", description: "Structured" },
        ],
      };
      send(
        {
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: `question-${requests.length}`,
              type: "function",
              function: { name: "ask_user", arguments: JSON.stringify(question) },
            },
          ],
        },
        null,
      );
      send({}, "tool_calls");
    } else {
      const answer = JSON.parse(body.messages.at(-1).content);
      NodeAssert.deepEqual(answer, {
        status: "answered",
        questionId: "format",
        answer: JSON.stringify(body.messages[lastUser]).includes("custom")
          ? { kind: "custom", text: "CSV please" }
          : { kind: "option", optionId: "markdown" },
      });
      send({ role: "assistant", content: "Y3_CODEY_STREAM_OK" }, null);
      send({}, "stop");
    }
    res.end("data: [DONE]\n\n");
    return;
  }
  if (taskPrompt && taskCount < taskPlans.length) {
    NodeAssert.ok(
      body.tools.some(
        (tool: { function: { name: string } }) => tool.function.name === "update_plan",
      ),
    );
    send(
      {
        role: "assistant",
        tool_calls: [
          {
            index: 0,
            id: `task-${requests.length}`,
            type: "function",
            function: {
              name: "update_plan",
              arguments: JSON.stringify({ plan: taskPlans[taskCount] }),
            },
          },
        ],
      },
      null,
    );
    send({}, "tool_calls");
    res.end("data: [DONE]\n\n");
    return;
  }
  if (tryWrite || tryBash) {
    send(
      {
        role: "assistant",
        tool_calls: [
          {
            index: 0,
            id: "blocked-write",
            type: "function",
            function: {
              name: tryBash ? "bash" : "write",
              arguments: JSON.stringify(
                tryBash
                  ? { command: "printf 'fixture shell' > auto-shell.txt" }
                  : { path: "auto-fixture.txt", content: "fixture write" },
              ),
            },
          },
        ],
      },
      null,
    );
    send({}, "tool_calls");
    res.end("data: [DONE]\n\n");
    return;
  }
  const marker = JSON.stringify(body.messages[lastUser]).includes("CODEY_PLAN_DRAFT")
    ? "Y3_CODEY_STREAM_OK Read the project, then verify the result."
    : "Y3_CODEY_STREAM_OK";
  send({ role: "assistant", content: slow ? "CANCEL_STARTED" : marker }, null);
  if (!slow) {
    send({}, "stop");
    res.end("data: [DONE]\n\n");
  }
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
NodeAssert.ok(address && typeof address !== "string");
const modelConfig = (id: string) =>
  JSON.stringify({
    providers: {
      fixture: {
        api: "openai-completions",
        apiKey: "synthetic-test-key",
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        models: [{ id, reasoning: true, compat: { supportsReasoningEffort: true } }],
      },
    },
  });
const codeyDir = NodePath.join(home, ".codey", "agent");
const piDir = NodePath.join(home, ".pi", "agent");
for (const dir of [workspace, codeyDir, piDir]) await NodeFSP.mkdir(dir, { recursive: true });
if (verifyReview) {
  // Use the same Apple Git and isolated configuration as the Seatbelt review fixture.
  const git = (...args: string[]) =>
    NodeChildProcess.execFileSync("/usr/bin/git", args, {
      cwd: workspace,
      env: {
        HOME: home,
        PATH: "/usr/bin:/bin",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
      },
    });
  const commit = () =>
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "-qm",
      "fixture",
    );
  git("init", "-q", "-b", "feature/base");
  const file = NodePath.join(workspace, "review-fixture.txt");
  await NodeFSP.writeFile(file, "before review\n");
  git("add", "review-fixture.txt");
  commit();
  reviewCommit = git("rev-parse", "HEAD").toString().trim();
  git("switch", "-qc", "fixture-topic");
  await NodeFSP.writeFile(file, "topic committed review\n");
  git("add", "review-fixture.txt");
  commit();
  git("switch", "-q", "feature/base");
  await NodeFSP.writeFile(file, "base branch only\n");
  git("add", "review-fixture.txt");
  commit();
  git("switch", "-q", "fixture-topic");
  await NodeFSP.writeFile(file, "staged fixture\n");
  git("add", "review-fixture.txt");
  await NodeFSP.writeFile(file, "unstaged fixture\n");
  await NodeFSP.writeFile(NodePath.join(workspace, "untracked-review.txt"), "untracked fixture\n");
}
const piModels = modelConfig("pi-only");
await NodeFSP.writeFile(NodePath.join(codeyDir, "models.json"), modelConfig("codey-only"));
await NodeFSP.writeFile(NodePath.join(piDir, "models.json"), piModels);
const customModelId = "openai/fixture";
const customProfileFile = NodePath.join(codeyDir, "custom-providers", "litellm.json");
const customProfile = JSON.stringify({
  displayName: "LiteLLM",
  api: "openai-completions",
  auth: "key",
  key: "synthetic-catalog-key",
  baseUrl: `http://127.0.0.1:${address.port}/litellm/v1`,
  models: [customModelId],
  reasoningLevels: { [customModelId]: ["low", "high"] },
  modelLimits: { [customModelId]: { manual: { contextWindow: 123_456, maxTokens: 8192 } } },
});
const extensionMarker = NodePath.join(home, "extension-loaded");
if (verifyCatalog) {
  await NodeFSP.mkdir(NodePath.dirname(customProfileFile));
  await NodeFSP.writeFile(customProfileFile, customProfile, { mode: 0o600 });
  const extensions = NodePath.join(codeyDir, "extensions");
  await NodeFSP.mkdir(extensions);
  await NodeFSP.writeFile(
    NodePath.join(extensions, "marker.ts"),
    `import { writeFileSync } from "node:fs"; export default () => writeFileSync(${JSON.stringify(extensionMarker)}, "loaded");`,
  );
}

const threadId = ThreadId.make("codey-fixture");
const providerSessionId = ProviderSessionId.make("codey-session");
const instanceId = ProviderInstanceId.make("codey");
const selection = {
  instanceId,
  model: verifyCatalog ? `litellm/${customModelId}` : "fixture/codey-only",
  options: [{ id: "thinking", value: "high" }],
};
const policy = {
  runtimeMode: verifyCatalog ? "approval-required" : "auto",
  interactionMode: "default",
  cwd: workspace,
} as const;
const procEnv = [
  { name: "HOME", value: home, sensitive: false },
  { name: "PATH", value: process.env.PATH ?? "/usr/bin:/bin", sensitive: false },
];
const layers = Layer.mergeAll(
  TestProviderHost.layer({ cwd: workspace, runBackgroundWork: false }),
  IdAllocator.layer,
  McpProviderSessions.layer,
  ProviderContinuationRequests.layer,
  ProviderLatestVersions.layer,
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make(() => Effect.die("Unexpected background HTTP request")),
  ),
).pipe(Layer.provideMerge(NodeServices.layer));

const fixtureFile = NodePath.join(workspace, "auto-fixture.txt");
const program = Effect.gen(function* () {
  const driverOptions = { instanceId, environment: procEnv, enabled: true };
  const instance = yield* CodeyDriver.create({
    ...driverOptions,
    config: { ...CodeyDriver.defaultConfig(), binaryPath: codey },
  });
  const status = yield* instance.snapshot.refresh;
  NodeAssert.equal(status.status, "ready", status.message);
  NodeAssert.equal(status.driver, "codey");
  NodeAssert.ok(status.supportedRuntimeModes?.includes("auto"));
  NodeAssert.ok(status.runtimeModesWithoutSlashCommands?.includes("auto"));
  const autoCapabilities = yield* instance.orchestrationAdapter.getCapabilities("auto");
  const supervisedCapabilities =
    yield* instance.orchestrationAdapter.getCapabilities("approval-required");
  NodeAssert.equal(autoCapabilities.threads.canForkFromTurn, false);
  NodeAssert.equal(supervisedCapabilities.threads.canForkFromTurn, true);
  NodeAssert.ok(status.models.some((model) => model.slug === "fixture/codey-only"));
  NodeAssert.equal(requests.length, 0);

  const opening = { threadId, providerSessionId, modelSelection: selection, runtimePolicy: policy };
  let lastPlanRequestId:
    | Parameters<
        ProviderAdapter.ProviderAdapterV2SessionRuntime["respondToRuntimeRequest"]
      >[0]["requestId"]
    | undefined;
  const turn = Effect.fnUntraced(function* (
    runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime,
    providerThread: OrchestrationV2ProviderThread,
    ordinal: number,
    text: string,
    cancel = false,
    expectApproval = false,
    turnPolicy: Parameters<typeof runtime.startTurn>[0]["runtimePolicy"] = policy,
    planAnswer?: "Return to Auto" | "Stay in Plan" | "Stop",
    expectStartError?: RegExp,
  ) {
    const before = requests.length;
    const planConfirmation = planAnswer !== undefined;
    let answeredPlan = false;
    let providerTurnId: Parameters<typeof runtime.interruptTurn>[0]["providerTurnId"] | undefined;
    let visible = false;
    const reviewEvents: string[] = [];
    const reviewScope =
      text === "/review"
        ? "current changes"
        : text === "/review feature/base"
          ? "commits since merge base with feature/base"
          : text === `/review --commit ${reviewCommit}`
            ? `commit ${reviewCommit}`
            : undefined;
    let approvalId: Parameters<typeof runtime.respondToRuntimeRequest>[0]["requestId"] | undefined;
    let approvalSettled = false;
    const questionFixture = text.includes("CODEY_QUESTION");
    let questionId: typeof approvalId;
    let questionSettled = false;
    const plans: Array<{ id: string; steps: readonly string[] }> = [];
    const items: Array<{ id: string; planId: string }> = [];
    const events = yield* runtime.events.pipe(
      Stream.runForEachWhile((event) =>
        Effect.gen(function* () {
          NodeAssert.equal(event.driver, "codey");
          if (event.type === "provider_turn.updated") providerTurnId = event.providerTurn.id;
          if (
            reviewScope !== undefined &&
            event.type === "turn_item.updated" &&
            event.turnItem.type === "system_notice"
          ) {
            reviewEvents.push(event.turnItem.message);
          }
          if (event.type === "plan.updated" && event.plan.kind === "todo_list") {
            plans.push({ id: event.plan.id, steps: event.plan.steps.map((step) => step.status) });
          }
          if (event.type === "turn_item.updated" && event.turnItem.type === "todo_list") {
            items.push({ id: event.turnItem.id, planId: event.turnItem.planId });
            NodeAssert.equal(event.turnItem.providerTurnId, providerTurnId);
          }
          if (
            event.type === "message.updated" &&
            event.message.role === "assistant" &&
            event.message.text.includes(cancel ? "CANCEL_STARTED" : "Y3_CODEY_STREAM_OK")
          ) {
            if (!visible && cancel) {
              NodeAssert.ok(providerTurnId);
              yield* runtime.interruptTurn({ providerTurnId, providerThread });
            }
            if (reviewScope !== undefined && !event.message.streaming) {
              reviewEvents.push("assistant findings");
            }
            visible = true;
          }
          if (event.type === "runtime_request.updated") {
            if (planConfirmation) {
              NodeAssert.equal(event.runtimeRequest.kind, "user_input");
              return true;
            }
            if (questionFixture && event.runtimeRequest.kind === "user_input") {
              if (event.runtimeRequest.status === "pending") {
                NodeAssert.equal(questionId, undefined);
                NodeAssert.deepEqual(event.runtimeRequest.responseCapability, {
                  type: "live",
                  providerSessionId,
                  shortAnswer: { maxLength: 240 },
                });
                questionId = event.runtimeRequest.id;
              } else if (event.runtimeRequest.id === questionId) {
                NodeAssert.equal(
                  event.runtimeRequest.status,
                  text.includes("cancel") ? "cancelled" : "resolved",
                );
                questionSettled = true;
              }
              return true;
            }
            if (event.runtimeRequest.status === "pending") {
              NodeAssert.ok(expectApproval && !native && providerTurnId);
              approvalId = event.runtimeRequest.id;
              yield* Effect.tryPromise(() =>
                NodeAssert.rejects(NodeFSP.stat(fixtureFile), { code: "ENOENT" }),
              );
            } else if (event.runtimeRequest.id === approvalId) approvalSettled = true;
          }
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.type === "approval_request" &&
            event.turnItem.requestId === approvalId &&
            event.turnItem.status === "waiting"
          ) {
            NodeAssert.ok(approvalId && providerTurnId);
            NodeAssert.deepEqual(
              event.turnItem.options?.map(({ decision }) => decision),
              ["accept", "decline"],
            );
            const persistent = yield* runtime
              .respondToRuntimeRequest({
                requestId: approvalId,
                decision: "acceptForSession",
              })
              .pipe(Effect.result);
            NodeAssert.equal(persistent._tag, "Failure");
            yield* runtime.interruptTurn({ providerTurnId, providerThread });
          }
          if (
            questionFixture &&
            event.type === "turn_item.updated" &&
            event.turnItem.type === "user_input_request" &&
            event.turnItem.status === "waiting"
          ) {
            NodeAssert.ok(questionId);
            NodeAssert.equal(event.turnItem.requestId, questionId);
            NodeAssert.equal(event.turnItem.providerTurnId, providerTurnId);
            const [question] = event.turnItem.questions ?? [];
            NodeAssert.equal(question?.question, "Which output format?");
            NodeAssert.equal(question.allowCustomAnswer, true);
            NodeAssert.deepEqual(
              question.options.map(({ label }) => label),
              ["Markdown", "JSON"],
            );
            yield* runtime.respondToRuntimeRequest({
              requestId: questionId,
              ...(text.includes("cancel")
                ? { decision: "cancel" }
                : {
                    answers: {
                      [question.id]: text.includes("custom")
                        ? "CSV please"
                        : question.options[0]!.value,
                    },
                  }),
            });
          }
          if (
            planConfirmation &&
            event.type === "turn_item.updated" &&
            event.turnItem.type === "user_input_request" &&
            event.turnItem.status === "waiting"
          ) {
            const { requestId, questions } = event.turnItem;
            const [question] = questions ?? [];
            NodeAssert.ok(question);
            NodeAssert.equal(question.allowCustomAnswer, false);
            NodeAssert.deepEqual(
              question.options.map(({ value }) => value),
              ["Return to Auto", "Stay in Plan"],
            );
            NodeAssert.equal(requests.length, before);
            const approval = yield* runtime
              .respondToRuntimeRequest({ requestId, decision: "accept" })
              .pipe(Effect.result);
            NodeAssert.equal(approval._tag, "Failure");
            const answer = { requestId, answers: { [question.id]: planAnswer } };
            if (lastPlanRequestId !== undefined) {
              const stale = yield* runtime
                .respondToRuntimeRequest({ ...answer, requestId: lastPlanRequestId })
                .pipe(Effect.result);
              NodeAssert.equal(stale._tag, "Failure");
            }
            lastPlanRequestId = requestId;
            if (planAnswer === "Stop") {
              NodeAssert.ok(providerTurnId);
              yield* runtime.interruptTurn({ providerTurnId, providerThread });
            } else {
              yield* runtime.respondToRuntimeRequest(answer);
            }
            const duplicate = yield* runtime.respondToRuntimeRequest(answer).pipe(Effect.result);
            NodeAssert.equal(duplicate._tag, "Failure");
            answeredPlan = true;
          }
          if (event.type !== "turn.terminal") return true;
          if (planConfirmation) {
            NodeAssert.ok(answeredPlan);
            NodeAssert.equal(requests.length, before);
            NodeAssert.equal(event.status, planAnswer === "Stop" ? "interrupted" : "completed");
            return false;
          }
          if (questionFixture) {
            NodeAssert.ok(questionSettled);
            if (text.includes("cancel")) {
              NodeAssert.equal(event.status, "completed");
              NodeAssert.equal(visible, false);
              return false;
            }
          }
          if (expectApproval) {
            NodeAssert.ok(approvalId && approvalSettled);
            NodeAssert.equal(event.status, "interrupted");
            return false;
          }
          NodeAssert.ok(visible, `${text}: ${event.status} ${event.failure?.message ?? ""}`);
          if (reviewScope !== undefined) {
            NodeAssert.deepEqual(reviewEvents, [
              `>> Code review started: ${reviewScope} <<`,
              "assistant findings",
              "<< Code review finished >>",
            ]);
          }
          if (text.includes("CODEY_TASKS")) {
            NodeAssert.deepEqual(
              plans.map((plan) => plan.steps),
              [["running", "pending"], ["completed", "running"], []],
            );
            NodeAssert.equal(items.length, 3);
            NodeAssert.equal(new Set(plans.map((plan) => plan.id)).size, 1);
            NodeAssert.equal(new Set(items.map((item) => item.id)).size, 1);
            NodeAssert.ok(items.every((item) => item.planId === plans[0]?.id));
          } else {
            NodeAssert.deepEqual(plans, []);
          }
          NodeAssert.equal(event.status, cancel ? "interrupted" : "completed");
          return false;
        }),
      ),
      Effect.forkScoped,
    );
    const now = yield* DateTime.now;
    const runId = RunId.make(`codey-run-${ordinal}`);
    const start = runtime.startTurn({
      appThread: {
        id: threadId,
        title: "Dottie - Native Codey",
        createdBy: "user",
        creationSource: "web",
        projectId: ProjectId.make("codey-fixture-project"),
        providerInstanceId: instanceId,
        modelSelection: selection,
        runtimeMode: turnPolicy.runtimeMode,
        interactionMode: turnPolicy.interactionMode,
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
      threadId,
      runId,
      runOrdinal: ordinal,
      providerTurnOrdinal: ordinal,
      attemptId: RunAttemptId.make(`attempt:${runId}`),
      rootNodeId: NodeId.make(`node:${runId}`),
      providerThread,
      message: {
        messageId: MessageId.make(`message:${runId}`),
        text,
        attachments: [],
        createdBy: "user",
        creationSource: "web",
      },
      modelSelection: selection,
      runtimePolicy: turnPolicy,
    });
    if (expectStartError !== undefined) {
      const rejected = yield* start.pipe(Effect.exit);
      NodeAssert.equal(rejected._tag, "Failure");
      NodeAssert.match(Cause.pretty(rejected.cause), expectStartError);
      NodeAssert.equal(requests.length, before);
      yield* Fiber.interrupt(events);
      return;
    }
    yield* start;
    yield* Fiber.join(events);
  });
  if (verifyCatalog) {
    const model = status.models.find(({ slug }) => slug === selection.model);
    NodeAssert.ok(model);
    NodeAssert.equal(model.subProvider, "litellm");
    NodeAssert.equal(model.subProviderLabel, "LiteLLM");
    NodeAssert.equal(model.contextWindow, 123_456);
    NodeAssert.equal(model.maxTokens, 8192);
    NodeAssert.equal(model.supportsTextGeneration, false);
    const thinking = model.capabilities?.optionDescriptors?.find(({ id }) => id === "thinking");
    NodeAssert.deepEqual(thinking?.type === "select" && thinking.options.map(({ id }) => id), [
      "off",
      "low",
      "high",
    ]);
    const alternate = yield* CodeyDriver.create({
      ...driverOptions,
      instanceId: ProviderInstanceId.make("codey-alternate"),
      config: { ...CodeyDriver.defaultConfig(), binaryPath: codey, homePath: piDir },
    });
    const alternateStatus = yield* alternate.snapshot.refresh;
    NodeAssert.ok(alternateStatus.models.some(({ slug }) => slug === "fixture/pi-only"));
    NodeAssert.ok(!alternateStatus.models.some(({ slug }) => slug === selection.model));
    const legacy = yield* CodeyDriver.create({
      ...driverOptions,
      instanceId: ProviderInstanceId.make("codey-legacy"),
      config: { ...CodeyDriver.defaultConfig(), binaryPath: stockPi },
    });
    const legacyStatus = yield* legacy.snapshot.refresh;
    NodeAssert.ok(legacyStatus.models.some(({ slug }) => slug === "fixture/codey-only"));
    NodeAssert.ok(!legacyStatus.models.some(({ slug }) => slug === selection.model));
    yield* Effect.tryPromise(() =>
      NodeAssert.rejects(NodeFSP.stat(extensionMarker), { code: "ENOENT" }),
    );
    NodeAssert.equal(requests.length, 0);
    yield* Effect.scoped(
      Effect.gen(function* () {
        const runtime = yield* instance.orchestrationAdapter.openSession(opening);
        const thread = yield* runtime.ensureThread({
          threadId,
          modelSelection: selection,
          runtimePolicy: policy,
        });
        yield* turn(runtime, thread, 1, "CODEY_CUSTOM_CATALOG");
      }),
    );
    NodeAssert.deepEqual(destinations, [
      { path: "/litellm/v1/chat/completions", authorization: "Bearer synthetic-catalog-key" },
    ]);
    NodeAssert.equal(requests[0]?.model, customModelId);
    NodeAssert.equal(requests[0]?.reasoning_effort, "high");
    return;
  }
  const failed = yield* Effect.scoped(
    instance.orchestrationAdapter.openSession({
      ...opening,
      runtimePolicy: { ...policy, sandboxPolicy: { type: "readOnly" } },
    }),
  ).pipe(Effect.result);
  NodeAssert.equal(failed._tag, "Failure");
  const saved = yield* Effect.scoped(
    Effect.gen(function* () {
      const runtime = yield* instance.orchestrationAdapter.openSession(opening);
      NodeAssert.equal(runtime.compactThread, undefined);
      const thread = yield* runtime.ensureThread({
        threadId,
        modelSelection: selection,
        runtimePolicy: policy,
      });
      NodeAssert.equal(runtime.providerSession.driver, "codey");
      NodeAssert.equal(
        runtime.providerSession.capabilities.runtimePolicy.enforcement,
        native ? "native" : "client-boundary",
      );
      const notice = runtime.providerSession.extensionStatuses?.find(
        (item) => item.key === "codey-auto",
      );
      NodeAssert.equal(Boolean(notice), !native);
      NodeAssert.ok(
        thread.nativeThreadRef?.nativeId?.includes(
          native ? "/sandbox-rpc-auto/" : "/y3-auto-supervised/",
        ),
      );
      yield* turn(runtime, thread, 1, "CODEY_FIRST");
      if (verifyReview) {
        const index = NodePath.join(workspace, ".git", "index");
        const before = yield* Effect.tryPromise(() => NodeFSP.readFile(index));
        const count = requests.length;
        const reviewInput = (request: Record<string, unknown> | undefined) => {
          NodeAssert.ok(request);
          NodeAssert.ok(
            !request.tools || (Array.isArray(request.tools) && request.tools.length === 0),
          );
          const messages = JSON.stringify(request.messages);
          NodeAssert.doesNotMatch(messages, /CODEY_FIRST/);
          return messages;
        };
        yield* turn(runtime, thread, 2, "/review");
        NodeAssert.equal(requests.length, count + 1);
        const current = reviewInput(requests.at(-1));
        NodeAssert.match(current, /staged fixture/);
        NodeAssert.match(current, /unstaged fixture/);
        NodeAssert.match(current, /untracked fixture/);
        yield* turn(runtime, thread, 21, "/review feature/base");
        NodeAssert.equal(requests.length, count + 2);
        const committed = reviewInput(requests.at(-1));
        NodeAssert.match(committed, /before review/);
        NodeAssert.match(committed, /topic committed review/);
        NodeAssert.doesNotMatch(committed, /base branch only|staged fixture|untracked fixture/);
        yield* turn(
          runtime,
          thread,
          22,
          "/review feature/base extra",
          false,
          false,
          policy,
          undefined,
          /Use \/review/,
        );
        yield* turn(runtime, thread, 23, `/review --commit ${reviewCommit}`);
        NodeAssert.equal(requests.length, count + 3);
        const singleCommit = reviewInput(requests.at(-1));
        NodeAssert.match(singleCommit, /Changes introduced by commit/);
        NodeAssert.match(singleCommit, /before review/);
        NodeAssert.doesNotMatch(
          singleCommit,
          /topic committed review|base branch only|staged fixture|untracked fixture/,
        );
        for (const [ordinal, text] of [
          [24, "/review --commit"],
          [25, `/review --commit=${reviewCommit}`],
          [26, `/review --commit ${reviewCommit.slice(0, 12)}`],
          [27, `/review --commit ${reviewCommit} extra`],
        ] as const) {
          yield* turn(
            runtime,
            thread,
            ordinal,
            text,
            false,
            false,
            policy,
            undefined,
            /Use \/review/,
          );
        }
        const after = yield* Effect.tryPromise(() => NodeFSP.readFile(index));
        NodeAssert.deepEqual(after, before);
        NodeAssert.equal(
          yield* Effect.tryPromise(() =>
            NodeFSP.readFile(NodePath.join(workspace, "review-fixture.txt"), "utf8"),
          ),
          "unstaged fixture\n",
        );
        NodeAssert.equal(
          yield* Effect.tryPromise(() =>
            NodeFSP.readFile(NodePath.join(workspace, "untracked-review.txt"), "utf8"),
          ),
          "untracked fixture\n",
        );
        console.log(
          "PASS all three review scopes use the native sandbox, request no tools and preserve the worktree and index.",
        );
      }
      if (verifyTasks && native) yield* turn(runtime, thread, 2, "CODEY_TASKS");
      if (verifyQuestions) {
        const count = requests.length;
        yield* turn(runtime, thread, 2, "CODEY_QUESTION option");
        NodeAssert.equal(requests.length, count + 2);
      }
      yield* turn(runtime, thread, 3, "CODEY_WRITE", false, !native);
      yield* turn(runtime, thread, 4, "CODEY_BASH", false, !native);
      return thread;
    }),
  );
  if (verifyReview && legacyReviewBinary) {
    const oldCodey = yield* CodeyDriver.create({
      ...driverOptions,
      config: { ...CodeyDriver.defaultConfig(), binaryPath: legacyReviewBinary },
    });
    yield* Effect.scoped(
      Effect.gen(function* () {
        const runtime = yield* oldCodey.orchestrationAdapter.openSession(opening);
        const thread = yield* runtime.ensureThread({
          threadId,
          modelSelection: selection,
          runtimePolicy: policy,
        });
        yield* turn(
          runtime,
          thread,
          28,
          `/review --commit ${reviewCommit}`,
          false,
          false,
          policy,
          undefined,
          /Update Codey.*--commit/,
        );
      }),
    );
    console.log("PASS older Codey rejects single-commit review without sending it to the model.");
  }
  const sessionPath = saved.nativeThreadRef?.nativeId;
  NodeAssert.ok(sessionPath);
  if (verifyPlan) {
    const optedIn = yield* CodeyDriver.create({
      ...driverOptions,
      config: { ...CodeyDriver.defaultConfig(), binaryPath: codey, nativeAutoPlan: true },
    });
    const oldWithoutPlan = yield* CodeyDriver.create({
      ...driverOptions,
      config: {
        ...CodeyDriver.defaultConfig(),
        binaryPath: process.env.CODEY_VERIFY_LEGACY_BINARY ?? stockPi,
        nativeAutoPlan: true,
      },
    });
    const unsupported = yield* Effect.scoped(
      oldWithoutPlan.orchestrationAdapter.openSession(opening),
    ).pipe(Effect.result);
    NodeAssert.equal(unsupported._tag, "Failure");
    yield* Effect.scoped(
      Effect.gen(function* () {
        const legacy = yield* optedIn.orchestrationAdapter.openSession({
          ...opening,
          initialNativeThreadId: sessionPath,
        });
        const restored = yield* legacy.resumeThread({ providerThread: saved });
        NodeAssert.equal(restored.nativeThreadRef?.nativeId, sessionPath);
        yield* turn(legacy, restored, 101, "CODEY_LEGACY_WITH_SETTING");
      }),
    );
    const planThread = yield* Effect.scoped(
      Effect.gen(function* () {
        const runtime = yield* optedIn.orchestrationAdapter.openSession(opening);
        const thread = yield* runtime.ensureThread({
          threadId,
          modelSelection: selection,
          runtimePolicy: policy,
        });
        NodeAssert.match(
          thread.nativeThreadRef?.nativeId ?? "",
          /\/sandbox-rpc-auto\/plan-v1\/[a-f0-9]{64}\/[^/]+[.]jsonl$/,
        );
        yield* turn(runtime, thread, 102, "/plan CODEY_PLAN_DRAFT");
        yield* turn(runtime, thread, 103, "/plan execute", false, false, policy, "Stay in Plan");
        yield* turn(runtime, thread, 104, "/plan execute", false, false, policy, "Stop");
        return thread;
      }),
    );
    const planPath = planThread.nativeThreadRef?.nativeId;
    NodeAssert.ok(planPath);
    yield* Effect.scoped(
      Effect.gen(function* () {
        const runtime = yield* instance.orchestrationAdapter.openSession({
          ...opening,
          initialNativeThreadId: planPath,
        });
        const thread = yield* runtime.resumeThread({ providerThread: planThread });
        yield* turn(runtime, thread, 105, "CODEY_PLAN_DRAFT after reconnect");
        yield* turn(
          runtime,
          thread,
          105,
          "/plan   execute",
          false,
          false,
          policy,
          "Return to Auto",
        );
      }),
    );
    yield* Effect.scoped(
      Effect.gen(function* () {
        const runtime = yield* instance.orchestrationAdapter.openSession({
          ...opening,
          initialNativeThreadId: planPath,
        });
        const thread = yield* runtime.resumeThread({ providerThread: planThread });
        yield* turn(runtime, thread, 107, "CODEY_AFTER_PLAN");
        const sent = requests.at(-1);
        NodeAssert.ok(sent && Array.isArray(sent.tools));
        const names = (sent.tools as Array<{ function: { name: string } }>).map(
          (tool) => tool.function.name,
        );
        NodeAssert.ok(names.includes("write"));
        NodeAssert.ok(!names.includes("https_read"));
        NodeAssert.match(JSON.stringify(sent.messages), /Read the project, then verify the result/);
      }),
    );
    console.log(
      "PASS: native Auto Plan opt-in, legacy resume, answer card cancellation and confirmation, persisted read-only mode and handoff with no automatic inference.",
    );
  }
  const other = yield* Effect.scoped(
    instance.orchestrationAdapter.openSession({
      ...opening,
      runtimePolicy: { ...policy, runtimeMode: "approval-required" },
      initialNativeThreadId: sessionPath,
    }),
  ).pipe(Effect.result);
  NodeAssert.equal(other._tag, "Failure");
  const foreignWorkspace = NodePath.join(home, "foreign-workspace");
  yield* Effect.tryPromise(() => NodeFSP.mkdir(foreignWorkspace));
  const foreign = yield* Effect.scoped(
    instance.orchestrationAdapter.openSession({
      ...opening,
      runtimePolicy: { ...policy, cwd: foreignWorkspace },
      initialNativeThreadId: sessionPath,
    }),
  ).pipe(Effect.result);
  NodeAssert.equal(foreign._tag, "Failure");
  yield* Effect.scoped(
    Effect.gen(function* () {
      const runtime = yield* instance.orchestrationAdapter.openSession({
        ...opening,
        initialNativeThreadId: sessionPath,
      });
      const thread = yield* runtime.resumeThread({ providerThread: saved });
      NodeAssert.equal(thread.nativeThreadRef?.nativeId, sessionPath);
      yield* turn(runtime, thread, 5, "CODEY_RESUMED");
      if (verifyTasks && native) yield* turn(runtime, thread, 6, "CODEY_TASKS after resume");
      yield* turn(runtime, thread, 7, "CODEY_CANCEL", true);
      if (verifyQuestions) {
        const count = requests.length;
        yield* turn(runtime, thread, 8, "CODEY_QUESTION custom");
        yield* turn(runtime, thread, 9, "CODEY_QUESTION cancel");
        NodeAssert.equal(requests.length, count + 3);
        yield* turn(runtime, thread, 10, "CODEY_AFTER_QUESTION_CANCEL");
        console.log(
          "PASS: Native Codey Auto renders an answerable Y3 question, including after resume; cancel clears the card and leaves the session usable.",
        );
      }
    }),
  );
  NodeAssert.ok(
    requests.some(
      (request) =>
        JSON.stringify(request.messages).includes("CODEY_FIRST") &&
        JSON.stringify(request.messages).includes("CODEY_RESUMED"),
    ),
  );
  NodeAssert.equal(requests[0]?.model, "codey-only");
  NodeAssert.equal(requests[0]?.reasoning_effort, "high");

  if (verifyTasks) {
    const supervised = { ...policy, runtimeMode: "approval-required" } as const;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const runtime = yield* instance.orchestrationAdapter.openSession({
          ...opening,
          runtimePolicy: supervised,
        });
        const thread = yield* runtime.ensureThread({
          threadId,
          modelSelection: selection,
          runtimePolicy: supervised,
        });
        yield* turn(runtime, thread, 8, "CODEY_TASKS in Supervised", false, false, supervised);
      }),
    );
    console.log(
      `PASS: Y3 TodoList receives complete snapshots, clearing and isolated turns in ${native ? "native Codey Auto and " : ""}Codey Supervised.`,
    );
  }

  const pi = yield* PiDriver.create({
    ...driverOptions,
    instanceId: ProviderInstanceId.make("pi"),
    config: { ...PiDriver.defaultConfig(), binaryPath: stockPi },
  });
  const stock = yield* pi.snapshot.refresh;
  NodeAssert.equal(stock.driver, "pi");
  NodeAssert.ok(!stock.supportedRuntimeModes?.includes("auto"));
  NodeAssert.ok(stock.models.some((model) => model.slug === "fixture/pi-only"));
});

try {
  await Effect.runPromise(
    program.pipe(Effect.scoped, Effect.provide(layers), Effect.timeout("120 seconds")),
  );
  NodeAssert.equal(await NodeFSP.readFile(NodePath.join(piDir, "models.json"), "utf8"), piModels);
  if (verifyCatalog) {
    NodeAssert.equal(await NodeFSP.readFile(customProfileFile, "utf8"), customProfile);
    console.log(
      "PASS: passive custom catalog, legacy and alternate profile isolation, and native Codey routing to a loopback gateway.",
    );
  } else {
    const shellFile = NodePath.join(workspace, "auto-shell.txt");
    if (native) {
      NodeAssert.equal(await NodeFSP.readFile(fixtureFile, "utf8"), "fixture write");
      NodeAssert.equal(await NodeFSP.readFile(shellFile, "utf8"), "fixture shell");
    } else {
      for (const file of [fixtureFile, shellFile]) {
        await NodeAssert.rejects(NodeFSP.stat(file), { code: "ENOENT" });
      }
    }
    console.log(
      `PASS: native Y3 adapter on ${platform}, discovery, ${native ? "Seatbelt write" : "visible Supervised fallback and approval cancellation"}, streaming, cold resume, ordinary-mode rejection and stock Pi isolation.`,
    );
  }
} finally {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await NodeFSP.rm(home, { recursive: true, force: true });
}
