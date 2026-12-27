// Inspired by stablyai/orca (https://github.com/stablyai/orca), MIT License.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as Doctor from "./EnvironmentDoctorService.ts";

function fixture(calls: ProcessRunner.ProcessRunInput[]) {
  const runner = ProcessRunner.ProcessRunner.of({
    run: (input) => {
      calls.push(input);
      if (input.command === "glab") return Effect.never;
      const auth = input.args[0] === "auth";
      return Effect.succeed({
        code: ChildProcessSpawner.ExitCode(auth ? 1 : 0),
        stdout: input.args[0] === "--version" ? "tool 1.2.3" : "private-account",
        stderr: "private-session",
        timedOut: false,
        stdoutTruncated: false,
        stderrTruncated: false,
        stdoutInvalidUtf8: false,
        stderrInvalidUtf8: false,
      });
    },
  });
  return Doctor.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ProcessRunner.ProcessRunner, runner),
        Layer.succeed(HostProcess.Environment, {}),
        Layer.succeed(HostProcess.Platform, "linux"),
        ServerConfig.layerTest("/workspace", { prefix: "environment-doctor-" }),
        ProviderRegistryMock.layer([
          {
            driver: ProviderDriverKind.make("codex"),
            instanceId: ProviderInstanceId.make("codex"),
            enabled: true,
            installed: true,
            status: "warning",
            auth: { status: "unauthenticated", email: "private-account" },
            version: "2.3.4",
            checkedAt: "2026-10-18T00:00:00.000Z",
            models: [],
            slashCommands: [],
            skills: [],
          },
        ]),
      ),
    ),
    Layer.provide(NodeServices.layer),
  );
}

it.effect(
  "isolates a stalled probe and never includes Git identity or authentication output",
  () => {
    const calls: ProcessRunner.ProcessRunInput[] = [];
    return Effect.gen(function* () {
      const service = yield* Doctor.EnvironmentDoctorService;
      const fiber = yield* service.run({ categories: ["vcs"] }).pipe(Effect.forkChild);
      yield* TestClock.adjust(3000);
      const report = yield* Fiber.join(fiber);
      assert.deepEqual(report.summary, { ok: 1, warning: 2, error: 0, skipped: 0 });
      assert.deepEqual(
        report.checks.map((c) => c.id),
        ["git", "gh", "glab"],
      );
      assert.equal(report.checks[1]?.fixActions[0]?.command, "gh auth login");
      assert.equal(report.checks[2]?.summary, "Check incomplete");
      assert.isFalse(JSON.stringify(report).includes("private-"));
      assert.isTrue(calls.every((c) => ["git", "gh", "glab"].includes(c.command)));
    }).pipe(Effect.provide(fixture(calls)));
  },
);
it.effect("uses configured agent status and skips Apple tools on Linux", () => {
  const calls: ProcessRunner.ProcessRunInput[] = [];
  return Effect.gen(function* () {
    const service = yield* Doctor.EnvironmentDoctorService;
    const report = yield* service.run({ categories: ["agents", "mobile"] });
    const codex = report.checks.find((c) => c.id === "provider-codex");
    assert.equal(codex?.status, "warning");
    assert.equal(codex?.fixActions.find((a) => a.kind === "copy-command")?.command, "codex login");
    assert.equal(report.checks.find((c) => c.id === "xcode")?.status, "skipped");
    assert.isFalse(
      calls.some(
        (c) =>
          ["codex", "xcodebuild", "xcrun"].includes(c.command) || c.args.includes("start-server"),
      ),
    );
  }).pipe(Effect.provide(fixture(calls)));
});
it.effect("rejects untrusted fix pairs and only executes fixed argv", () => {
  const calls: ProcessRunner.ProcessRunInput[] = [];
  return Effect.gen(function* () {
    const service = yield* Doctor.EnvironmentDoctorService;
    for (const request of [
      { checkId: "gh", fixId: "copy" },
      { checkId: "other", fixId: "start-server" },
      { checkId: "adb", fixId: "start-server && echo unexpected" },
    ]) {
      assert.equal((yield* service.applyFix(request).pipe(Effect.flip)).reason, "unsupported");
    }
    assert.lengthOf(calls, 0);
    const input = {
      checkId: "adb",
      fixId: "start-server",
      command: "echo unexpected",
      args: ["unexpected"],
    };
    yield* service.applyFix(input);
    assert.deepEqual(
      calls.map((c) => [c.command, c.args, c.shell]),
      [["adb", ["start-server"], undefined]],
    );
  }).pipe(Effect.provide(fixture(calls)));
});
