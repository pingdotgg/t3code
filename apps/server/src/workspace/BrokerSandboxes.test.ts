import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId, CommandId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  BrokerSandboxResourceId,
  BrokerSandboxListConversationsInput,
} from "@t3tools/contracts/brokerSandbox";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import { runForkMigrations } from "../persistence/ForkMigrations.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as SandboxConversations from "./SandboxConversations.ts";
import * as BrokerSandboxes from "./BrokerSandboxes.ts";
import * as ManagedWorkspaceSlots from "./ManagedWorkspaceSlots.ts";
import * as SandboxService from "./SandboxService.ts";

const decodeConversationsInput = Schema.decodeEffect(BrokerSandboxListConversationsInput);

const leaseId = "00000000000000000000000001";
const otherLeaseId = "00000000000000000000000002";
const deadline = { secs_since_epoch: 4_000_000_000 };
const createInput = { requestId: CommandId.make("request"), name: "Linux workspace" };
const fixtures = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  NodeSqliteClient.layer({ filename: ":memory:" }),
);
const output = (stdout: string, code = 0, stderr = ""): ProcessRunner.ProcessRunOutput => ({
  stdout,
  stderr,
  code: ChildProcessSpawner.ExitCode(code),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});
const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sql = yield* SqlClient.SqlClient;
  yield* runForkMigrations();
  yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY,project_id TEXT NOT NULL,deleted_at TEXT,payload_json TEXT NOT NULL)`;
  yield* sql`CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY,thread_id TEXT NOT NULL,status TEXT NOT NULL)`;
  const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-broker-test-" });
  const operator = path.join(tmp, "operator.json");
  yield* fs.writeFileString(
    operator,
    '{"binary":"/bin/sandbox-test","profile":"demo","provider":"e2b","image":"docker.io/base:latest"}',
  );
  const calls: ProcessRunner.ProcessRunInput[] = [];
  const state = {
    allocated: false,
    brokerName: "",
    createFails: false,
    unavailable: false,
    grantId: leaseId,
    lookupId: leaseId,
    deletionId: leaseId,
    writeExitReceipt: true,
    guestCode: 0,
    recordedCode: 0,
    truncated: false,
    getGate: Effect.void,
    deadlineSeconds: deadline.secs_since_epoch,
  };
  const runner = Layer.succeed(ProcessRunner.ProcessRunner, {
    run: (input) =>
      Effect.gen(function* () {
        calls.push(input);
        const command = input.args[3];
        if (command === "create") {
          state.brokerName = input.args[input.args.indexOf("--name") + 1]!;
          const rows = yield* sql<{
            state: string;
          }>`SELECT state FROM broker_sandboxes WHERE broker_name = ${state.brokerName}`;
          assert.equal(rows.length, 1);
          assert.equal(rows[0]?.state, "creating");
          state.allocated = true;
          if (state.createFails) return output("", 1, "broker credential diagnostic");
          return output(JSON.stringify({ lease_id: state.grantId, provider: "e2b", deadline }));
        }
        if (command === "get") {
          yield* state.getGate;
          if (state.unavailable) return output("", 1, "broker credential diagnostic");
          if (!state.allocated)
            return output("", 1, `sandbox with name "${state.brokerName}" not found`);
          return output(
            JSON.stringify({
              lease_id: state.lookupId,
              provider: "e2b",
              name: state.brokerName,
              status: "running",
              deadline: { secs_since_epoch: state.deadlineSeconds },
            }),
          );
        }
        if (command === "remove") {
          state.allocated = false;
          return output(JSON.stringify({ lease_id: state.deletionId, outcome: "deleted" }));
        }
        if (command === "exec") {
          if (state.writeExitReceipt) {
            const receiptPath = input.args[input.args.indexOf("--exit-receipt") + 1]!;
            yield* fs.writeFileString(
              receiptPath,
              JSON.stringify({ exit_code: state.recordedCode }),
            );
          }
          return {
            ...output("guest output", state.guestCode, "guest stderr"),
            stdoutTruncated: state.truncated,
          };
        }
        return output("", 1, "unexpected command");
      }).pipe(Effect.orDie),
  });
  const layer = BrokerSandboxes.layer.pipe(
    Layer.provide(runner),
    Layer.provide(
      ConfigProvider.layer(ConfigProvider.fromUnknown({ T3CODE_SANDBOX_CONFIG: operator })),
    ),
  );
  const service = yield* BrokerSandboxes.BrokerSandboxes.pipe(Effect.provide(layer));
  return { service, state, calls, operator, layer, runner };
});

it.effect(
  "checks each sandbox profile once without observing resources and sanitizes status receipts",
  () =>
    Effect.gen(function* () {
      const calls: ProcessRunner.ProcessRunInput[] = [];
      let receipt = output(
        JSON.stringify({
          version: 1,
          connection: "connected",
          providers: [
            { kind: "e2b", live_workers: 1 },
            { kind: "darwin_vm", live_workers: 0 },
          ],
        }),
      );
      const target = { binary: "/bin/sandbox-test", profile: "demo" };
      const workspaceTargets = [
        { ...target, provider: "darwin_vm" as const },
        { ...target, provider: "darwin_vm" as const },
      ];
      const service = yield* SandboxService.SandboxService.pipe(
        Effect.provide(
          SandboxService.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.mock(BrokerSandboxes.BrokerSandboxes)({
                  conversationConfiguration: undefined,
                  statusSnapshot: Effect.succeed({
                    broker: {
                      configured: true,
                      configurationStatus: "ready",
                      configuration: { provider: "e2b", profile: "demo" },
                      recordedResourceCount: 17,
                    },
                    targets: [{ ...target, provider: "e2b" }],
                  }),
                }),
                Layer.mock(ManagedWorkspaceSlots.ManagedWorkspaceSlots)({
                  statusSnapshot: Effect.succeed({
                    inventory: {
                      configured: true,
                      configurationStatus: "ready",
                      configuredPoolCount: 2,
                      configuredSlotCount: 4,
                      executionModes: ["darwin_vm"],
                      profiles: ["demo"],
                      recordedReservationCount: 3,
                      recordedHostReservationCount: 0,
                      recordedVmReservationCount: 3,
                      expiredReservationCount: 0,
                    },
                    targets: workspaceTargets,
                  }),
                }),
                Layer.succeed(ProcessRunner.ProcessRunner, {
                  run: (input) =>
                    Effect.sync(() => {
                      calls.push(input);
                      return receipt;
                    }),
                }),
              ),
            ),
          ),
        ),
      );
      const first = yield* service.status;
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0]?.args, ["--profile", "demo", "--json", "status"]);
      assert.equal(calls[0]?.timeout, "5 seconds");
      assert.deepEqual(
        first.profiles.map(({ provider, connection, workerHeartbeat }) => ({
          provider,
          connection,
          workerHeartbeat,
        })),
        [
          { provider: "e2b", connection: "connected", workerHeartbeat: "seen" },
          { provider: "darwin_vm", connection: "connected", workerHeartbeat: "missing" },
        ],
      );
      assert.notInclude(JSON.stringify(first), target.binary);
      assert.equal(first.broker?.recordedResourceCount, 17);
      for (const [connection, code] of [
        ["configuration-error", 2],
        ["unreachable", 1],
        ["unsupported", 2],
      ] as const) {
        receipt = output(
          JSON.stringify({ version: 1, connection, providers: [] }),
          code,
          "private diagnostic",
        );
        const checked = yield* service.status;
        assert.equal(checked.profiles[0]?.connection, connection);
        assert.equal(checked.profiles[0]?.workerHeartbeat, "unknown");
        assert.notInclude(JSON.stringify(checked), "private diagnostic");
      }
      for (const malformed of [
        "old CLI usage",
        JSON.stringify({ version: 2, connection: "connected", providers: [] }),
        JSON.stringify({
          version: 1,
          connection: "connected",
          providers: [{ kind: "e2b", live_workers: -1 }],
        }),
        JSON.stringify({
          version: 1,
          connection: "connected",
          providers: [],
          endpoint: "private endpoint",
        }),
        JSON.stringify({
          version: 1,
          connection: "unreachable",
          providers: [{ kind: "e2b", live_workers: 1 }],
        }),
        JSON.stringify({
          version: 1,
          connection: "connected",
          providers: [
            { kind: "e2b", live_workers: 1 },
            { kind: "e2b", live_workers: 1 },
          ],
        }),
      ]) {
        receipt = output(malformed, 0, "private diagnostic");
        const checked = yield* service.status;
        assert.equal(checked.profiles[0]?.connection, "unsupported");
        assert.equal(checked.profiles[0]?.workerHeartbeat, "unknown");
        assert.notInclude(JSON.stringify(checked), "private");
      }
      receipt = {
        ...output(JSON.stringify({ version: 1, connection: "connected", providers: [] })),
        timedOut: true,
      };
      assert.equal((yield* service.status).profiles[0]?.connection, "unreachable");
      receipt = {
        ...output(JSON.stringify({ version: 1, connection: "connected", providers: [] })),
        stdoutTruncated: true,
      };
      assert.equal((yield* service.status).profiles[0]?.connection, "unsupported");
      workspaceTargets.push(
        ...Array.from({ length: 10 }, (_, index) => ({
          ...target,
          profile: `demo-${index}`,
          provider: "darwin_vm" as const,
        })),
      );
      calls.length = 0;
      const limited = yield* service.status;
      assert.equal(calls.length, 4);
      assert.isAtMost(limited.profiles.length, 8);
      assert.include(limited.issues, "profile-limit");
    }),
);

it.effect("persists ownership before create, replays the same request, and deletes only once", () =>
  Effect.gen(function* () {
    const { service, state, calls } = yield* setup;
    assert.deepEqual(yield* service.list, {
      configured: true,
      conversationConfigured: false,
      configurationStatus: "ready",
      configuration: { provider: "e2b", profile: "demo" },
      resources: [],
    });
    assert.equal(calls.length, 0);
    const first = yield* service.create(createInput);
    assert.equal(first.state, "running");
    assert.equal(first.leaseId, leaseId);
    assert.equal(first.deadlineMs, deadline.secs_since_epoch * 1000);
    assert.isNotNull(first.observedAtMs);
    const beforeSnapshot = calls.length;
    assert.equal((yield* service.statusSnapshot).broker.recordedResourceCount, 1);
    assert.equal(calls.length, beforeSnapshot);
    assert.equal((yield* service.create(createInput)).id, first.id);
    assert.equal(calls.filter((call) => call.args[3] === "create").length, 1);
    assert.equal(
      (yield* service.create({ ...createInput, name: "different" }).pipe(Effect.flip)).category,
      "conflict",
    );
    const created = calls.find((call) => call.args[3] === "create")!;
    assert.equal(created.timeout, "120 seconds");
    assert.include(created.args, "deny-all");
    assert.equal(created.args[created.args.indexOf("--timeout") + 1], "900000");
    const removed = yield* service.remove(first.id);
    assert.equal(removed.state, "stopped");
    assert.isFalse(state.allocated);
    assert.equal((yield* service.remove(first.id)).state, "stopped");
    assert.equal(calls.filter((call) => call.args[3] === "remove").length, 1);
    assert.equal((yield* service.list).resources[0]?.state, "stopped");
  }).pipe(Effect.provide(fixtures)),
);

it.effect(
  "reconciles an uncertain create by its persisted broker name without allocating again",
  () =>
    Effect.gen(function* () {
      const { service, state, calls, layer } = yield* setup;
      state.createFails = true;
      assert.equal((yield* service.create(createInput).pipe(Effect.flip)).category, "unavailable");
      const restarted = yield* BrokerSandboxes.BrokerSandboxes.pipe(Effect.provide(layer));
      const listed = yield* restarted.list;
      assert.equal(listed.resources[0]?.state, "running");
      assert.equal(listed.resources[0]?.leaseId, leaseId);
      assert.equal((yield* restarted.create(createInput)).id, listed.resources[0]?.id);
      assert.equal(calls.filter((call) => call.args[3] === "create").length, 1);
      const observedAtMs = listed.resources[0]?.observedAtMs;
      state.unavailable = true;
      const unavailable = (yield* restarted.list).resources[0];
      assert.equal(unavailable?.state, "unknown");
      assert.equal(unavailable?.observedAtMs, observedAtMs);
      assert.equal(
        (yield* restarted.remove(listed.resources[0]!.id).pipe(Effect.flip)).category,
        "unavailable",
      );
      assert.equal(calls.filter((call) => call.args[3] === "remove").length, 0);
    }).pipe(Effect.provide(fixtures)),
);

it.effect("rejects unowned IDs, unsafe grant IDs, and mismatched live/deletion receipts", () =>
  Effect.gen(function* () {
    const { service, state, calls } = yield* setup;
    const foreign = BrokerSandboxResourceId.make("foreign-resource");
    assert.equal((yield* service.remove(foreign).pipe(Effect.flip)).category, "not-found");
    assert.equal(
      (yield* service.exec({ id: foreign, command: "true" }).pipe(Effect.flip)).category,
      "not-found",
    );
    assert.equal(calls.length, 0);
    state.grantId = "--workspace-reservation=/tmp/foreign";
    assert.equal(
      (yield* service.create(createInput).pipe(Effect.flip)).category,
      "invalid-receipt",
    );
    assert.equal(calls.length, 1);
    const first = (yield* service.list).resources[0]!;
    state.lookupId = otherLeaseId;
    assert.equal(
      (yield* service.exec({ id: first.id, command: "true" }).pipe(Effect.flip)).category,
      "invalid-receipt",
    );
    assert.equal((yield* service.remove(first.id).pipe(Effect.flip)).category, "invalid-receipt");
    assert.equal(
      calls.filter((call) => call.args[3] === "exec" || call.args[3] === "remove").length,
      0,
    );
    state.lookupId = leaseId;
    state.deletionId = otherLeaseId;
    assert.equal((yield* service.remove(first.id).pipe(Effect.flip)).category, "invalid-receipt");
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ state: string }>`SELECT state FROM broker_sandboxes`;
    assert.equal(rows[0]?.state, "stopping");
  }).pipe(Effect.provide(fixtures)),
);

it.effect(
  "returns guest failures only with a matching exit receipt and caps command execution",
  () =>
    Effect.gen(function* () {
      const { service, state, calls } = yield* setup;
      const first = yield* service.create(createInput);
      state.guestCode = 7;
      state.recordedCode = 7;
      state.truncated = true;
      assert.deepEqual(yield* service.exec({ id: first.id, command: "exit 7" }), {
        stdout: "guest output",
        stderr: "guest stderr",
        exitCode: 7,
        truncated: true,
      });
      const command = calls.find((call) => call.args[3] === "exec")!;
      assert.equal(command.timeout, "30 seconds");
      assert.equal(command.maxOutputBytes, 16 * 1024);
      assert.equal(command.args[command.args.indexOf("--timeout") + 1], "20");
      assert.notInclude(command.args, "--stdio");
      state.recordedCode = 0;
      assert.equal(
        (yield* service.exec({ id: first.id, command: "false" }).pipe(Effect.flip)).category,
        "invalid-receipt",
      );
      state.writeExitReceipt = false;
      const error = yield* service.exec({ id: first.id, command: "false" }).pipe(Effect.flip);
      assert.equal(error.category, "unavailable");
      assert.notInclude(error.message, "guest stderr");
    }).pipe(Effect.provide(fixtures)),
);

it.effect("changed operator configuration leaves old custody unknown and blocks mutations", () =>
  Effect.gen(function* () {
    const { service, state, operator, layer, calls, runner } = yield* setup;
    const first = yield* service.create(createInput);
    const fs = yield* FileSystem.FileSystem;
    yield* fs.writeFileString(
      operator,
      '{"binary":"/bin/sandbox-test","profile":"other","provider":"e2b","image":"docker.io/base:latest"}',
    );
    const restarted = yield* BrokerSandboxes.BrokerSandboxes.pipe(Effect.provide(layer));
    const before = calls.length;
    assert.equal((yield* restarted.list).resources[0]?.state, "unknown");
    assert.equal((yield* restarted.remove(first.id).pipe(Effect.flip)).category, "configuration");
    assert.equal(
      (yield* restarted.exec({ id: first.id, command: "true" }).pipe(Effect.flip)).category,
      "configuration",
    );
    assert.equal(calls.length, before);
    assert.isTrue(state.allocated);
    yield* fs.writeFileString(operator, "invalid configuration");
    const invalid = yield* BrokerSandboxes.BrokerSandboxes.pipe(Effect.provide(layer));
    const invalidList = yield* invalid.list;
    assert.isFalse(invalidList.configured);
    assert.equal(invalidList.configurationStatus, "error");
    assert.isUndefined(invalidList.configuration);
    assert.deepEqual((yield* invalid.statusSnapshot).targets, []);
    assert.equal((yield* invalid.statusSnapshot).broker.configurationStatus, "error");
    const absent = yield* BrokerSandboxes.BrokerSandboxes.pipe(
      Effect.provide(
        BrokerSandboxes.layer.pipe(
          Layer.provide(runner),
          Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
        ),
      ),
    );
    const absentList = yield* absent.list;
    assert.isFalse(absentList.configured);
    assert.equal(absentList.configurationStatus, "not-configured");
    assert.isUndefined(absentList.configuration);
    assert.deepEqual((yield* absent.statusSnapshot).targets, []);
    assert.equal((yield* absent.statusSnapshot).broker.configurationStatus, "not-configured");
    assert.equal(calls.length, before);
  }).pipe(Effect.provide(fixtures)),
);

it.effect("an inventory observation cannot overwrite a completed deletion", () =>
  Effect.gen(function* () {
    const { service, state } = yield* setup;
    const first = yield* service.create(createInput);
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    state.getGate = Effect.gen(function* () {
      yield* Deferred.succeed(entered, undefined);
      yield* Deferred.await(release);
    });
    const listing = yield* Effect.forkChild(service.list);
    yield* Deferred.await(entered);
    const deleting = yield* Effect.forkChild(service.remove(first.id));
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(listing);
    assert.equal((yield* Fiber.join(deleting)).state, "stopped");
    assert.equal((yield* service.list).resources[0]?.state, "stopped");
  }).pipe(Effect.provide(fixtures)),
);

const conversationConfig =
  '{"binary":"/bin/sandbox-test","profile":"demo","provider":"e2b","image":"docker.io/base:latest","conversation":{"projectId":"control-project","modelSelection":{"instanceId":"sandbox-agent","model":"local-model"}}}';
const configuredConversation = Effect.gen(function* () {
  const fixture = yield* setup;
  const fs = yield* FileSystem.FileSystem;
  yield* fs.writeFileString(fixture.operator, conversationConfig);
  const service = yield* BrokerSandboxes.BrokerSandboxes.pipe(Effect.provide(fixture.layer));
  const controlRoot = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-sandbox-control-" }),
  );
  const sandbox = yield* fixture.service.create(createInput);
  const binding = yield* service.prepareConversation({
    id: sandbox.id,
    requestId: CommandId.make("conversation"),
    controlRoot,
  });
  return { ...fixture, service, controlRoot, sandbox, binding };
});
const acceptConversation = (binding: BrokerSandboxes.ConversationBinding) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO orchestration_v2_projection_threads (thread_id,project_id,payload_json) VALUES (${binding.threadId},${binding.projectId},'{"runtimeMode":"full-access","interactionMode":"default","modelSelection":{"instanceId":"sandbox-agent"}}')`;
  });

