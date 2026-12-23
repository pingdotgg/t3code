import { CommandId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  BrokerSandboxError,
  BrokerSandboxResourceId,
  type BrokerSandboxCreateInput,
  type BrokerSandboxExecInput,
  type BrokerSandboxExecResult,
  type BrokerSandboxList,
  type BrokerSandboxListConversationsInput,
  type BrokerSandboxListConversationsResult,
  type BrokerSandboxResource,
} from "@t3tools/contracts/brokerSandbox";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type RuntimeMode, type ProviderInteractionMode } from "@t3tools/contracts/providerPolicy";
import { type SandboxBrokerSummary } from "@t3tools/contracts/sandboxService";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProcessRunner from "../processRunner.ts";
import type { SandboxStatusTarget } from "./SandboxStatusTarget.ts";

const configurationPath = Config.option(Config.String("T3CODE_SANDBOX_CONFIG"));
const BrokerConfiguration = Schema.Struct({
  binary: Schema.String,
  profile: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/)),
  provider: Schema.Literal("e2b"),
  image: Schema.String.check(Schema.isPattern(/^[^\s\0]+$/)),
});
const Configuration = Schema.fromJsonString(
  Schema.Struct({
    ...BrokerConfiguration.fields,
    conversation: Schema.optionalKey(
      Schema.Struct({ projectId: ProjectId, modelSelection: ModelSelection }),
    ),
  }),
);
type Configuration = typeof Configuration.Type;
const LeaseId = Schema.String.check(Schema.isPattern(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/));
const Deadline = Schema.Struct({
  secs_since_epoch: Schema.Number.check(
    Schema.isInt(),
    Schema.isBetween({ minimum: 1, maximum: Math.floor(Number.MAX_SAFE_INTEGER / 1000) }),
  ),
});
const Grant = Schema.fromJsonString(
  Schema.Struct({ lease_id: LeaseId, provider: Schema.Literal("e2b"), deadline: Deadline }),
);
const Lookup = Schema.fromJsonString(
  Schema.Struct({
    lease_id: LeaseId,
    provider: Schema.Literal("e2b"),
    name: Schema.optional(Schema.String),
    status: Schema.String,
    deadline: Deadline,
  }),
);
const Removed = Schema.fromJsonString(
  Schema.Struct({ lease_id: LeaseId, outcome: Schema.Literal("deleted") }),
);
const ExitReceipt = Schema.fromJsonString(
  Schema.Struct({ exit_code: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 })) }),
);
const encodeConfiguration = Schema.encodeEffect(Schema.fromJsonString(BrokerConfiguration));
const decodeConfiguration = Schema.decodeEffect(Configuration);
const decodeLookup = Schema.decodeEffect(Lookup);
const decodeGrant = Schema.decodeEffect(Grant);
const decodeRemoved = Schema.decodeEffect(Removed);
const decodeExitReceipt = Schema.decodeEffect(ExitReceipt);

export interface ConversationBinding {
  readonly threadId: ThreadId;
  readonly resourceId: BrokerSandboxResourceId;
  readonly requestId: CommandId;
  readonly projectId: ProjectId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly controlRoot: string;
}

interface RecordRow extends Omit<BrokerSandboxResource, "conversationCount"> {
  readonly requestId: string;
  readonly brokerName: string;
  readonly configuration: string;
  readonly timeoutMs: number;
}
const resource = (row: RecordRow, conversationCount: number): BrokerSandboxResource => ({
  conversationCount,
  id: row.id,
  name: row.name,
  provider: "e2b",
  leaseId: row.leaseId,
  state: row.state,
  deadlineMs: row.deadlineMs,
  createdAtMs: row.createdAtMs,
  observedAtMs: row.observedAtMs,
});

