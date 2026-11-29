// @effect-diagnostics nodeBuiltinImport:off -- the fixture implements the external CLI protocol.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as CodexErrors from "effect-codex-app-server/errors";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { ClaudeAgentSdkQueryRunnerError } from "../orchestration-v2/Adapters/ClaudeAgentSdkQueryRunner.ts";
import { resolveClaudeSettingsInProcess } from "./ClaudeSettings.ts";
import { probeCodexAppServerProviderInProcess } from "./CodexProvider.ts";
import { ProbeTimeout, providerProbeCauseCodec, runProviderProbe } from "./ProviderProbe.ts";
import { makeProcessProbe, processProbeSource } from "../testUtils/processProbe.ts";

it.live(
  "runs SDK settings resolution in a subprocess with the same project and managed settings",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped();
      yield* fs.makeDirectory(`${cwd}/.claude`);
      yield* fs.writeFileString(
        `${cwd}/.claude/settings.json`,
        JSON.stringify({ permissions: { disableAutoMode: "disable" } }),
      );
      const options = {
        cwd,
        settingSources: ["project" as const],
        serverManagedSettings: {
          permissions: { disableBypassPermissionsMode: "disable" as const },
        },
      };
      const expected = yield* resolveClaudeSettingsInProcess(options);
      const actual = yield* runProviderProbe<typeof expected, ClaudeAgentSdkQueryRunnerError>(
        { kind: "claude-settings", options },
        ClaudeAgentSdkQueryRunnerError,
        (cause) => new ClaudeAgentSdkQueryRunnerError({ method: "resolveSettings", cause }),
      );
      assert.deepStrictEqual(actual, JSON.parse(JSON.stringify(expected)));
      assert.strictEqual(actual.effective.permissions?.disableAutoMode, "disable");
      assert.strictEqual(actual.effective.permissions?.disableBypassPermissionsMode, "disable");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live(
  "preserves Codex discovery, launch environment, cwd and typed spawn failures across the subprocess",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped();
      const binaryPath = `${cwd}/codex`;
      yield* fs.writeFileString(
        binaryPath,
        `#!${process.execPath}
const { createInterface } = require("node:readline");
const { writeFileSync } = require("node:fs");
writeFileSync(process.env.PROBE_RECORD, JSON.stringify({ cwd: process.cwd(), custom: process.env.PROBE_CUSTOM, home: process.env.CODEX_HOME, electron: process.env.ELECTRON_RUN_AS_NODE ?? null, args: process.argv.slice(2) }));
const results = {
  initialize: { userAgent: "codex_cli_rs/0.167.0", codexHome: process.env.CODEX_HOME, platformFamily: "unix", platformOs: "linux" },
  "account/read": { account: { type: "apiKey" }, requiresOpenaiAuth: false },
  "config/read": { config: { model_provider: "gateway", model_providers: { gateway: { base_url: "https://gateway.example/v1" } } }, origins: {} },
  "skills/list": { data: [{ cwd: process.cwd(), skills: [{ name: "review", path: "/skills/review/SKILL.md", enabled: true, description: "Review", scope: "user" }], errors: [] }] },
  "model/list": { data: [], nextCursor: null },
};
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (id !== undefined) process.stdout.write(JSON.stringify({ id, result: results[method] ?? {} }) + "\\n");
});
`,
      );
      yield* fs.chmod(binaryPath, 0o755);
      const record = `${cwd}/record.json`;
      const input = {
        probeTimeoutMs: 20_000,
        binaryPath,
        homePath: `${cwd}/home`,
        cwd,
        environment: {
          ...(yield* HostProcess.Environment),
          PROBE_RECORD: record,
          PROBE_CUSTOM: "exact value",
        },
      };
      const expected = yield* probeCodexAppServerProviderInProcess(input, true).pipe(Effect.scoped);
      const probe = (binaryPath: string) =>
        runProviderProbe<typeof expected, CodexErrors.CodexAppServerError>(
          { kind: "codex-status", input: { ...input, binaryPath } },
          CodexErrors.CodexAppServerError,
          (cause) => new CodexErrors.CodexAppServerSpawnError({ command: binaryPath, cause }),
        );
      const actual = yield* probe(binaryPath);
      assert.deepStrictEqual(actual, JSON.parse(JSON.stringify(expected)));
      assert.isTrue("endpoint" in actual);
      if ("endpoint" in actual) assert.strictEqual(actual.endpoint, "https://gateway.example");
      assert.strictEqual(actual.skills[0]?.name, "review");
      const launch = JSON.parse(yield* fs.readFileString(record));
      assert.strictEqual(launch.cwd, cwd);
      assert.strictEqual(launch.home, `${cwd}/home`);
      assert.strictEqual(launch.custom, "exact value");
      assert.strictEqual(
        launch.electron,
        (yield* HostProcess.Environment).ELECTRON_RUN_AS_NODE ?? null,
      );
      assert.include(launch.args, "app-server");
      const result = yield* probe(`${cwd}/missing`).pipe(Effect.result);
      assert.strictEqual(result._tag, "Failure");
      if (result._tag === "Failure") {
        assert.instanceOf(result.failure, CodexErrors.CodexAppServerSpawnError);
        assert.include(result.failure.message, "missing app-server");
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it("round-trips probe timeouts as Effect timeout errors", () => {
  const codec = providerProbeCauseCodec(ProbeTimeout);
  const cause = Schema.decodeUnknownSync(codec)(
    JSON.parse(JSON.stringify(Schema.encodeSync(codec)(Cause.fail(new Cause.TimeoutError())))),
  );
  const reason = cause.reasons[0];
  assert.strictEqual(reason?._tag, "Fail");
  if (reason?._tag === "Fail") assert.isTrue(Cause.isTimeoutError(reason.error));
});

it.effect("interrupts an in-flight helper and closes its provider subprocess", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs.makeTempDirectoryScoped();
    const observer = yield* makeProcessProbe;
    const binaryPath = `${cwd}/codex`;
    yield* fs.writeFileString(
      binaryPath,
      `#!${process.execPath}\n(async () => { ${processProbeSource(observer.port)} })();\n`,
    );
    yield* fs.chmod(binaryPath, 0o755);
    const fiber = yield* runProviderProbe<unknown, CodexErrors.CodexAppServerError>(
      { kind: "codex-status", input: { binaryPath, cwd, probeTimeoutMs: 20_000 } },
      CodexErrors.CodexAppServerError,
      (cause) => new CodexErrors.CodexAppServerSpawnError({ command: binaryPath, cause }),
    ).pipe(Effect.forkScoped);
    yield* observer.started;
    yield* Fiber.interrupt(fiber);
    yield* observer.exited;
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