it.effect(
  "binds before the thread exists and confines live execution to its exact owner and mode",
  () =>
    Effect.gen(function* () {
      const { service, binding, sandbox, controlRoot, calls, state } =
        yield* configuredConversation;
      assert.equal((yield* service.list).conversationConfigured, true);
      assert.equal((yield* service.list).resources[0]?.conversationCount, 0);
      assert.equal(
        (yield* service
          .execForThread({
            threadId: binding.threadId,
            providerInstanceId: binding.providerInstanceId,
            command: "true",
          })
          .pipe(Effect.flip)).category,
        "not-found",
      );
      yield* acceptConversation(binding);
      assert.equal((yield* service.list).resources[0]?.conversationCount, 1);
      assert.equal(
        (yield* service.prepareConversation({
          id: sandbox.id,
          requestId: binding.requestId,
          controlRoot,
        })).threadId,
        binding.threadId,
      );
      const policy = {
        threadId: binding.threadId,
        projectId: binding.projectId,
        cwd: controlRoot,
        providerInstanceId: binding.providerInstanceId,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
      };
      assert.isTrue(yield* service.assertConversationRuntime(policy));
      assert.equal(
        (yield* service
          .assertConversationRuntime({
            ...policy,
            providerInstanceId: ProviderInstanceId.make("other-agent"),
          })
          .pipe(Effect.flip)).category,
        "configuration",
      );
      assert.equal(
        (yield* service
          .assertConversationRuntime({ ...policy, projectId: ProjectId.make("other-project") })
          .pipe(Effect.flip)).category,
        "configuration",
      );
      assert.equal(
        (yield* service
          .assertConversationRuntime({ ...policy, runtimeMode: "approval-required" })
          .pipe(Effect.flip)).category,
        "unsupported-mode",
      );
      assert.equal(
        (yield* service
          .assertConversationRuntime({ ...policy, interactionMode: "plan" })
          .pipe(Effect.flip)).category,
        "unsupported-mode",
      );
      assert.equal(
        (yield* service
          .execForThread({
            threadId: binding.threadId,
            providerInstanceId: ProviderInstanceId.make("other-agent"),
            command: "true",
          })
          .pipe(Effect.flip)).category,
        "not-found",
      );
      const before = calls.filter((call) => call.args[3] === "exec").length;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = '{"runtimeMode":"approval-required","interactionMode":"default","modelSelection":{"instanceId":"sandbox-agent"}}' WHERE thread_id = ${binding.threadId}`;
      assert.equal(
        (yield* service
          .execForThread({
            threadId: binding.threadId,
            providerInstanceId: binding.providerInstanceId,
            command: "true",
          })
          .pipe(Effect.flip)).category,
        "unsupported-mode",
      );
      assert.equal(calls.filter((call) => call.args[3] === "exec").length, before);
      state.deadlineSeconds = 1;
      yield* TestClock.adjust("2 seconds");
      assert.equal(
        (yield* service.assertConversationRuntime(policy).pipe(Effect.flip)).category,
        "not-running",
      );
    }).pipe(Effect.provide(fixtures)),
);

it.effect(
  "refuses deletion during active work, preserves idle conversation history, and rejects future execution",
  () =>
    Effect.gen(function* () {
      const { service, binding, sandbox, controlRoot, calls } = yield* configuredConversation;
      yield* acceptConversation(binding);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO orchestration_v2_projection_runs (run_id,thread_id,status) VALUES ('run',${binding.threadId},'running')`;
      assert.equal((yield* service.remove(sandbox.id).pipe(Effect.flip)).category, "in-use");
      assert.equal(calls.filter((call) => call.args[3] === "remove").length, 0);
      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed'`;
      assert.equal((yield* service.remove(sandbox.id)).state, "stopped");
      assert.equal((yield* service.list).resources[0]?.conversationCount, 1);
      const policy = {
        threadId: binding.threadId,
        projectId: binding.projectId,
        cwd: controlRoot,
        providerInstanceId: binding.providerInstanceId,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
      };
      assert.equal(
        (yield* service.assertConversationRuntime(policy).pipe(Effect.flip)).category,
        "not-running",
      );
      assert.equal(
        (yield* service
          .execForThread({
            threadId: binding.threadId,
            providerInstanceId: binding.providerInstanceId,
            command: "true",
          })
          .pipe(Effect.flip)).category,
        "not-running",
      );
    }).pipe(Effect.provide(fixtures)),
);

