import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AcpRegistryOperationError, ProviderInstanceId } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { DshSettings } from "../settings.ts";
import { DshDriver } from "./driver.ts";

const layerTest = TestProviderHost.layer({ runBackgroundWork: false }).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(ProviderLatestVersions.layer),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
  Layer.provideMerge(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("Unexpected HTTP request")),
    ),
  ),
);

const decodeDshSettings = Schema.decodeSync(DshSettings);
const decodeDshSettingsEffect = Schema.decodeEffect(DshSettings);
const DEFAULT_SETTINGS = decodeDshSettings({});
const API_KEY_SETTINGS = decodeDshSettings({ apiKey: "sk-configured" });

const LARGE_PAGE_AGENT = `
import { createInterface } from "node:readline";
const sessions = Array.from({ length: 300 }, (_, index) => ({
  sessionId: "native-" + (index + 1),
  cwd: process.cwd(),
}));
const results = {
  initialize: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { list: {} } } },
  "session/list": { sessions },
};
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  if (id !== undefined) console.log(JSON.stringify({ jsonrpc: "2.0", id, result: results[method] }));
}
`;

function makeProbeSpawner(options: {
  readonly dshVersion?: string;
  readonly nodeVersion?: string;
  readonly launches?: Array<{
    readonly command: string;
    readonly env: Record<string, unknown> | undefined;
  }>;
}) {
  return ChildProcessSpawner.make((command) => {
    const standard = ChildProcess.isStandardCommand(command);
    if (standard) {
      options.launches?.push({
        command: command.command,
        env: command.options.env,
      });
    }
    const isDshVersion = standard && command.args.join(" ") === "--version";
    const isNodeVersion =
      standard && command.command.endsWith("node") && command.args.join(" ") === "-v";
    const stdout = isDshVersion
      ? `${options.dshVersion ?? "0.2.2-rc.5"}\n`
      : isNodeVersion
        ? `${options.nodeVersion ?? "v24.9.0"}\n`
        : "";
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(
          ChildProcessSpawner.ExitCode(isDshVersion || isNodeVersion ? 0 : 1),
        ),
        exitStatus: Effect.succeed({
          _tag: "Exited",
          code: ChildProcessSpawner.ExitCode(isDshVersion || isNodeVersion ? 0 : 1),
        }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: stdout.length > 0 ? Stream.encodeText(Stream.make(stdout)) : Stream.empty,
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    );
  });
}

it.layer(layerTest)("DshDriver", (it) => {
  it.effect("strips ambient DEEPSEEK_API_KEY and warns when isolated instance has no auth", () =>
    Effect.gen(function* () {
      const launches: Array<{
        readonly command: string;
        readonly env: Record<string, unknown> | undefined;
      }> = [];
      const instance = yield* DshDriver.create({
        instanceId: ProviderInstanceId.make("dsh-isolated"),
        displayName: undefined,
        enabled: true,
        environment: [],
        config: DEFAULT_SETTINGS,
      }).pipe(
        Effect.provideService(HostProcess.Environment, {
          PATH: "/usr/bin",
          DEEPSEEK_API_KEY: "ambient-must-not-leak",
        }),
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          makeProbeSpawner({ launches }),
        ),
      );

      const snapshot = yield* instance.snapshot.refresh;
      assert.equal(snapshot.status, "warning");
      assert.equal(snapshot.version, "0.2.2-rc.5");
      assert.equal(snapshot.auth.status, "unauthenticated");
      assert.equal(snapshot.reportsContextWindow, true);
      assert.equal(snapshot.supportsTextGeneration, false);
      assert.deepEqual(snapshot.supportedRuntimeModes, ["approval-required", "full-access"]);
      assert.deepEqual(snapshot.nativeSessions, {
        canList: true,
        canLoad: false,
        canResume: true,
        canDelete: false,
      });
      assert.equal(launches[0]?.env?.DEEPSEEK_API_KEY, undefined);
      assert.equal(launches[0]?.env?.MISE_OFFLINE, "1");
    }),
  );

  it.effect(
    "marks instance ready when apiKey is configured or homePath has stored credentials",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sharedHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-dsh-shared-" });
        yield* fs.writeFileString(path.join(sharedHome, ".credentials.yaml"), "account: true\n");
        const sharedSettings = yield* decodeDshSettingsEffect({ homePath: sharedHome });

        const instance = yield* DshDriver.create({
          instanceId: ProviderInstanceId.make("dsh-shared"),
          displayName: "Shared DSH",
          enabled: true,
          environment: [],
          config: sharedSettings,
        }).pipe(
          Effect.provideService(HostProcess.Environment, { PATH: "/usr/bin" }),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, makeProbeSpawner({})),
        );

        const snapshot = yield* instance.snapshot.refresh;
        assert.equal(snapshot.status, "ready");
        assert.equal(snapshot.auth.status, "authenticated");
        assert.equal(snapshot.displayName, "Shared DSH");

        const deleteExit = yield* Effect.exit(
          instance.acpSessionManagement!.deleteSession({ cwd: sharedHome, sessionId: "s1" }),
        );
        if (Exit.isSuccess(deleteExit)) {
          assert.fail("Expected deleteSession to fail as unsupported");
        }
        const deleteError = Cause.squash(deleteExit.cause);
        assert.instanceOf(deleteError, AcpRegistryOperationError);
        assert.equal(deleteError.reason, "session_delete_unsupported");
      }),
  );

  it.effect("lists every native session of a page past the list result's limit", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-dsh-large-page-" });
      const config = yield* decodeDshSettingsEffect({
        binaryPath: writeFakeCli({ directory, name: "dsh", source: LARGE_PAGE_AGENT }),
      });
      const instance = yield* DshDriver.create({
        instanceId: ProviderInstanceId.make("dsh-large-page"),
        displayName: undefined,
        enabled: true,
        environment: [],
        config,
      });

      const { listSessions } = instance.acpSessionManagement!;
      const first = yield* listSessions({ cwd: directory });
      assert.equal(first.sessions.length, 256);
      assert.isString(first.nextCursor);
      const rest = yield* listSessions({ cwd: directory, cursor: first.nextCursor ?? "" });
      assert.equal(rest.nextCursor, null);
      assert.deepEqual(
        [...first.sessions, ...rest.sessions].map(({ sessionId }) => sessionId),
        Array.from({ length: 300 }, (_, index) => `native-${index + 1}`),
      );
    }),
  );

  it.effect("reports an error when the resolved Node runtime is below 24.9.0", () =>
    Effect.gen(function* () {
      const instance = yield* DshDriver.create({
        instanceId: ProviderInstanceId.make("dsh-old-node"),
        displayName: undefined,
        enabled: true,
        environment: [],
        config: API_KEY_SETTINGS,
      }).pipe(
        Effect.provideService(HostProcess.Environment, { PATH: "/usr/bin" }),
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          makeProbeSpawner({ nodeVersion: "v22.14.0" }),
        ),
      );

      const snapshot = yield* instance.snapshot.refresh;
      assert.equal(snapshot.status, "error");
      assert.include(snapshot.message ?? "", "24.9.0");
    }),
  );
});
