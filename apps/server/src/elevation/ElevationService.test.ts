// oxlint-disable effecttsgo/node-builtin-import -- Plays the PAM module over a real Unix socket and fakes sudo with scripts.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  ELEVATION_CAPABILITY_SIGNATURE_CONTEXT,
  ELEVATION_SIGNATURE_CONTEXT,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  decodeElevationBase64Url,
  type ElevationError,
  type ElevationKeyId,
  type ElevationRequestId,
  type OrchestrationV2ServerCommand,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { ProviderProcesses, type ProviderProcess } from "@t3tools/shared/ProviderProcesses";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import capabilityVectorsJson from "../../../../packages/contracts/test-vectors/capability-approval.json" with { type: "json" };
import vectorsJson from "../../../../packages/contracts/test-vectors/device-approval.json" with { type: "json" };
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ElevationService from "./ElevationService.ts";

const registration = (name: string) => {
  const vector = vectorsJson.webauthnRegistrations.find((candidate) => candidate.name === name);
  if (vector === undefined) throw new Error(`No registration vector ${name}`);
  return vector.authenticatorData;
};

/** The `synced` vector's registration, saved by the authenticator `aaguid` names. */
const syncedRegistrationFrom = (aaguid: string) => {
  const bytes = Buffer.from(registration("synced"), "base64url");
  Buffer.from(aaguid.replaceAll("-", ""), "hex").copy(bytes, 37);
  return bytes.toString("base64url");
};

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for elevation requests"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(
    Layer.provide(PlatformNodeCrypto.layerDigest),
    Layer.provide(layerDatabase),
  ),
  EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "elevation-service" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
  ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer)),
);

const threadId = ThreadId.make("thread:elevation");
const runId = RunId.make("run:elevation");
const nodeId = NodeId.make("node:elevation");

const basic = vectorsJson.payloads[0]!;
const payloadBytes = decodeElevationBase64Url(basic.payload)!;
const commandText = basic.decoded.argv.join(" ");
const enrolledKeyId = vectorsJson.keys.enrolled.keyId as ElevationKeyId;

/** Signs as an enrolled phone would. */
const sign = (keyPkcs8: string, bytes: Uint8Array, context = ELEVATION_SIGNATURE_CONTEXT) =>
  NodeCrypto.sign("sha256", Buffer.concat([Buffer.from(context, "latin1"), bytes]), {
    key: Buffer.from(decodeElevationBase64Url(keyPkcs8)!),
    format: "der",
    type: "pkcs8",
  }).toString("base64url");

const server = { pid: 4242, startTime: 1 };
const chainEntry = (pid: number, argv: ReadonlyArray<string>, startTime = 7) => ({
  pid,
  ppid: 0,
  startTime,
  exe: null,
  argv,
  argvTruncated: false,
});
const serverEntry = chainEntry(server.pid, ["node", "t3"], server.startTime);
const hello = (chain: ReadonlyArray<ReturnType<typeof chainEntry>>) => ({
  type: "hello",
  v: 1,
  user: "me",
  uid: 501,
  service: "sudo",
  host: { name: "macbook", machineId: basic.decoded.host.machineId },
  argv: basic.decoded.argv,
  cwd: "/repo",
  chain,
});
// Codex execs the agent's shell under its shared app-server.
const agentChain = [
  chainEntry(500, ["/bin/zsh", "-lc", commandText]),
  chainEntry(300, ["codex", "app-server"]),
  serverEntry,
];

const setupRunningThread = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create-elevation"),
    threadId,
    projectId: ProjectId.make("project:elevation"),
    title: "Elevation",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  yield* projections.apply({
    id: EventId.make("elevation:run"),
    type: "run.created",
    threadId,
    occurredAt: now,
    payload: {
      id: runId,
      threadId,
      ordinal: 1,
      providerInstanceId: instanceId,
      modelSelection,
      providerThreadId: null,
      userMessageId: MessageId.make("message:elevation"),
      rootNodeId: nodeId,
      activeAttemptId: null,
      status: "running",
      requestedAt: now,
      startedAt: now,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
    },
  });
  yield* projections.apply({
    id: EventId.make("elevation:command"),
    type: "turn-item.updated",
    threadId,
    runId,
    nodeId,
    providerInstanceId: instanceId,
    occurredAt: now,
    payload: {
      id: TurnItemId.make("turn-item:command"),
      threadId,
      runId,
      nodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "running",
      title: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "command_execution",
      input: commandText,
      description: "Free disk space",
    },
  });
});

interface Fixture {
  readonly dir: string;
  readonly socketPath: string;
  readonly service: ElevationService.ElevationService["Service"];
  /** Every elevation command the service dispatched, in order. */
  readonly commands: Queue.Queue<OrchestrationV2ServerCommand>;
}

const installedHelper = (dir: string) => NodePath.join(dir, "lib", "t3-elevation", "t3-elevation");

const writeScript = (path: string, text: string) =>
  NodeFSP.writeFile(path, `#!/bin/sh\n${text}`, { mode: 0o755 });