const conversationStarts = Effect.gen(function* () {
  const fixture = yield* configuredConversation;
  const sql = yield* SqlClient.SqlClient;
  const shells = new Map<string, ReturnType<typeof liveThreadShell>>();
  const dependencies = Layer.mergeAll(
    Layer.succeed(BrokerSandboxes.BrokerSandboxes, fixture.service),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: (id) => Effect.succeed(shells.get(id) ?? null),
      dispatch: (command) =>
        Effect.gen(function* () {
          if (command.type !== "thread.create") return yield* Effect.die("unexpected command");
          const payload = JSON.stringify({
            title: command.title,
            runtimeMode: command.runtimeMode,
            interactionMode: command.interactionMode,
            modelSelection: command.modelSelection,
          });
          yield* sql`INSERT INTO orchestration_v2_projection_threads (thread_id,project_id,payload_json) VALUES (${command.threadId},${command.projectId},${payload})`.pipe(
            Effect.orDie,
          );
          shells.set(command.threadId, {
            ...liveThreadShell(command.threadId, { activeRunId: null }),
            projectId: command.projectId,
            providerInstanceId: command.modelSelection.instanceId,
          });
          return { sequence: shells.size, storedEvents: [] };
        }),
    }),
    Layer.mock(ProjectStore.ProjectStoreV2)({
      get: () =>
        Effect.succeedSome({
          projectId: fixture.binding.projectId,
          title: "Control",
          workspaceRoot: fixture.controlRoot,
          defaultModelSelection: null,
          defaultThreadEnvMode: null,
          hasCustomTitle: false,
          autoPull: false,
          faviconPath: null,
          projectIcon: null,
          scripts: [],
          trackedFolders: [],
          pinnedAt: null,
          archivedAt: null,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          deletedAt: null,
        }),
    }),
    ServerSettings.layerTest(),
  );
  const starts = yield* SandboxConversations.SandboxConversations.pipe(
    Effect.provide(SandboxConversations.layer.pipe(Layer.provide(dependencies))),
  );
  return { ...fixture, starts };
});