export class BrokerSandboxes extends Context.Service<
  BrokerSandboxes,
  {
    readonly list: Effect.Effect<BrokerSandboxList, BrokerSandboxError>;
    readonly statusSnapshot: Effect.Effect<
      {
        readonly broker: SandboxBrokerSummary;
        readonly targets: ReadonlyArray<SandboxStatusTarget>;
      },
      BrokerSandboxError
    >;
    readonly listConversations: (
      input: BrokerSandboxListConversationsInput,
    ) => Effect.Effect<BrokerSandboxListConversationsResult, BrokerSandboxError>;
    readonly conversationConfiguration: Configuration["conversation"];
    readonly prepareConversation: (input: {
      readonly id: BrokerSandboxResourceId;
      readonly requestId: CommandId;
      readonly controlRoot: string;
    }) => Effect.Effect<ConversationBinding, BrokerSandboxError>;
    readonly assertConversationRuntime: (input: {
      readonly threadId: ThreadId;
      readonly providerInstanceId: ProviderInstanceId;
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode: ProviderInteractionMode;
      readonly projectId: ProjectId;
      readonly cwd: string;
    }) => Effect.Effect<boolean, BrokerSandboxError>;
    readonly execForThread: (input: {
      readonly threadId: ThreadId;
      readonly providerInstanceId: ProviderInstanceId;
      readonly command: string;
    }) => Effect.Effect<BrokerSandboxExecResult, BrokerSandboxError>;
    readonly create: (
      input: BrokerSandboxCreateInput,
    ) => Effect.Effect<BrokerSandboxResource, BrokerSandboxError>;
    readonly remove: (
      id: BrokerSandboxResourceId,
    ) => Effect.Effect<BrokerSandboxResource, BrokerSandboxError>;
    readonly exec: (
      input: BrokerSandboxExecInput,
    ) => Effect.Effect<BrokerSandboxExecResult, BrokerSandboxError>;
  }