const makeFixture = Effect.fn("test.makeFixture")(function* (options?: {
  readonly peerUid?: number;
  readonly capabilityPeerUids?: ReadonlyArray<number>;
  readonly providerProcesses?: ReadonlyArray<ProviderProcess>;
  /** Set to run without peer credentials, as under Electron's Node. */
  readonly plausiblePeer?: (hello: { readonly chain: ReadonlyArray<{ pid: number }> }) => boolean;
  /** A fresh machine: no override, nothing installed, and this helper (or none) shipped. */
  readonly bundledOnly?: "helper" | null;
  /** Holds the store's live-run read until this completes, as a busy database would. */
  readonly liveRunsRead?: Deferred.Deferred<void>;
}) {
  // `/tmp`, not `os.tmpdir()`: a long TMPDIR pushes the socket past the
  // service's Unix socket path limit, and it then reports itself unsupported.
  const dir = yield* Effect.acquireRelease(
    Effect.promise(() => NodeFSP.mkdtemp("/tmp/t3-elev-")),
    (directory) => Effect.promise(() => NodeFSP.rm(directory, { recursive: true, force: true })),
  );
  const socketPath = NodePath.join(dir, "elevation.sock");
  const etcDir = NodePath.join(dir, "etc");
  yield* Effect.promise(async () => {
    await NodeFSP.mkdir(NodePath.join(etcDir, "users"), { recursive: true });
    await NodeFSP.mkdir(NodePath.join(etcDir, "keys", "me"), { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(etcDir, "users", "me.toml"),
      `version = 1\nenabled = true\nsocket = ${JSON.stringify(socketPath)}\n`,
    );
    await NodeFSP.writeFile(
      NodePath.join(etcDir, "keys", "me", `${enrolledKeyId}.json`),
      JSON.stringify({
        version: 1,
        keyId: enrolledKeyId,
        alg: "es256",
        publicKey: vectorsJson.keys.enrolled.spkiDer,
        label: "Pixel",
        securityLevel: "strongbox",
        enrolledAt: "2026-10-30T12:00:00Z",
      }),
    );
    // sudo strips its options and runs the command; the log shows what it got.
    // With a `touch-id` file PAM approves without asking for the password, and
    // with `no-approval` nothing approves `sudo -n`. A `hold` FIFO keeps sudo
    // running until the test writes to it, as the PAM module would.
    await writeScript(
      NodePath.join(dir, "sudo"),
      `printf '%s\\n' "$@" > "${dir}/sudo.args"
while [ $# -gt 0 ]; do
  case "$1" in -S) S=1; shift;; -n) N=1; shift;; -k) shift;; -p) shift 2;; *) break;; esac
done
if [ -n "$N" ] && [ -e "${dir}/no-approval" ]; then
  echo "sudo: a password is required" >&2; exit 1
fi
if [ -n "$S" ] && [ ! -e "${dir}/touch-id" ]; then
  IFS= read -r password
  if [ "$password" != "hunter2" ]; then echo "Sorry, try again." >&2; exit 1; fi
fi
if [ -p "${dir}/hold" ]; then read -r _ < "${dir}/hold"; fi
exec "$@"
`,
    );
    const helper = `printf '%s\\n' "$@" > "${dir}/helper.args"
case "$1" in
  status) echo '{"ok":true,"protocol":1,"platform":"test","checks":[],"config":null,"keys":[],"plannedChanges":[{"path":"/etc/pam.d/sudo","summary":"Add the device approval line"}],"setupOutsideT3":true}';;
  install)
    while [ $# -gt 0 ]; do [ "$1" = "--key" ] && cp "$2" "${dir}/helper.key"; shift; done
    echo '{"ok":true}';;
  enroll) cat > "${dir}/helper.stdin"; echo '{"ok":true}';;
  revoke) echo '{"ok":false,"error":{"code":"not_found","message":"No such key"}}'; exit 1;;
  policy) echo '{"ok":true}';;
esac
`;
    // The dev override, and the copy install leaves, closed to others like a root-owned one.
    await writeScript(NodePath.join(dir, "helper"), helper);
    await NodeFSP.mkdir(NodePath.dirname(installedHelper(dir)), { recursive: true });
    await NodeFSP.chmod(NodePath.join(dir, "lib"), 0o755);
    await NodeFSP.chmod(NodePath.dirname(installedHelper(dir)), 0o755);
    if (options?.bundledOnly === undefined) await writeScript(installedHelper(dir), helper);
  });

  const commands = yield* Queue.unbounded<OrchestrationV2ServerCommand>();
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const spy = Orchestrator.OrchestratorV2.of({
    ...orchestrator,
    dispatch: (command) =>
      orchestrator
        .dispatch(command)
        .pipe(
          Effect.tap(() =>
            command.type.startsWith("elevation_request.")
              ? Queue.offer(commands, command)
              : Effect.void,
          ),
        ),
  });
  const listed = options?.providerProcesses ?? [];
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const liveRunsRead = options?.liveRunsRead;
  const service = yield* ElevationService.make({
    user: "me",
    socketPath,
    hostPaths: {
      etcDir,
      pamDir: NodePath.join(dir, "pam.d"),
      helperPath: installedHelper(dir),
      helperRoot: dir,
      rootUid: NodeOS.userInfo().uid,
      platform: "darwin",
    },
    helperOverride: options?.bundledOnly === undefined ? NodePath.join(dir, "helper") : null,
    bundledHelperPath: options?.bundledOnly === "helper" ? NodePath.join(dir, "helper") : null,
    sudoPath: NodePath.join(dir, "sudo"),
    attestation: "release",
    devicesStatePath: NodePath.join(dir, "elevation-devices.json"),
    server: () => server,
    trustedPeerUid: 0,
    capabilityPeerUids: options?.capabilityPeerUids ?? null,
    peerUid: () => (options?.plausiblePeer === undefined ? (options?.peerUid ?? 0) : null),
    peerCredentialsSupported: () => options?.plausiblePeer === undefined,
    plausiblePeer: options?.plausiblePeer ?? (() => true),
  }).pipe(
    Effect.provideService(Orchestrator.OrchestratorV2, spy),
    Effect.provideService(
      ProjectionStore.ProjectionStoreV2,
      liveRunsRead === undefined
        ? projections
        : ProjectionStore.ProjectionStoreV2.of({
            ...projections,
            listLiveRunThreadIds: () =>
              Deferred.await(liveRunsRead).pipe(Effect.andThen(projections.listLiveRunThreadIds())),
          }),
    ),
    Effect.provideService(HostProcess.Platform, "darwin"),
    Effect.provideService(ProviderProcesses, { register: () => () => {}, list: () => listed }),
  );
  // Status starts the listener once the config points at this server.
  assert.isTrue((yield* service.status).ownsApprovals);
  return { dir, socketPath, service, commands } satisfies Fixture;
});

/** Plays the PAM module's side of one connection. */
const connectModule = Effect.fn("test.connectModule")(function* (socketPath: string) {
  const socket = yield* Effect.acquireRelease(
    Effect.callback<NodeNet.Socket>((resume) => {
      const socket = NodeNet.createConnection(socketPath);
      socket.once("connect", () => resume(Effect.succeed(socket)));
      socket.once("error", (cause) => resume(Effect.die(cause)));
    }),
    (socket) => Effect.sync(() => socket.destroy()),
  );
  const lines = yield* Queue.unbounded<string | null>();
  let buffer = "";
  socket.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    for (let end = buffer.indexOf("\n"); end !== -1; end = buffer.indexOf("\n")) {
      Queue.offerUnsafe(lines, buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
    }
  });
  socket.once("close", () => Queue.offerUnsafe(lines, null));
  return {
    send: (message: object) => Effect.sync(() => socket.write(`${JSON.stringify(message)}\n`)),
    /** The next message, or null once the server closed. */
    receive: Queue.take(lines).pipe(
      Effect.map((line): Record<string, unknown> | null =>
        line === null ? null : JSON.parse(line),
      ),
    ),
    close: Effect.sync(() => socket.destroy()),
  };
});

const firstPending = (service: Fixture["service"]) =>
  service.pendingRequests.pipe(
    Stream.filter((pending) => pending.requests.length > 0),
    Stream.runHead,
    Effect.map((pending) => Option.getOrThrow(pending).requests),
  );

/** Hello, `mine`, request, and the pending entry phones see. */
const openRequest = Effect.fn("test.openRequest")(function* (fixture: Fixture) {
  const module = yield* connectModule(fixture.socketPath);
  yield* module.send(hello(agentChain));
  assert.deepStrictEqual(yield* module.receive, { type: "hello_reply", v: 1, decision: "mine" });
  yield* module.send({ type: "request", payload: basic.payload });
  const [request] = yield* firstPending(fixture.service);
  return { module, request: request! };
});

const approval = (
  requestId: ElevationRequestId,
  signature = sign(vectorsJson.keys.enrolled.pkcs8Der, payloadBytes),
) => ({
  requestId,
  decision: "approve" as const,
  keyId: enrolledKeyId,
  alg: "es256-der" as const,
  signature,
});

const nextResolve = (commands: Fixture["commands"]) =>
  Effect.gen(function* () {
    const command = yield* Queue.take(commands);
    assert.strictEqual(command.type, "elevation_request.resolve");
    return command.type === "elevation_request.resolve"
      ? command
      : yield* Effect.die("not resolve");
  });