it.effect(
  "creates a new independently scoped conversation per request and retries only the same request",
  () =>
    Effect.gen(function* () {
      const { starts, sandbox, service } = yield* conversationStarts;
      const input = { id: sandbox.id, requestId: CommandId.make("conversation") };
      const first = yield* starts.start(input);
      assert.equal((yield* starts.start(input)).threadId, first.threadId);
      const second = yield* starts.start({
        ...input,
        requestId: CommandId.make("second-conversation"),
      });
      assert.notEqual(second.threadId, first.threadId);
      assert.equal(
        (yield* starts.start({ ...input, requestId: CommandId.make("second-conversation") }))
          .threadId,
        second.threadId,
      );
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{
        resourceId: string;
        count: number;
      }>`SELECT resource_id AS "resourceId",count(*) AS count FROM broker_sandbox_conversations GROUP BY resource_id`;
      assert.deepEqual(rows, [{ resourceId: sandbox.id, count: 2 }]);
      assert.equal((yield* service.list).resources[0]?.conversationCount, 2);
      assert.equal((yield* service.create(createInput)).conversationCount, 2);
      const firstExec = yield* service.execForThread({
        threadId: first.threadId,
        providerInstanceId: ProviderInstanceId.make("sandbox-agent"),
        command: "printf shared",
      });
      const secondExec = yield* service.execForThread({
        threadId: second.threadId,
        providerInstanceId: ProviderInstanceId.make("sandbox-agent"),
        command: "cat shared-file",
      });
      assert.equal(firstExec.exitCode, 0);
      assert.equal(secondExec.exitCode, 0);
    }).pipe(Effect.provide(fixtures)),
);