>()("t3/workspace/BrokerSandboxes") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const runner = yield* ProcessRunner.ProcessRunner;
  const lock = yield* Semaphore.make(1);
  const operatorFile = yield* configurationPath;
  const configuration = yield* Effect.gen(function* () {
    if (Option.isNone(operatorFile) || !path.isAbsolute(operatorFile.value)) return undefined;
    const decoded = yield* fs
      .readFileString(operatorFile.value)
      .pipe(Effect.flatMap(decodeConfiguration));
    return path.isAbsolute(decoded.binary) ? decoded : undefined;
  }).pipe(Effect.orElseSucceed(() => undefined));
  const configurationStatus = Option.isNone(operatorFile)
    ? "not-configured"
    : configuration === undefined
      ? "error"
      : "ready";
  const encodedConfiguration =
    configuration === undefined
      ? undefined
      : yield* encodeConfiguration(configuration).pipe(
          Effect.mapError((cause) => new BrokerSandboxError({ category: "configuration", cause })),
        );
  const columns = sql`
    id, request_id AS "requestId", name, broker_name AS "brokerName", configuration,
    timeout_ms AS "timeoutMs", lease_id AS "leaseId", state, deadline_ms AS "deadlineMs",
    created_at_ms AS "createdAtMs", observed_at_ms AS "observedAtMs", 'e2b' AS provider
  `;
  const requireConfiguration = (row?: RecordRow) =>
    configuration === undefined || (row !== undefined && row.configuration !== encodedConfiguration)
      ? Effect.fail(new BrokerSandboxError({ category: "configuration" }))
      : Effect.succeed(configuration);
  const read = Effect.fnUntraced(function* (id: BrokerSandboxResourceId) {
    const rows =
      yield* sql<RecordRow>`SELECT ${columns} FROM broker_sandboxes WHERE id = ${id}`.pipe(
        Effect.mapError((cause) => new BrokerSandboxError({ category: "unavailable", cause })),
      );
    if (rows[0] === undefined) return yield* new BrokerSandboxError({ category: "not-found" });
    return rows[0];
  });
  const run = (config: Configuration, args: readonly string[], creating = false) =>
    runner
      .run({
        command: config.binary,
        args: ["--profile", config.profile, "--json", ...args],
        timeout: creating ? "120 seconds" : "30 seconds",
        maxOutputBytes: 16 * 1024,
        outputMode: "truncate",
        stdin: "",
      })
      .pipe(Effect.mapError((cause) => new BrokerSandboxError({ category: "unavailable", cause })));
  const find = Effect.fn("BrokerSandboxes.find")(function* (row: RecordRow) {
    const config = yield* requireConfiguration(row);
    const result = yield* run(config, ["get", row.brokerName]);
    if (result.code !== 0) {
      if (
        result.code === 1 &&
        result.stderr.includes(`sandbox with name "${row.brokerName}" not found`)
      ) {
        return undefined;
      }
      return yield* new BrokerSandboxError({ category: "unavailable" });
    }
    const receipt = yield* decodeLookup(result.stdout).pipe(
      Effect.mapError((cause) => new BrokerSandboxError({ category: "invalid-receipt", cause })),
    );
    if (
      (row.leaseId !== null && row.leaseId !== receipt.lease_id) ||
      (receipt.name !== undefined && receipt.name !== row.brokerName)
    ) {
      return yield* new BrokerSandboxError({ category: "invalid-receipt" });
    }
    return receipt;
  });
  const observe = Effect.fn("BrokerSandboxes.observe")(function* (row: RecordRow) {
    if (row.state === "stopped") return row;
    const receipt = yield* find(row);
    if (receipt === undefined)
      return { ...row, state: row.leaseId === null ? "creating" : "unknown" } satisfies RecordRow;
    const state =
      receipt.status === "running" || receipt.status === "paused" ? receipt.status : "unknown";
    const observedAtMs = yield* Clock.currentTimeMillis;
    const deadlineMs = receipt.deadline.secs_since_epoch * 1000;
    yield* sql`
      UPDATE broker_sandboxes SET lease_id = ${receipt.lease_id}, state = ${state},
        deadline_ms = ${deadlineMs}, observed_at_ms = ${observedAtMs} WHERE id = ${row.id}
    `.pipe(Effect.mapError((cause) => new BrokerSandboxError({ category: "unavailable", cause })));
    return {
      ...row,
      leaseId: receipt.lease_id,
      state,
      deadlineMs,
      observedAtMs,
    } satisfies RecordRow;
  });
  const conversationColumns = sql`thread_id AS "threadId", resource_id AS "resourceId", request_id AS "requestId", project_id AS "projectId", provider_instance_id AS "providerInstanceId", control_root AS "controlRoot"`;
  const bindingForThread = Effect.fnUntraced(function* (threadId: ThreadId) {
    const rows =
      yield* sql<ConversationBinding>`SELECT ${conversationColumns} FROM broker_sandbox_conversations WHERE thread_id = ${threadId}`.pipe(
        Effect.mapError((cause) => new BrokerSandboxError({ category: "unavailable", cause })),
      );
    return rows[0];
  });
  const conversationCount = Effect.fnUntraced(function* (id: BrokerSandboxResourceId) {
    const rows = yield* sql<{ count: number }>`SELECT count(*) AS count
      FROM broker_sandbox_conversations c JOIN orchestration_v2_projection_threads t ON t.thread_id = c.thread_id
      WHERE c.resource_id = ${id} AND t.deleted_at IS NULL`.pipe(
      Effect.mapError((cause) => new BrokerSandboxError({ category: "unavailable", cause })),
    );
    return rows[0]?.count ?? 0;
  });
  const toResource = Effect.fnUntraced(function* (row: RecordRow) {
    return resource(row, yield* conversationCount(row.id));
  });
  const listConversations = Effect.fn("BrokerSandboxes.listConversations")(function* (
    input: BrokerSandboxListConversationsInput,
  ) {
    yield* read(input.id);
    const limit = input.limit ?? 20;
    let anchor: { threadId: ThreadId; createdAtMs: number } | undefined;
    if (input.cursor !== undefined) {
      const rows = yield* sql<{
        threadId: ThreadId;
        createdAtMs: number;
      }>`SELECT thread_id AS "threadId",created_at_ms AS "createdAtMs"
        FROM broker_sandbox_conversations WHERE resource_id = ${input.id} AND thread_id = ${input.cursor}`.pipe(
        Effect.mapError((cause) => new BrokerSandboxError({ category: "unavailable", cause })),
      );
      anchor = rows[0];
      if (anchor === undefined) return yield* new BrokerSandboxError({ category: "not-found" });
    }
    const page =
      anchor === undefined
        ? sql`1 = 1`
        : sql`(c.created_at_ms < ${anchor.createdAtMs} OR (c.created_at_ms = ${anchor.createdAtMs} AND c.thread_id < ${anchor.threadId}))`;
    const rows = yield* sql<{
      threadId: ThreadId;
      title: string;
      createdAtMs: number;
      active: number;
    }>`SELECT c.thread_id AS "threadId",json_extract(t.payload_json,'$.title') AS title,c.created_at_ms AS "createdAtMs",
      EXISTS (SELECT 1 FROM orchestration_v2_projection_runs r WHERE r.thread_id = c.thread_id AND r.status IN ('preparing','queued','starting','running','waiting')) AS active
      FROM broker_sandbox_conversations c JOIN orchestration_v2_projection_threads t ON t.thread_id = c.thread_id
      WHERE c.resource_id = ${input.id} AND t.deleted_at IS NULL AND ${page}
      ORDER BY c.created_at_ms DESC,c.thread_id DESC LIMIT ${limit + 1}`.pipe(
      Effect.mapError((cause) => new BrokerSandboxError({ category: "unavailable", cause })),
    );
    const conversations = rows.slice(0, limit).map((row) => ({ ...row, active: row.active !== 0 }));
    return {
      conversations,
      nextCursor: rows.length > limit ? (conversations.at(-1)?.threadId ?? null) : null,
    };
  });
  const list = Effect.gen(function* () {
    const rows =
      yield* sql<RecordRow>`SELECT ${columns} FROM broker_sandboxes ORDER BY created_at_ms DESC`.pipe(
        Effect.mapError((cause) => new BrokerSandboxError({ category: "unavailable", cause })),
      );
    const resources = yield* Effect.forEach(rows, (row) =>
      observe(row).pipe(
        Effect.orElseSucceed(() => ({ ...row, state: "unknown" }) satisfies RecordRow),
        Effect.flatMap(toResource),
      ),
    );
    return {
      configured: configuration !== undefined,
      conversationConfigured: configuration?.conversation !== undefined,
      configurationStatus,
      ...(configuration === undefined
        ? {}
        : { configuration: { provider: configuration.provider, profile: configuration.profile } }),
      resources,
    } satisfies BrokerSandboxList;
  });
  const readStatusSnapshot = Effect.fn("BrokerSandboxes.readStatusSnapshot")(function* () {
    const [row] = yield* sql<{
      count: number;
    }>`SELECT count(*) AS count FROM broker_sandboxes`.pipe(
      Effect.mapError((cause) => new BrokerSandboxError({ category: "unavailable", cause })),
    );
    return {
      broker: {
        configured: configuration !== undefined,
        conversationConfigured: configuration?.conversation !== undefined,
        configurationStatus,
        ...(configuration === undefined
          ? {}
          : {
              configuration: { provider: configuration.provider, profile: configuration.profile },
            }),
        recordedResourceCount: row?.count ?? 0,
      } satisfies SandboxBrokerSummary,
      targets:
        configuration === undefined
          ? []
          : ([
              {
                binary: configuration.binary,
                profile: configuration.profile,
                provider: configuration.provider,
              },
            ] satisfies ReadonlyArray<SandboxStatusTarget>),
    };
  });
  const create = Effect.fn("BrokerSandboxes.create")(function* (input: BrokerSandboxCreateInput) {
    const config = yield* requireConfiguration();
    const timeoutMs = input.timeoutMs ?? 900_000;
    const name = input.name.trim();
    const existing =
      yield* sql<RecordRow>`SELECT ${columns} FROM broker_sandboxes WHERE request_id = ${input.requestId}`.pipe(
        Effect.mapError((cause) => new BrokerSandboxError({ category: "unavailable", cause })),
      );
    if (existing[0] !== undefined) {
      if (
        existing[0].name !== name ||
        existing[0].timeoutMs !== timeoutMs ||
        existing[0].configuration !== encodedConfiguration
      ) {
        return yield* new BrokerSandboxError({ category: "conflict" });
      }
      return yield* toResource(yield* observe(existing[0]));
    }
    const id = BrokerSandboxResourceId.make(yield* random.uuidV4());
    const brokerName = `t3-${id}`;
    const createdAtMs = yield* Clock.currentTimeMillis;
    const storedConfiguration = yield* encodeConfiguration(config).pipe(
      Effect.mapError((cause) => new BrokerSandboxError({ category: "configuration", cause })),
    );
    yield* sql`
      INSERT INTO broker_sandboxes (id, request_id, name, broker_name, configuration, timeout_ms, state, created_at_ms)
      VALUES (${id}, ${input.requestId}, ${name}, ${brokerName}, ${storedConfiguration}, ${timeoutMs}, 'creating', ${createdAtMs})
    `.pipe(Effect.mapError((cause) => new BrokerSandboxError({ category: "unavailable", cause })));
    const result = yield* run(
      config,
      [
        "create",
        "--provider",
        config.provider,
        "--image",
        config.image,
        "--name",
        brokerName,
        "--timeout",
        String(timeoutMs),
        "--network-policy",
        "deny-all",
      ],
      true,
    );
    if (result.code !== 0) return yield* new BrokerSandboxError({ category: "unavailable" });
    const receipt = yield* decodeGrant(result.stdout).pipe(
      Effect.mapError((cause) => new BrokerSandboxError({ category: "invalid-receipt", cause })),
    );
    yield* sql`
      UPDATE broker_sandboxes SET lease_id = ${receipt.lease_id}, deadline_ms = ${receipt.deadline.secs_since_epoch * 1000}
      WHERE id = ${id}
    `.pipe(Effect.mapError((cause) => new BrokerSandboxError({ category: "unavailable", cause })));
    return yield* toResource(yield* observe(yield* read(id)));
  }, lock.withPermits(1));
  const remove = Effect.fn("BrokerSandboxes.remove")(function* (id: BrokerSandboxResourceId) {
    const row = yield* read(id);
    if (row.state === "stopped") return yield* toResource(row);
    const active = yield* sql<{
      count: number;
    }>`SELECT count(*) AS count FROM orchestration_v2_projection_runs r
      JOIN broker_sandbox_conversations c ON c.thread_id = r.thread_id
      WHERE c.resource_id = ${id} AND r.status IN ('preparing','queued','starting','running','waiting')`.pipe(
      Effect.mapError((cause) => new BrokerSandboxError({ category: "unavailable", cause })),
    );
    if ((active[0]?.count ?? 0) > 0) return yield* new BrokerSandboxError({ category: "in-use" });
    const config = yield* requireConfiguration(row);
    const receipt = yield* find(row);
    const leaseId = receipt?.lease_id ?? row.leaseId;
    if (leaseId === null) return yield* new BrokerSandboxError({ category: "not-running" });
    yield* sql`UPDATE broker_sandboxes SET state = 'stopping' WHERE id = ${id}`.pipe(
      Effect.mapError((cause) => new BrokerSandboxError({ category: "unavailable", cause })),
    );
    const result = yield* run(config, ["remove", leaseId]);
    if (result.code !== 0) return yield* new BrokerSandboxError({ category: "unavailable" });
    const removed = yield* decodeRemoved(result.stdout).pipe(
      Effect.mapError((cause) => new BrokerSandboxError({ category: "invalid-receipt", cause })),
    );
    if (removed.lease_id !== leaseId)
      return yield* new BrokerSandboxError({ category: "invalid-receipt" });
    const observedAtMs = yield* Clock.currentTimeMillis;
    yield* sql`UPDATE broker_sandboxes SET state = 'stopped', lease_id = ${leaseId}, observed_at_ms = ${observedAtMs} WHERE id = ${id}`.pipe(
      Effect.mapError((cause) => new BrokerSandboxError({ category: "unavailable", cause })),
    );
    return yield* toResource({ ...row, leaseId, state: "stopped", observedAtMs });
  }, lock.withPermits(1));
  const exec = Effect.fn("BrokerSandboxes.exec")(function* (input: BrokerSandboxExecInput) {
    const row = yield* read(input.id);
    const config = yield* requireConfiguration(row);
    if (row.state === "stopped" || row.state === "stopping")
      return yield* new BrokerSandboxError({ category: "not-running" });
    const live = yield* find(row);
    if (
      live?.status !== "running" ||
      live.deadline.secs_since_epoch * 1000 <= (yield* Clock.currentTimeMillis)
    )
      return yield* new BrokerSandboxError({ category: "not-running" });
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const tmp = yield* fs
          .makeTempDirectoryScoped({ prefix: "t3-sandbox-exec-" })
          .pipe(
            Effect.mapError((cause) => new BrokerSandboxError({ category: "unavailable", cause })),
          );
        const receiptPath = path.join(tmp, "exit.json");
        const result = yield* run(config, [
          "exec",
          live.lease_id,
          "--exit-receipt",
          receiptPath,
          "--timeout",
          "20",
          "--",
          "/bin/sh",
          "-c",
          input.command,
        ]);
        const receipt = yield* fs.readFileString(receiptPath).pipe(
          Effect.flatMap(decodeExitReceipt),
          Effect.mapError((cause) => new BrokerSandboxError({ category: "unavailable", cause })),
        );
        if (result.code !== receipt.exit_code)
          return yield* new BrokerSandboxError({ category: "invalid-receipt" });
        return {
          stdout: result.stdout,
          stderr: result.stderr,
          exitCode: receipt.exit_code,
          truncated: result.stdoutTruncated || result.stderrTruncated,
        };
      }),
    );
  });
  const prepareConversation = Effect.fn("BrokerSandboxes.prepareConversation")(function* (input: {
    readonly id: BrokerSandboxResourceId;
    readonly requestId: CommandId;
    readonly controlRoot: string;
  }) {
    const row = yield* read(input.id);
    yield* requireConfiguration(row);
    const configured = configuration?.conversation;
    if (configured === undefined)
      return yield* new BrokerSandboxError({ category: "configuration" });
    if (!path.isAbsolute(input.controlRoot))
      return yield* new BrokerSandboxError({ category: "configuration" });
    const controlRoot = yield* fs
      .realPath(input.controlRoot)
      .pipe(
        Effect.mapError((cause) => new BrokerSandboxError({ category: "configuration", cause })),
      );
    const existing =
      yield* sql<ConversationBinding>`SELECT ${conversationColumns} FROM broker_sandbox_conversations WHERE request_id = ${input.requestId}`.pipe(
        Effect.mapError((cause) => new BrokerSandboxError({ category: "unavailable", cause })),
      );
    if (existing[0] !== undefined) {
      if (
        existing[0].resourceId !== input.id ||
        existing[0].projectId !== configured.projectId ||
        existing[0].providerInstanceId !== configured.modelSelection.instanceId ||
        existing[0].controlRoot !== controlRoot
      )
        return yield* new BrokerSandboxError({ category: "conflict" });
      return existing[0];
    }
    if (row.state === "stopped" || row.state === "stopping")
      return yield* new BrokerSandboxError({ category: "not-running" });
    const live = yield* find(row);
    if (
      live?.status !== "running" ||
      live.deadline.secs_since_epoch * 1000 <= (yield* Clock.currentTimeMillis)
    )
      return yield* new BrokerSandboxError({ category: "not-running" });
    const entries = yield* fs
      .readDirectory(controlRoot)
      .pipe(
        Effect.mapError((cause) => new BrokerSandboxError({ category: "configuration", cause })),
      );
    if (entries.length !== 0) return yield* new BrokerSandboxError({ category: "configuration" });
    const threadId = ThreadId.make(`sandbox:${yield* random.uuidV4()}`);
    const createdAtMs = yield* Clock.currentTimeMillis;
    yield* sql`INSERT INTO broker_sandbox_conversations (thread_id, resource_id, request_id, project_id, provider_instance_id, control_root, created_at_ms) VALUES (${threadId},${input.id},${input.requestId},${configured.projectId},${configured.modelSelection.instanceId},${controlRoot},${createdAtMs})`.pipe(
      Effect.mapError((cause) => new BrokerSandboxError({ category: "unavailable", cause })),
    );
    return {
      threadId,
      resourceId: input.id,
      requestId: input.requestId,
      projectId: configured.projectId,
      providerInstanceId: configured.modelSelection.instanceId,
      controlRoot,
    };
  }, lock.withPermits(1));
  const assertConversationRuntime = Effect.fn("BrokerSandboxes.assertConversationRuntime")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly providerInstanceId: ProviderInstanceId;
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode: ProviderInteractionMode;
      readonly projectId: ProjectId;
      readonly cwd: string;
    }) {
      const binding = yield* bindingForThread(input.threadId);
      if (binding === undefined) return false;
      if (
        binding.providerInstanceId !== input.providerInstanceId ||
        binding.projectId !== input.projectId ||
        binding.controlRoot !==
          (yield* fs
            .realPath(input.cwd)
            .pipe(
              Effect.mapError(
                (cause) => new BrokerSandboxError({ category: "configuration", cause }),
              ),
            ))
      )
        return yield* new BrokerSandboxError({ category: "configuration" });
      if (input.runtimeMode !== "full-access" || input.interactionMode !== "default")
        return yield* new BrokerSandboxError({ category: "unsupported-mode" });
      const row = yield* read(binding.resourceId);
      if (row.state === "stopped" || row.state === "stopping")
        return yield* new BrokerSandboxError({ category: "not-running" });
      const live = yield* find(row);
      if (
        live?.status !== "running" ||
        live.deadline.secs_since_epoch * 1000 <= (yield* Clock.currentTimeMillis)
      )
        return yield* new BrokerSandboxError({ category: "not-running" });
      return true;
    },
    lock.withPermits(1),
  );
  const execForThread = Effect.fn("BrokerSandboxes.execForThread")(function* (input: {
    readonly threadId: ThreadId;
    readonly providerInstanceId: ProviderInstanceId;
    readonly command: string;
  }) {
    const binding = yield* bindingForThread(input.threadId);
    if (binding === undefined || binding.providerInstanceId !== input.providerInstanceId)
      return yield* new BrokerSandboxError({ category: "not-found" });
    const owners = yield* sql<{
      runtimeMode: RuntimeMode;
      interactionMode: ProviderInteractionMode;
      providerInstanceId: ProviderInstanceId;
      projectId: ProjectId;
    }>`SELECT json_extract(payload_json,'$.runtimeMode') AS "runtimeMode",json_extract(payload_json,'$.interactionMode') AS "interactionMode",json_extract(payload_json,'$.modelSelection.instanceId') AS "providerInstanceId",project_id AS "projectId" FROM orchestration_v2_projection_threads WHERE thread_id = ${input.threadId} AND deleted_at IS NULL`.pipe(
      Effect.mapError((cause) => new BrokerSandboxError({ category: "unavailable", cause })),
    );
    const owner = owners[0];
    if (
      owner === undefined ||
      owner.providerInstanceId !== binding.providerInstanceId ||
      owner.projectId !== binding.projectId
    )
      return yield* new BrokerSandboxError({ category: "not-found" });
    if (owner.runtimeMode !== "full-access" || owner.interactionMode !== "default")
      return yield* new BrokerSandboxError({ category: "unsupported-mode" });
    return yield* exec({ id: binding.resourceId, command: input.command });
  }, lock.withPermits(1));
  return BrokerSandboxes.of({
    list: lock.withPermits(1)(list),
    statusSnapshot: readStatusSnapshot(),
    listConversations,
    create,
    remove,
    exec: Effect.fn("BrokerSandboxes.execOwned")((input) => lock.withPermits(1)(exec(input))),
    conversationConfiguration: configuration?.conversation,
    prepareConversation,
    assertConversationRuntime,
    execForThread,
  });
});

export const layer = Layer.effect(BrokerSandboxes, make);