describe("ElevationService", () => {
  it.effect(
    "records an attributed request, forwards a verified approval, and resolves on the result",
    () =>
      Effect.gen(function* () {
        yield* setupRunningThread;
        const fixture = yield* makeFixture();
        const { module, request } = yield* openRequest(fixture);
        assert.strictEqual(request.threadId, threadId);
        assert.strictEqual(request.explanation, "Free disk space");
        assert.strictEqual(request.agentCommand, commandText);
        assert.strictEqual(request.payload, basic.payload);

        const recorded = yield* Queue.take(fixture.commands);
        assert.strictEqual(recorded.type, "elevation_request.record");
        if (recorded.type === "elevation_request.record" && recorded.kind === "sudo") {
          assert.strictEqual(recorded.elevationStatus, "pending");
          assert.strictEqual(recorded.turnItemId, request.turnItemId);
          assert.deepStrictEqual(recorded.argv, basic.decoded.argv);
          assert.strictEqual(recorded.agentCommand, commandText);
          // The call's own text runs this sudo, so clients can show the two as one row.
          assert.strictEqual(recorded.commandItemId, TurnItemId.make("turn-item:command"));
        }

        const signature = sign(vectorsJson.keys.enrolled.pkcs8Der, payloadBytes);
        yield* fixture.service.respond(approval(request.requestId, signature));
        assert.deepStrictEqual(yield* module.receive, {
          type: "response",
          decision: "approve",
          keyId: enrolledKeyId,
          alg: "es256-der",
          signature,
        });
        // Answered requests leave the set phones sign from, saying who answered.
        assert.deepStrictEqual(
          (yield* Stream.runHead(fixture.service.pendingRequests)).pipe(Option.getOrThrow),
          {
            requests: [],
            ended: [
              {
                requestId: request.requestId,
                elevationStatus: "approved",
                resolvedBy: { deviceLabel: "Pixel", keyId: enrolledKeyId },
              },
            ],
          },
        );

        yield* module.send({ type: "result", outcome: "approved" });
        const resolved = yield* nextResolve(fixture.commands);
        assert.strictEqual(resolved.elevationStatus, "approved");
        assert.deepStrictEqual(resolved.resolvedBy, { deviceLabel: "Pixel", keyId: enrolledKeyId });
        assert.isNull(yield* module.receive);
        const devices = (yield* fixture.service.status).devices;
        assert.isNotNull(devices[0]?.lastUsedAt);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("forwards a deny without a signature", () =>
    Effect.gen(function* () {
      yield* setupRunningThread;
      const fixture = yield* makeFixture();
      const { module, request } = yield* openRequest(fixture);
      yield* fixture.service.respond({ requestId: request.requestId, decision: "deny" });
      assert.deepStrictEqual(yield* module.receive, { type: "response", decision: "deny" });
      yield* module.send({ type: "result", outcome: "denied" });
      yield* Queue.take(fixture.commands);
      const resolved = yield* nextResolve(fixture.commands);
      assert.strictEqual(resolved.elevationStatus, "denied");
      assert.isNull(resolved.resolvedBy);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("records the enrolled phone that named itself on a deny, and no other key", () =>
    Effect.gen(function* () {
      yield* setupRunningThread;
      const fixture = yield* makeFixture();
      const denyWith = (keyId: ElevationKeyId) =>
        Effect.gen(function* () {
          const { module, request } = yield* openRequest(fixture);
          yield* fixture.service.respond({ requestId: request.requestId, decision: "deny", keyId });
          assert.deepStrictEqual(yield* module.receive, { type: "response", decision: "deny" });
          yield* module.send({ type: "result", outcome: "denied" });
          yield* Queue.take(fixture.commands);
          return (yield* nextResolve(fixture.commands)).resolvedBy;
        });
      assert.deepStrictEqual(yield* denyWith(enrolledKeyId), {
        deviceLabel: "Pixel",
        keyId: enrolledKeyId,
      });
      assert.isNull(yield* denyWith(vectorsJson.keys.other.keyId as ElevationKeyId));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("cancels an interrupted run's unanswered request and resolves it cancelled", () =>
    Effect.gen(function* () {
      yield* setupRunningThread;
      const fixture = yield* makeFixture();
      const { module, request } = yield* openRequest(fixture);
      yield* Queue.take(fixture.commands);
      yield* fixture.service.cancelRun(runId);
      assert.deepStrictEqual(yield* module.receive, { type: "cancel", reason: "interrupted" });
      const resolved = yield* nextResolve(fixture.commands);
      assert.strictEqual(resolved.elevationStatus, "cancelled");
      assert.isNull(resolved.resolvedBy);
      assert.deepStrictEqual(
        (yield* Stream.runHead(fixture.service.pendingRequests)).pipe(Option.getOrThrow),
        {
          requests: [],
          ended: [{ requestId: request.requestId, elevationStatus: "cancelled", resolvedBy: null }],
        },
      );
      const late = yield* fixture.service
        .respond({ requestId: request.requestId, decision: "deny" })
        .pipe(Effect.flip);
      assert.strictEqual(late.reason, "not_found");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("rejects a bad signature before anything reaches the module", () =>
    Effect.gen(function* () {
      yield* setupRunningThread;
      const fixture = yield* makeFixture();
      const { module, request } = yield* openRequest(fixture);
      const otherKey = sign(vectorsJson.keys.other.pkcs8Der, payloadBytes);
      const error = yield* fixture.service
        .respond(approval(request.requestId, otherKey))
        .pipe(Effect.flip);
      assert.strictEqual(error.reason, "invalid_signature");
      // The check's code goes to the server log; the user reads only the sentence.
      assert.isUndefined(error.detail);

      // Still answerable, and the deny is the first thing the module hears.
      yield* fixture.service.respond({ requestId: request.requestId, decision: "deny" });
      assert.deepStrictEqual(yield* module.receive, { type: "response", decision: "deny" });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("lets only the first of two answers through", () =>
    Effect.gen(function* () {
      yield* setupRunningThread;
      const fixture = yield* makeFixture();
      const { module, request } = yield* openRequest(fixture);
      const answers = yield* Effect.all(
        [
          fixture.service.respond(approval(request.requestId)).pipe(Effect.result),
          fixture.service
            .respond({ requestId: request.requestId, decision: "deny" })
            .pipe(Effect.result),
        ],
        { concurrency: "unbounded" },
      );
      const failures = answers.flatMap((answer) =>
        answer._tag === "Failure" ? [answer.failure.reason] : [],
      );
      assert.deepStrictEqual(failures, ["already_resolved"]);

      const response = yield* module.receive;
      assert.strictEqual(response?.type, "response");
      yield* module.send({
        type: "result",
        outcome: response?.decision === "approve" ? "approved" : "denied",
      });
      assert.isNull(yield* module.receive);
      const late = yield* fixture.service
        .respond({ requestId: request.requestId, decision: "deny" })
        .pipe(Effect.flip);
      assert.strictEqual(late.reason, "not_found");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("expires a request five seconds after its expiresAt and closes", () =>
    Effect.gen(function* () {
      yield* setupRunningThread;
      const fixture = yield* makeFixture();
      const { module, request } = yield* openRequest(fixture);
      yield* Queue.take(fixture.commands);
      yield* TestClock.setTime((basic.decoded.expiresAt + 5) * 1000);
      const resolved = yield* nextResolve(fixture.commands);
      assert.strictEqual(resolved.elevationStatus, "expired");
      assert.isNull(yield* module.receive);
      assert.deepStrictEqual(
        Option.getOrThrow(yield* Stream.runHead(fixture.service.pendingRequests)).ended,
        [{ requestId: request.requestId, elevationStatus: "expired", resolvedBy: null }],
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("cancels a request whose module hung up", () =>
    Effect.gen(function* () {
      yield* setupRunningThread;
      const fixture = yield* makeFixture();
      const { module, request } = yield* openRequest(fixture);
      yield* Queue.take(fixture.commands);
      yield* module.close;
      const resolved = yield* nextResolve(fixture.commands);
      assert.strictEqual(resolved.elevationStatus, "cancelled");
      assert.deepStrictEqual(
        Option.getOrThrow(yield* Stream.runHead(fixture.service.pendingRequests)),
        {
          requests: [],
          ended: [{ requestId: request.requestId, elevationStatus: "cancelled", resolvedBy: null }],
        },
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("records a request the module couldn't encode as already ended", () =>
    Effect.gen(function* () {
      yield* setupRunningThread;
      const fixture = yield* makeFixture();
      const module = yield* connectModule(fixture.socketPath);
      yield* module.send(hello(agentChain));
      yield* module.receive;
      yield* module.send({ type: "result", outcome: "too_large" });
      const recorded = yield* Queue.take(fixture.commands);
      assert.strictEqual(recorded.type, "elevation_request.record");
      assert.strictEqual(recorded.type === "elevation_request.record" && recorded.kind, "sudo");
      if (recorded.type === "elevation_request.record" && recorded.kind === "sudo") {
        assert.strictEqual(recorded.elevationStatus, "cancelled");
        assert.strictEqual(recorded.failure, "too_large");
        assert.isNull(recorded.payload);
      }
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("says a turn's second request is one, and how the first ended", () =>
    Effect.gen(function* () {
      yield* setupRunningThread;
      const fixture = yield* makeFixture();
      const first = yield* openRequest(fixture);
      assert.isUndefined(first.request.series);
      yield* Queue.take(fixture.commands);
      yield* fixture.service.respond(approval(first.request.requestId));
      yield* first.module.receive;
      yield* TestClock.adjust("3 seconds");
      yield* first.module.send({ type: "result", outcome: "approved" });
      yield* nextResolve(fixture.commands);

      const second = yield* openRequest(fixture);
      assert.deepStrictEqual(second.request.series, {
        ordinal: 2,
        first: { elevationStatus: "approved", resolvedAt: DateTime.makeUnsafe(3_000) },
      });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("shows a sudo from a shared provider process without a thread", () =>
    Effect.gen(function* () {
      yield* setupRunningThread;
      const fixture = yield* makeFixture({
        providerProcesses: [{ pid: 300, startTime: 7, threadId: null, driver: "codex" }],
      });
      const module = yield* connectModule(fixture.socketPath);
      yield* module.send({
        ...hello([chainEntry(300, ["codex", "app-server"]), serverEntry]),
        argv: ["sudo", "whoami"],
      });
      assert.deepStrictEqual(yield* module.receive, {
        type: "hello_reply",
        v: 1,
        decision: "mine",
      });
      yield* module.send({ type: "request", payload: basic.payload });
      const [request] = yield* firstPending(fixture.service);
      assert.isNull(request?.threadId);
      assert.isNull(request?.turnItemId);
      assert.strictEqual(request?.driver, "codex");
      yield* fixture.service.respond({ requestId: request!.requestId, decision: "deny" });
      assert.deepStrictEqual(yield* module.receive, { type: "response", decision: "deny" });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("answers a provider process's sudo before the store reads its thread", () =>
    Effect.gen(function* () {
      yield* setupRunningThread;
      const liveRunsRead = yield* Deferred.make<void>();
      const fixture = yield* makeFixture({
        providerProcesses: [{ pid: 300, startTime: 7, threadId: null, driver: "codex" }],
        liveRunsRead,
      });
      const module = yield* connectModule(fixture.socketPath);
      yield* module.send(hello(agentChain));
      assert.deepStrictEqual(yield* module.receive, {
        type: "hello_reply",
        v: 1,
        decision: "mine",
      });
      yield* Deferred.succeed(liveRunsRead, undefined);
      yield* module.send({ type: "request", payload: basic.payload });
      const [request] = yield* firstPending(fixture.service);
      assert.strictEqual(request?.threadId, threadId);
      assert.strictEqual(request?.explanation, "Free disk space");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("gives no reason while the thread's background command could have run the sudo", () =>
    Effect.gen(function* () {
      yield* setupRunningThread;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("elevation:provider-thread"),
        type: "provider-thread.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: ProviderThreadId.make("provider-thread:elevation"),
          driver: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: instanceId,
          providerSessionId: null,
          appThreadId: threadId,
          ownerNodeId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "active",
          firstRunOrdinal: 1,
          lastRunOrdinal: 1,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          pendingBackgroundTasks: [{ taskId: "deploy", kind: "command", description: "deploy" }],
        },
      });
      const fixture = yield* makeFixture({
        providerProcesses: [{ pid: 300, startTime: 7, threadId, driver: "claudeAgent" }],
      });
      const module = yield* connectModule(fixture.socketPath);
      // The script hides every call's text, so only the fallback could name a call.
      yield* module.send({
        ...hello([
          chainEntry(510, ["python3", "deploy.py"]),
          chainEntry(300, ["claude"]),
          serverEntry,
        ]),
        argv: ["sudo", "python3", "deploy.py", "--wait"],
      });
      assert.deepStrictEqual(yield* module.receive, {
        type: "hello_reply",
        v: 1,
        decision: "mine",
      });
      yield* module.send({ type: "request", payload: basic.payload });
      const [request] = yield* firstPending(fixture.service);
      assert.strictEqual(request?.threadId, threadId);
      assert.isNull(request?.explanation);
      assert.isUndefined(request?.agentCommand);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("counts requests no thread claims per machine, within a few minutes", () =>
    Effect.gen(function* () {
      yield* setupRunningThread;
      const fixture = yield* makeFixture({
        providerProcesses: [{ pid: 300, startTime: 7, threadId: null, driver: "codex" }],
      });
      const threadless = Effect.gen(function* () {
        const module = yield* connectModule(fixture.socketPath);
        yield* module.send({
          ...hello([chainEntry(300, ["codex", "app-server"]), serverEntry]),
          argv: ["sudo", "whoami"],
        });
        yield* module.receive;
        yield* module.send({ type: "request", payload: basic.payload });
        const [request] = yield* firstPending(fixture.service);
        yield* fixture.service.respond({ requestId: request!.requestId, decision: "deny" });
        yield* module.receive;
        yield* module.send({ type: "result", outcome: "denied" });
        assert.isNull(yield* module.receive);
        return request!;
      });
      assert.isUndefined((yield* threadless).series);
      assert.deepStrictEqual((yield* threadless).series, {
        ordinal: 2,
        first: { elevationStatus: "denied", resolvedAt: DateTime.makeUnsafe(0) },
      });
      yield* TestClock.adjust("6 minutes");
      assert.isUndefined((yield* threadless).series);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("answers not_mine for sudo outside this server and for unknown versions", () =>
    Effect.gen(function* () {
      yield* setupRunningThread;
      const fixture = yield* makeFixture();
      const outside = yield* connectModule(fixture.socketPath);
      yield* outside.send(hello([chainEntry(9, ["-zsh"]), chainEntry(1, ["launchd"])]));
      assert.deepStrictEqual(yield* outside.receive, {
        type: "hello_reply",
        v: 1,
        decision: "not_mine",
      });
      assert.isNull(yield* outside.receive);

      const future = yield* connectModule(fixture.socketPath);
      yield* future.send({ type: "hello", v: 2 });
      assert.deepStrictEqual(yield* future.receive, {
        type: "hello_reply",
        v: 1,
        decision: "not_mine",
      });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("drops a connection that doesn't come from root", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({ peerUid: 501 });
      const module = yield* connectModule(fixture.socketPath);
      yield* module.send(hello(agentChain));
      assert.isNull(yield* module.receive);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("without peer credentials, still serves and drops an implausible hello", () =>
    Effect.gen(function* () {
      yield* setupRunningThread;
      const fixture = yield* makeFixture({
        plausiblePeer: (hello) => hello.chain[0]?.pid === 500,
      });
      assert.isTrue((yield* fixture.service.status).supported);
      const { request } = yield* openRequest(fixture);
      assert.strictEqual(request.threadId, threadId);

      const fake = yield* connectModule(fixture.socketPath);
      yield* fake.send(hello([chainEntry(600, ["/bin/zsh", "-lc", commandText]), serverEntry]));
      assert.isNull(yield* fake.receive);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});

/** latchd's payload for this fixture's user, asked from the running thread. */
const capabilityPayload = (fields: object = {}) =>
  Buffer.from(
    JSON.stringify({
      ...capabilityVectorsJson.payloads[0]!.decoded,
      user: "me",
      sessionId: threadId,
      keyIds: [enrolledKeyId],
      ...fields,
    }),
  ).toString("base64url");

/** latchd runs as this user and opens with its request: it has no hello. */
const openCapability = Effect.fn("test.openCapability")(function* (
  fixture: Fixture,
  payload = capabilityPayload(),
) {
  const latchd = yield* connectModule(fixture.socketPath);
  yield* latchd.send({ type: "request", payload });
  const [request] = yield* firstPending(fixture.service);
  return { latchd, request: request!, bytes: decodeElevationBase64Url(payload)! };
});

const ownUid = NodeOS.userInfo().uid;

const capabilityRecord = (commands: Fixture["commands"]) =>
  Effect.gen(function* () {
    const command = yield* Queue.take(commands);
    assert.strictEqual(command.type === "elevation_request.record" && command.kind, "capability");
    return command.type === "elevation_request.record" && command.kind === "capability"
      ? command
      : yield* Effect.die("not a capability record");
  });

const threadElevationItem = (turnItemId: TurnItemId) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"], {
      turnItemTypes: ["elevation_request"],
      messageRoles: [],
    });
    const item = turnItems.find((candidate) => candidate.id === turnItemId);
    return item?.type === "elevation_request" ? item : yield* Effect.die("no elevation item");
  });

describe("ElevationService capability relay", () => {
  it.effect("records latchd's request in the asking thread and resolves it on the result", () =>
    Effect.gen(function* () {
      yield* setupRunningThread;
      const fixture = yield* makeFixture({ peerUid: ownUid });
      const payload = capabilityPayload();
      const { latchd, request, bytes } = yield* openCapability(fixture, payload);
      assert.strictEqual(request.threadId, threadId);
      assert.isNull(request.explanation);
      assert.strictEqual(request.payload, payload);

      const recorded = yield* capabilityRecord(fixture.commands);
      assert.isNotNull(request.turnItemId);
      assert.strictEqual(recorded.turnItemId, request.turnItemId);
      assert.strictEqual(recorded.runId, runId);
      assert.strictEqual(recorded.requestId, request.requestId);
      assert.strictEqual(recorded.elevationStatus, "pending");
      assert.strictEqual(recorded.payload, payload);
      assert.strictEqual(recorded.host, capabilityVectorsJson.payloads[0]!.decoded.host.name);
      assert.deepStrictEqual(
        recorded.capability,
        capabilityVectorsJson.payloads[0]!.decoded.capability,
      );
      const pending = yield* threadElevationItem(recorded.turnItemId);
      assert.strictEqual(pending.kind, "capability");
      assert.strictEqual(pending.status, "waiting");
      // The shell's pending request is what reaches thread lists and the phone's push.
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      assert.strictEqual(
        (yield* projections.getThreadShell(threadId))?.pendingRuntimeRequest?.elevation,
        true,
      );

      const signature = sign(
        vectorsJson.keys.enrolled.pkcs8Der,
        bytes,
        ELEVATION_CAPABILITY_SIGNATURE_CONTEXT,
      );
      yield* fixture.service.respond(approval(request.requestId, signature));
      assert.deepStrictEqual(yield* latchd.receive, {
        type: "response",
        decision: "approve",
        keyId: enrolledKeyId,
        alg: "es256-der",
        signature,
      });
      yield* latchd.send({ type: "result", outcome: "approved" });
      assert.isNull(yield* latchd.receive);
      assert.deepStrictEqual(
        (yield* Stream.runHead(fixture.service.pendingRequests)).pipe(Option.getOrThrow),
        {
          requests: [],
          ended: [
            {
              requestId: request.requestId,
              elevationStatus: "approved",
              resolvedBy: { deviceLabel: "Pixel", keyId: enrolledKeyId },
            },
          ],
        },
      );
      const resolved = yield* nextResolve(fixture.commands);
      assert.strictEqual(resolved.turnItemId, recorded.turnItemId);
      assert.strictEqual(resolved.elevationStatus, "approved");
      assert.deepStrictEqual(resolved.resolvedBy, { deviceLabel: "Pixel", keyId: enrolledKeyId });
      const approved = yield* threadElevationItem(recorded.turnItemId);
      assert.strictEqual(approved.kind, "capability");
      assert.strictEqual(approved.elevationStatus, "approved");
      assert.strictEqual(approved.status, "completed");
      assert.isNull((yield* projections.getThreadShell(threadId))?.pendingRuntimeRequest ?? null);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("settles its thread item when denied, when latchd hangs up, and on expiry", () =>
    Effect.gen(function* () {
      yield* setupRunningThread;
      const fixture = yield* makeFixture({ peerUid: ownUid });

      const denied = yield* openCapability(fixture);
      const deniedRecord = yield* capabilityRecord(fixture.commands);
      yield* fixture.service.respond({ requestId: denied.request.requestId, decision: "deny" });
      assert.deepStrictEqual(yield* denied.latchd.receive, { type: "response", decision: "deny" });
      yield* denied.latchd.send({ type: "result", outcome: "denied" });
      const deniedResolve = yield* nextResolve(fixture.commands);
      assert.strictEqual(deniedResolve.turnItemId, deniedRecord.turnItemId);
      assert.strictEqual(deniedResolve.elevationStatus, "denied");
      assert.strictEqual(
        (yield* threadElevationItem(deniedRecord.turnItemId)).elevationStatus,
        "denied",
      );

      const hungUp = yield* openCapability(fixture);
      const hungUpRecord = yield* capabilityRecord(fixture.commands);
      yield* hungUp.latchd.close;
      const hungUpResolve = yield* nextResolve(fixture.commands);
      assert.strictEqual(hungUpResolve.turnItemId, hungUpRecord.turnItemId);
      assert.strictEqual(hungUpResolve.elevationStatus, "cancelled");
      assert.isNull(hungUpResolve.resolvedBy);

      const expiring = yield* openCapability(fixture);
      const expiringRecord = yield* capabilityRecord(fixture.commands);
      yield* TestClock.setTime((capabilityVectorsJson.payloads[0]!.decoded.expiresAt + 5) * 1000);
      const expiredResolve = yield* nextResolve(fixture.commands);
      assert.strictEqual(expiredResolve.turnItemId, expiringRecord.turnItemId);
      assert.strictEqual(expiredResolve.elevationStatus, "expired");
      assert.isNull(yield* expiring.latchd.receive);
      assert.strictEqual(
        (yield* threadElevationItem(expiringRecord.turnItemId)).elevationStatus,
        "expired",
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("lists a request no live run matches apart, recording nothing", () =>
    Effect.gen(function* () {
      yield* setupRunningThread;
      const fixture = yield* makeFixture({ peerUid: ownUid });
      // Asked from a terminal, or a thread that isn't running here.
      const { request } = yield* openCapability(
        fixture,
        capabilityPayload({ sessionId: "thread:elsewhere" }),
      );
      assert.isNull(request.threadId);
      assert.isNull(request.turnItemId);
      assert.strictEqual(yield* Queue.size(fixture.commands), 0);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("refuses a signature made for sudo before latchd hears anything", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({ peerUid: ownUid });
      const { latchd, request, bytes } = yield* openCapability(fixture);
      // Nothing runs in the named thread, so the request is the machine's.
      assert.isNull(request.threadId);
      assert.isNull(request.turnItemId);
      assert.strictEqual(yield* Queue.size(fixture.commands), 0);
      const error = yield* fixture.service
        .respond(approval(request.requestId, sign(vectorsJson.keys.enrolled.pkcs8Der, bytes)))
        .pipe(Effect.flip);
      assert.strictEqual(error.reason, "invalid_signature");
      yield* fixture.service.respond({ requestId: request.requestId, decision: "deny" });
      assert.deepStrictEqual(yield* latchd.receive, { type: "response", decision: "deny" });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("cancels the request when the asking run is interrupted", () =>
    Effect.gen(function* () {
      yield* setupRunningThread;
      const fixture = yield* makeFixture({ peerUid: ownUid });
      const { latchd, request } = yield* openCapability(fixture);
      const recorded = yield* capabilityRecord(fixture.commands);
      yield* fixture.service.cancelRun(runId);
      assert.deepStrictEqual(yield* latchd.receive, { type: "cancel", reason: "interrupted" });
      const resolved = yield* nextResolve(fixture.commands);
      assert.strictEqual(resolved.turnItemId, recorded.turnItemId);
      assert.strictEqual(resolved.elevationStatus, "cancelled");
      const late = yield* fixture.service
        .respond({ requestId: request.requestId, decision: "deny" })
        .pipe(Effect.flip);
      assert.strictEqual(late.reason, "not_found");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("closes on a sudo payload without a hello, another user's, or a malformed one", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({ peerUid: ownUid });
      for (const payload of [
        basic.payload,
        capabilityPayload({ user: "someone-else" }),
        capabilityPayload({ note: "unsigned extra" }),
      ]) {
        const latchd = yield* connectModule(fixture.socketPath);
        yield* latchd.send({ type: "request", payload });
        assert.isNull(yield* latchd.receive);
      }
      const pending = (yield* Stream.runHead(fixture.service.pendingRequests)).pipe(
        Option.getOrThrow,
      );
      assert.deepStrictEqual(pending.requests, []);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("never takes a sudo hello from this user's own processes", () =>
    Effect.gen(function* () {
      yield* setupRunningThread;
      const fixture = yield* makeFixture({ peerUid: ownUid });
      const module = yield* connectModule(fixture.socketPath);
      yield* module.send(hello(agentChain));
      assert.isNull(yield* module.receive);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("keeps the socket to this user while latchd shares its uid", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({ peerUid: ownUid });
      const stat = yield* Effect.promise(() => NodeFSP.stat(fixture.socketPath));
      assert.strictEqual(stat.mode & 0o777, 0o600);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  const brokerUid = ownUid + 1000;

  it.effect("relays a capability from latchd's configured uid through a group socket", () =>
    Effect.gen(function* () {
      yield* setupRunningThread;
      const fixture = yield* makeFixture({ peerUid: brokerUid, capabilityPeerUids: [brokerUid] });
      const stat = yield* Effect.promise(() => NodeFSP.stat(fixture.socketPath));
      assert.strictEqual(stat.mode & 0o777, 0o660);
      const { request } = yield* openCapability(fixture);
      assert.strictEqual(request.threadId, threadId);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("drops the server's own uid once latchd's uid is configured", () =>
    Effect.gen(function* () {
      yield* setupRunningThread;
      const fixture = yield* makeFixture({ peerUid: ownUid, capabilityPeerUids: [brokerUid] });
      const agent = yield* connectModule(fixture.socketPath);
      yield* agent.send({ type: "request", payload: capabilityPayload() });
      assert.isNull(yield* agent.receive);
      const pending = (yield* Stream.runHead(fixture.service.pendingRequests)).pipe(
        Option.getOrThrow,
      );
      assert.deepStrictEqual(pending.requests, []);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("never takes a sudo hello from latchd's configured uid", () =>
    Effect.gen(function* () {
      yield* setupRunningThread;
      const fixture = yield* makeFixture({ peerUid: brokerUid, capabilityPeerUids: [brokerUid] });
      const module = yield* connectModule(fixture.socketPath);
      yield* module.send(hello(agentChain));
      assert.isNull(yield* module.receive);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});

describe("ElevationService helper", () => {
  const read = (path: string) => Effect.promise(() => NodeFSP.readFile(path, "utf8"));
  const lines = (text: string) => text.trimEnd().split("\n");
  const exists = (path: string) =>
    Effect.promise(() =>
      NodeFSP.access(path).then(
        () => true,
        () => false,
      ),
    );
  const setupDevice = {
    label: "Pixel",
    publicKey: vectorsJson.keys.newDevice.spkiDer,
    challenge: "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc",
    attestationChain: ["AAAA"] as [string],
  };

  it.live("installs with the password on sudo's stdin and the key in a removed 0600 file", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const device = {
        label: "Pixel",
        publicKey: vectorsJson.keys.newDevice.spkiDer,
        challenge: "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc",
        attestationChain: ["AAAA"] as [string],
      };
      const result = yield* fixture.service.install({ password: "hunter2", device });
      assert.strictEqual(result.type, "installed");
      if (result.type === "installed") {
        assert.deepStrictEqual(result.status.plannedChanges, [
          { path: "/etc/pam.d/sudo", summary: "Add the device approval line" },
        ]);
        assert.isTrue(result.status.setupOutsideT3);
      }
      const sudoArgs = lines(yield* read(NodePath.join(fixture.dir, "sudo.args")));
      assert.deepStrictEqual(sudoArgs.slice(0, 5), [
        "-S",
        "-k",
        "-p",
        "",
        NodePath.join(fixture.dir, "helper"),
      ]);
      const helperArgs = lines(yield* read(NodePath.join(fixture.dir, "helper.args")));
      // `status` ran after install and overwrote the log; the key copy shows install ran.
      assert.deepStrictEqual(helperArgs, ["status", "--user", "me"]);
      assert.deepStrictEqual(
        JSON.parse(yield* read(NodePath.join(fixture.dir, "helper.key"))),
        device,
      );
      const keyPath = sudoArgs[sudoArgs.indexOf("--key") + 1]!;
      assert.isFalse(
        yield* Effect.promise(() =>
          NodeFSP.access(keyPath).then(
            () => true,
            () => false,
          ),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live("returns a terminal command when there is no password", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const result = yield* fixture.service.install({
        password: null,
        device: {
          label: "Pixel",
          publicKey: vectorsJson.keys.newDevice.spkiDer,
          challenge: "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc",
          attestationChain: ["AAAA"] as [string],
        },
      });
      assert.strictEqual(result.type, "terminal_command");
      if (result.type !== "terminal_command") return;
      assert.match(result.command, /^'sudo' '.*\/helper' 'install' '--user' 'me' '--socket' /);
      const keyPath = /'--key' '([^']+)'/.exec(result.command)?.[1];
      assert.isDefined(keyPath);
      assert.include(result.command, `; rm -f '${keyPath}'`);
      const stat = yield* Effect.promise(() => NodeFSP.stat(keyPath!));
      assert.strictEqual(stat.mode & 0o777, 0o600);

      // A command the user never ran leaves its key file until it is an hour old.
      const exists = (path: string) =>
        Effect.promise(() =>
          NodeFSP.access(path).then(
            () => true,
            () => false,
          ),
        );
      yield* fixture.service.status;
      assert.isTrue(yield* exists(keyPath!));
      yield* Effect.promise(() => NodeFSP.utimes(keyPath!, 1_000_000, 1_000_000));
      yield* fixture.service.status;
      assert.isFalse(yield* exists(keyPath!));
      assert.isTrue(yield* exists(NodePath.join(fixture.dir, "helper")));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live("reports a wrong password and the helper's own error", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const wrong = yield* fixture.service.uninstall({ password: "nope" }).pipe(Effect.flip);
      assert.strictEqual(wrong.reason, "wrong_password");
      const failed = yield* fixture.service
        .revoke({ keyId: enrolledKeyId, password: "hunter2" })
        .pipe(Effect.flip);
      assert.strictEqual(failed.reason, "helper_failed");
      assert.strictEqual(failed.detail, "No such key");

      // Without a reply from the helper there is nothing written for a person to show.
      const silent = yield* fixture.service.uninstall({ password: "hunter2" }).pipe(Effect.flip);
      assert.strictEqual(silent.reason, "helper_failed");
      assert.isUndefined(silent.detail);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live("enrolls through sudo -n with the enrollment object on stdin", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const device = {
        label: "Pixel 2",
        publicKey: vectorsJson.keys.newDevice.spkiDer,
        challenge: "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc",
        attestationChain: ["AAAA"] as [string],
      };
      yield* fixture.service.enroll({ device });
      assert.deepStrictEqual(lines(yield* read(NodePath.join(fixture.dir, "sudo.args"))), [
        "-n",
        installedHelper(fixture.dir),
        "enroll",
        "--user",
        "me",
        "--label",
        "Pixel 2",
        "--public-key",
        device.publicKey,
        "--challenge",
        device.challenge,
      ]);
      assert.strictEqual(
        yield* read(NodePath.join(fixture.dir, "helper.stdin")),
        `${vectorsJson.helperInput.marker}\n${JSON.stringify(device)}`,
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live("enrolls and installs a Mac or browser key as --unattested, and lists it by kind", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const { webauthnDevice } = vectorsJson.keys;
      const passkey = {
        label: "Chrome on Mac",
        publicKey: webauthnDevice.spkiDer,
        webauthn: { ...webauthnDevice.webauthn, authenticatorData: registration("device_bound") },
      };
      yield* fixture.service.enroll({ device: passkey });
      assert.deepStrictEqual(lines(yield* read(NodePath.join(fixture.dir, "sudo.args"))).slice(2), [
        "enroll",
        "--user",
        "me",
        "--label",
        "Chrome on Mac",
        "--public-key",
        passkey.publicKey,
        "--unattested",
        "--rp-id",
        "app.t3.codes",
        "--origin",
        "https://app.t3.codes",
      ]);
      assert.strictEqual(
        yield* read(NodePath.join(fixture.dir, "helper.stdin")),
        `${vectorsJson.helperInput.marker}\n${JSON.stringify(passkey)}`,
      );

      const mac = { label: "MacBook Pro", publicKey: vectorsJson.keys.newDevice.spkiDer };
      yield* fixture.service.install({ password: "hunter2", device: mac });
      const sudoArgs = lines(yield* read(NodePath.join(fixture.dir, "sudo.args")));
      assert.deepStrictEqual(sudoArgs.slice(sudoArgs.indexOf("--key") + 2), ["--unattested"]);

      yield* Effect.promise(() =>
        NodeFSP.writeFile(
          NodePath.join(fixture.dir, "etc", "keys", "me", `${webauthnDevice.keyId}.json`),
          JSON.stringify({
            version: 1,
            keyId: webauthnDevice.keyId,
            alg: "webauthn-es256",
            publicKey: webauthnDevice.spkiDer,
            label: "Chrome on Mac",
            securityLevel: "webauthn",
            enrolledAt: "2026-10-31T12:00:00Z",
            webauthn: webauthnDevice.webauthn,
          }),
        ),
      );
      const status = yield* fixture.service.status;
      assert.deepStrictEqual(
        status.devices.map((device) => [device.label, device.kind, device.webauthn?.origin]),
        [
          ["Pixel", "phone", undefined],
          ["Chrome on Mac", "browser", "https://app.t3.codes"],
        ],
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live("refuses a passkey that can sync before sudo asks anyone to approve it", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const { webauthnDevice } = vectorsJson.keys;
      const passkey = (name: string) => ({
        label: "Chrome on Mac",
        publicKey: webauthnDevice.spkiDer,
        webauthn: { ...webauthnDevice.webauthn, authenticatorData: registration(name) },
      });
      const reason = <A>(effect: Effect.Effect<A, ElevationError>) =>
        effect.pipe(
          Effect.flip,
          Effect.map((error) => error.reason),
        );
      assert.strictEqual(
        yield* reason(fixture.service.enroll({ device: passkey("synced") })),
        "synced_passkey",
      );
      assert.strictEqual(
        yield* reason(fixture.service.install({ password: "hunter2", device: passkey("synced") })),
        "synced_passkey",
      );
      assert.strictEqual(
        yield* reason(fixture.service.enroll({ device: passkey("other_rp_id") })),
        "invalid_passkey",
      );
      assert.isFalse(NodeFS.existsSync(NodePath.join(fixture.dir, "sudo.args")));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live("names the password manager of a refused synced passkey and points to the setting", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const { webauthnDevice } = vectorsJson.keys;
      const refusal = (authenticatorData: string) =>
        fixture.service
          .enroll({
            device: {
              label: "Chrome on Mac",
              publicKey: webauthnDevice.spkiDer,
              webauthn: { ...webauthnDevice.webauthn, authenticatorData },
            },
          })
          .pipe(Effect.flip);
      const bitwarden = yield* refusal(
        syncedRegistrationFrom("d548826e-79b4-db40-a3d8-11116f7e8349"),
      );
      assert.strictEqual(bitwarden.provider, "Bitwarden");
      assert.strictEqual(
        bitwarden.message,
        "Bitwarden saved this passkey and syncs it to your other devices. To use it, turn on Allow passkeys from password managers under Details, or set up again and save it to this device.",
      );
      const unknown = yield* refusal(
        syncedRegistrationFrom("00112233-4455-6677-8899-aabbccddeeff"),
      );
      assert.isUndefined(unknown.provider);
      assert.strictEqual(
        unknown.message,
        "That passkey syncs to your other devices. To use it, turn on Allow passkeys from password managers under Details, or set up again and save it to this device.",
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live("enrolls a synced passkey once the machine allows them, and lists it as synced", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const { webauthnDevice } = vectorsJson.keys;
      yield* Effect.promise(() =>
        NodeFSP.appendFile(
          NodePath.join(fixture.dir, "etc", "users", "me.toml"),
          "allow_synced_passkeys = true\n",
        ),
      );
      yield* fixture.service.enroll({
        device: {
          label: "Chrome on Mac",
          publicKey: webauthnDevice.spkiDer,
          webauthn: {
            ...webauthnDevice.webauthn,
            authenticatorData: syncedRegistrationFrom("d548826e-79b4-db40-a3d8-11116f7e8349"),
          },
        },
      });
      assert.include(lines(yield* read(NodePath.join(fixture.dir, "sudo.args"))), "enroll");
      // The helper writes the key file; this stands in for it.
      yield* Effect.promise(() =>
        NodeFSP.writeFile(
          NodePath.join(fixture.dir, "etc", "keys", "me", `${webauthnDevice.keyId}.json`),
          JSON.stringify({
            version: 1,
            keyId: webauthnDevice.keyId,
            alg: "webauthn-es256",
            publicKey: webauthnDevice.spkiDer,
            label: "Chrome on Mac",
            securityLevel: "webauthn",
            enrolledAt: "2026-10-31T12:00:00Z",
            webauthn: webauthnDevice.webauthn,
            synced: true,
            aaguid: "d548826e-79b4-db40-a3d8-11116f7e8349",
          }),
        ),
      );
      const status = yield* fixture.service.status;
      assert.isTrue(status.allowSyncedPasskeys);
      assert.deepStrictEqual(
        status.devices.map((device) => [device.label, device.synced, device.provider]),
        [
          ["Pixel", undefined, undefined],
          ["Chrome on Mac", true, "Bitwarden"],
        ],
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live("changes the synced passkey setting through the helper under sudo", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const before = yield* fixture.service.status;
      assert.isFalse(before.allowSyncedPasskeys);
      yield* fixture.service.setPolicy({ allowSyncedPasskeys: true });
      assert.deepStrictEqual(lines(yield* read(NodePath.join(fixture.dir, "sudo.args"))), [
        "-n",
        installedHelper(fixture.dir),
        "policy",
        "--user",
        "me",
        "--allow-synced-passkeys",
        "on",
      ]);
      yield* fixture.service.setPolicy({ allowSyncedPasskeys: false, password: "hunter2" });
      const sudoArgs = lines(yield* read(NodePath.join(fixture.dir, "sudo.args")));
      assert.deepStrictEqual(sudoArgs.slice(0, 4), ["-S", "-k", "-p", ""]);
      assert.deepStrictEqual(sudoArgs.slice(-2), ["--allow-synced-passkeys", "off"]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live(
    "frames the enrollment so the helper finds it whether or not sudo read the password",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        const device = {
          label: "Pixel 2",
          publicKey: vectorsJson.keys.newDevice.spkiDer,
          challenge: "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc",
          attestationChain: ["AAAA"] as [string],
        };
        const framed = `${vectorsJson.helperInput.marker}\n${JSON.stringify(device)}`;
        const helperStdin = NodePath.join(fixture.dir, "helper.stdin");
        yield* fixture.service.enroll({ device, password: "hunter2" });
        assert.strictEqual(yield* read(helperStdin), framed);

        // Touch ID, or an enrolled phone, approves without sudo reading the password.
        yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(fixture.dir, "touch-id"), ""));
        yield* fixture.service.enroll({ device, password: "hunter2" });
        assert.strictEqual(yield* read(helperStdin), `hunter2\n${framed}`);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live("tells the module which sudo is the server's own", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const hold = NodePath.join(fixture.dir, "hold");
      NodeChildProcess.execFileSync("mkfifo", [hold]);
      const test = yield* fixture.service.test.pipe(Effect.forkScoped);
      // Opening the FIFO waits for sudo, so the live test is registered.
      const release = yield* Effect.promise(() => NodeFSP.open(hold, "w"));
      const module = yield* connectModule(fixture.socketPath);
      yield* module.send({
        ...hello([serverEntry]),
        argv: [NodePath.join(fixture.dir, "sudo"), "-n", "true"],
      });
      assert.deepStrictEqual(yield* module.receive, {
        type: "hello_reply",
        v: 1,
        decision: "mine",
        ownSudo: true,
      });
      yield* module.send({ type: "request", payload: basic.payload });
      const [request] = yield* firstPending(fixture.service);
      assert.isTrue(request?.raisedByT3);
      assert.isUndefined(request?.series);
      yield* module.close;
      yield* Effect.promise(async () => {
        await release.write("\n");
        await release.close();
      });
      assert.deepStrictEqual(yield* Fiber.join(test), {
        id: "live_test",
        ok: false,
        message: "The test wasn't approved on a device",
      });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live("says the password is needed when nothing approved sudo -n", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(fixture.dir, "no-approval"), ""));
      const failed = yield* fixture.service.uninstall({}).pipe(Effect.flip);
      assert.strictEqual(failed.reason, "password_required");
      assert.isUndefined(failed.detail);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live("says whether T3 installed it, from installed-by-t3.json for this user", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const manifest = NodePath.join(fixture.dir, "etc", "installed-by-t3.json");
      const writeManifest = (user: string) =>
        Effect.promise(() =>
          NodeFSP.writeFile(
            manifest,
            JSON.stringify({ version: 1, user, changes: [{ path: "/etc/pam.d/sudo_local" }] }),
          ),
        );
      assert.isFalse((yield* fixture.service.status).installedByT3);
      yield* writeManifest("me");
      assert.isTrue((yield* fixture.service.status).installedByT3);
      // Uninstall refuses another user's install, so Turn off couldn't undo it.
      yield* writeManifest("someone-else");
      assert.isFalse((yield* fixture.service.status).installedByT3);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live("names each failing check's file and who owns it", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const pamDir = NodePath.join(fixture.dir, "pam.d");
      const local = NodePath.join(pamDir, "sudo_local");
      const pamCheck = Effect.map(fixture.service.status, (status) =>
        status.checks.find((check) => check.id === "pam:sudo_local"),
      );
      // Missing, so nobody owns it yet.
      assert.deepInclude(yield* pamCheck, { ok: false, path: local });
      assert.isUndefined((yield* pamCheck)?.managedBy);

      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(pamDir);
        await NodeFSP.writeFile(local, "auth sufficient pam_tid.so\n");
      });
      assert.strictEqual((yield* pamCheck)?.managedBy, "hand");

      yield* Effect.promise(() =>
        NodeFSP.writeFile(
          NodePath.join(fixture.dir, "etc", "installed-by-t3.json"),
          JSON.stringify({ version: 1, user: "me", changes: [{ path: local }] }),
        ),
      );
      assert.isUndefined((yield* pamCheck)?.managedBy);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live("reports an installed helper someone other than root could replace", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const trusted = yield* fixture.service.status;
      assert.isTrue(trusted.helperInstalled);
      assert.isFalse(trusted.checks.some((check) => check.id === "helper"));

      yield* Effect.promise(() => NodeFSP.chmod(NodePath.join(fixture.dir, "lib"), 0o777));
      const untrusted = yield* fixture.service.status;
      assert.isFalse(untrusted.helperInstalled);
      const check = untrusted.checks.find((candidate) => candidate.id === "helper");
      assert.isFalse(check?.ok);
      assert.include(check?.message, installedHelper(fixture.dir));
      assert.strictEqual(check?.path, installedHelper(fixture.dir));
      // Agent sudo still goes to the phone; only managing devices needs the helper.
      assert.strictEqual(untrusted.ready, trusted.ready);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live("runs only the installed helper as root once installed, never the override", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const sudoArgs = NodePath.join(fixture.dir, "sudo.args");
      const device = {
        label: "Pixel 2",
        publicKey: vectorsJson.keys.newDevice.spkiDer,
        challenge: "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc",
        attestationChain: ["AAAA"] as [string],
      };
      yield* fixture.service.enroll({ device, password: "hunter2" });
      assert.include(lines(yield* read(sudoArgs)), installedHelper(fixture.dir));
      assert.notInclude(lines(yield* read(sudoArgs)), NodePath.join(fixture.dir, "helper"));

      // Anyone who can write a folder above it could swap it between approval and exec.
      yield* Effect.promise(() => NodeFSP.rm(sudoArgs));
      yield* Effect.promise(() => NodeFSP.chmod(NodePath.join(fixture.dir, "lib"), 0o777));
      const refused = yield* fixture.service.enroll({ device }).pipe(Effect.flip);
      assert.strictEqual(refused.reason, "not_available");
      assert.include(refused.detail, installedHelper(fixture.dir));
      const sudoRan = yield* Effect.promise(() =>
        NodeFSP.access(sudoArgs).then(
          () => true,
          () => false,
        ),
      );
      assert.isFalse(sudoRan);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live("says setup can't run before anything asks for a key or a password", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({ bundledOnly: null });
      const status = yield* fixture.service.status;
      assert.strictEqual(
        status.setupUnavailableReason,
        "This build of T3 Code doesn't include the device approval helper.",
      );
      assert.deepStrictEqual(status.plannedChanges, []);
      const refused = yield* fixture.service
        .install({ password: "hunter2", device: setupDevice })
        .pipe(Effect.flip);
      assert.strictEqual(refused.reason, "not_available");
      assert.isFalse(yield* exists(NodePath.join(fixture.dir, "sudo.args")));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live("sets up with the helper the build ships", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({ bundledOnly: "helper" });
      const status = yield* fixture.service.status;
      assert.isUndefined(status.setupUnavailableReason);
      assert.isFalse(status.helperInstalled);
      assert.deepStrictEqual(status.plannedChanges, [
        { path: "/etc/pam.d/sudo", summary: "Add the device approval line" },
      ]);
      yield* fixture.service.install({ password: "hunter2", device: setupDevice });
      assert.include(
        lines(yield* read(NodePath.join(fixture.dir, "sudo.args"))),
        NodePath.join(fixture.dir, "helper"),
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});

describe("bundledElevationHelperPath", () => {
  it("finds the helper beside the CLI archive's server or under the desktop app's Resources", () => {
    const archive = "/opt/t3-1.0.0-darwin-arm64";
    const desktop = "/Applications/T3 Code.app/Contents/Resources";
    const find = (serverDir: string, present: ReadonlyArray<string>, packaged = true) =>
      ElevationService.bundledElevationHelperPath({
        serverDir,
        packaged,
        exists: (path) => present.includes(path),
      });
    assert.deepStrictEqual(
      [
        find(archive, [`${archive}/t3-elevation/t3-elevation`]),
        find(`${desktop}/app.asar/apps/server/dist`, [`${desktop}/t3-elevation/t3-elevation`]),
        find(archive, []),
        // A server run from source never picks up a helper lying around.
        find(archive, [`${archive}/t3-elevation/t3-elevation`], false),
      ],
      [`${archive}/t3-elevation/t3-elevation`, `${desktop}/t3-elevation/t3-elevation`, null, null],
    );
  });
});

describe("elevationSudoPath", () => {
  // A user-writable folder early in PATH (Homebrew on Apple Silicon) could
  // hold a sudo that takes the setup password or fakes the helper's reply.
  it("runs the system sudo by absolute path, NixOS's wrapper where it exists", () => {
    const exists = (present: ReadonlyArray<string>) => (path: string) => present.includes(path);
    assert.deepStrictEqual(
      [
        ElevationService.elevationSudoPath("darwin", exists(["/usr/bin/sudo"])),
        ElevationService.elevationSudoPath("linux", exists(["/usr/bin/sudo"])),
        ElevationService.elevationSudoPath(
          "linux",
          exists(["/run/wrappers/bin/sudo", "/usr/bin/sudo"]),
        ),
        ElevationService.elevationSudoPath("linux", exists([])),
      ],
      ["/usr/bin/sudo", "/usr/bin/sudo", "/run/wrappers/bin/sudo", "/usr/bin/sudo"],
    );
  });
});

describe("elevationAttestation", () => {
  it("takes test attestation from the environment only when running from source", () => {
    const test = { T3_ELEVATION_ALLOW_TEST_ATTESTATION: "1" };
    const both = { ...test, T3_ELEVATION_ALLOW_DEV_ATTESTATION: "1" };
    assert.strictEqual(
      ElevationService.elevationAttestation({ env: test, packaged: false }),
      "test",
    );
    assert.strictEqual(
      ElevationService.elevationAttestation({ env: test, packaged: true }),
      "release",
    );
    assert.strictEqual(ElevationService.elevationAttestation({ env: both, packaged: true }), "dev");
    assert.strictEqual(
      ElevationService.elevationAttestation({
        env: { T3_ELEVATION_ALLOW_DEV_ATTESTATION: "1" },
        packaged: true,
      }),
      "dev",
    );
  });
});

describe("elevationKeyUser", () => {
  it("names the enrolled keys' owner from the environment, else the server's user", () => {
    assert.strictEqual(
      ElevationService.elevationKeyUser({
        env: { T3_ELEVATION_KEY_USER: " kgriset " },
        username: "agent",
      }),
      "kgriset",
    );
    assert.strictEqual(
      ElevationService.elevationKeyUser({ env: { T3_ELEVATION_KEY_USER: " " }, username: "agent" }),
      "agent",
    );
    assert.strictEqual(ElevationService.elevationKeyUser({ env: {}, username: "agent" }), "agent");
  });
});

describe("elevationCapabilityPeerUids", () => {
  it("reads latchd's uids, and admits only root when none of them parse", () => {
    assert.isNull(ElevationService.elevationCapabilityPeerUids({}));
    assert.isNull(
      ElevationService.elevationCapabilityPeerUids({ T3_ELEVATION_CAPABILITY_PEER_UIDS: " " }),
    );
    assert.deepStrictEqual(
      ElevationService.elevationCapabilityPeerUids({
        T3_ELEVATION_CAPABILITY_PEER_UIDS: "990, 991",
      }),
      [990, 991],
    );
    assert.deepStrictEqual(
      ElevationService.elevationCapabilityPeerUids({
        T3_ELEVATION_CAPABILITY_PEER_UIDS: "latch,-1",
      }),
      [],
    );
  });
});