it.effect.each(["queued", "running", "waiting"] as const)(
  "refuses sandbox deletion when a non-first attached conversation is %s",
  (status) =>
    Effect.gen(function* () {
      const { starts, sandbox, service, calls } = yield* conversationStarts;
      const first = yield* starts.start({
        id: sandbox.id,
        requestId: CommandId.make("conversation"),
      });
      const second = yield* starts.start({
        id: sandbox.id,
        requestId: CommandId.make("second-conversation"),
      });
      assert.notEqual(first.threadId, second.threadId);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE broker_sandbox_conversations SET created_at_ms = CASE WHEN thread_id = ${first.threadId} THEN 0 ELSE 1 END`;
      yield* sql`INSERT INTO orchestration_v2_projection_runs (run_id,thread_id,status) VALUES ('second-run',${second.threadId},${status})`;
      const result = yield* Effect.exit(service.remove(sandbox.id));
      assert.equal(result._tag, "Failure");
      assert.equal(calls.filter((call) => call.args[3] === "remove").length, 0);
    }).pipe(Effect.provide(fixtures)),
);

it.effect(
  "conflicts on a request ID already owned by another resource and scopes every history cursor",
  () =>
    Effect.gen(function* () {
      const { starts, sandbox, service } = yield* conversationStarts;
      const first = yield* starts.start({
        id: sandbox.id,
        requestId: CommandId.make("conversation"),
      });
      const secondResource = yield* service.create({
        requestId: CommandId.make("second-resource"),
        name: "Second sandbox",
      });
      assert.equal(secondResource.conversationCount, 0);
      const second = yield* starts.start({
        id: secondResource.id,
        requestId: CommandId.make("second-resource-conversation"),
      });
      assert.equal(
        (yield* starts
          .start({ id: secondResource.id, requestId: CommandId.make("conversation") })
          .pipe(Effect.flip)).category,
        "conflict",
      );
      assert.equal(
        (yield* service
          .listConversations({ id: sandbox.id, cursor: second.threadId })
          .pipe(Effect.flip)).category,
        "not-found",
      );
      assert.equal(
        (yield* service
          .listConversations({ id: secondResource.id, cursor: first.threadId })
          .pipe(Effect.flip)).category,
        "not-found",
      );
      assert.equal(
        (yield* service
          .listConversations({ id: BrokerSandboxResourceId.make("unowned") })
          .pipe(Effect.flip)).category,
        "not-found",
      );
      assert.deepEqual(
        (yield* service.listConversations({ id: secondResource.id })).conversations.map(
          (conversation) => conversation.threadId,
        ),
        [second.threadId],
      );
      assert.deepEqual(
        (yield* service.listConversations({ id: sandbox.id })).conversations.map(
          (conversation) => conversation.threadId,
        ),
        [first.threadId],
      );
    }).pipe(Effect.provide(fixtures)),
);

it.effect(
  "pages metadata newest first with stable equal-time ties and retains deleted cursor anchors",
  () =>
    Effect.gen(function* () {
      const { starts, sandbox, service, operator, layer, calls } = yield* conversationStarts;
      const threads = [];
      for (const request of ["conversation", "second", "third", "fourth"])
        threads.push(
          (yield* starts.start({ id: sandbox.id, requestId: CommandId.make(request) })).threadId,
        );
      const sql = yield* SqlClient.SqlClient;
      for (const [index, threadId] of threads.entries()) {
        yield* sql`UPDATE broker_sandbox_conversations SET created_at_ms = ${index < 2 ? 30 : index === 2 ? 20 : 10} WHERE thread_id = ${threadId}`;
        yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = json_set(payload_json,'$.title',${`Conversation ${index + 1}`}) WHERE thread_id = ${threadId}`;
      }
      const ordered = [...threads.slice(0, 2).sort().reverse(), ...threads.slice(2)];
      yield* sql`INSERT INTO orchestration_v2_projection_runs (run_id,thread_id,status) VALUES ('waiting',${ordered[0]!},'waiting'),('queued',${ordered[1]!},'queued')`;
      const before = calls.length;
      const first = yield* service.listConversations({ id: sandbox.id, limit: 1 });
      assert.equal(first.conversations.length, 1);
      assert.deepEqual(first.conversations[0], {
        threadId: ordered[0],
        title: `Conversation ${threads.indexOf(ordered[0]!) + 1}`,
        active: true,
        createdAtMs: 30,
      });
      assert.equal(first.nextCursor, ordered[0]);
      yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = 'deleted' WHERE thread_id = ${first.nextCursor}`;
      const second = yield* service.listConversations({
        id: sandbox.id,
        limit: 1,
        cursor: first.nextCursor!,
      });
      assert.equal(second.conversations[0]?.threadId, ordered[1]);
      assert.isTrue(second.conversations[0]?.active);
      assert.equal(second.nextCursor, ordered[1]);
      const last = yield* service.listConversations({
        id: sandbox.id,
        limit: 2,
        cursor: second.nextCursor!,
      });
      assert.deepEqual(
        last.conversations.map((conversation) => ({
          id: conversation.threadId,
          active: conversation.active,
        })),
        ordered.slice(2).map((id) => ({ id, active: false })),
      );
      assert.isNull(last.nextCursor);
      assert.equal(calls.length, before);
      assert.equal((yield* service.list).resources[0]?.conversationCount, 3);
      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed'`;
      const removed = yield* service.remove(sandbox.id);
      assert.equal(removed.conversationCount, 3);
      assert.equal((yield* service.remove(sandbox.id)).conversationCount, 3);
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(operator, "invalid configuration");
      const unavailable = yield* BrokerSandboxes.BrokerSandboxes.pipe(Effect.provide(layer));
      assert.deepEqual(
        (yield* unavailable.listConversations({ id: sandbox.id })).conversations.map(
          (conversation) => conversation.threadId,
        ),
        ordered.slice(1),
      );
      for (const limit of [0, 51, 1.5]) {
        assert.equal(
          (yield* decodeConversationsInput({
            id: sandbox.id,
            limit,
          }).pipe(Effect.flip))._tag,
          "SchemaError",
        );
      }
      assert.equal(
        (yield* service
          .listConversations({ id: sandbox.id, cursor: ThreadId.make("missing") })
          .pipe(Effect.flip)).category,
        "not-found",
      );
    }).pipe(Effect.provide(fixtures)),
);
