import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import { FxSettings } from "../settings.ts";
import {
  buildInitialFxProviderSnapshot,
  checkFxProviderStatus,
  readFxDefaultChoice,
  readFxRememberedFullAccess,
} from "./status.ts";

const encoder = new TextEncoder();
const settings = Schema.decodeSync(FxSettings)({ enabled: true });

/** Holds stdout and the exit back until `answered` completes, like a CLI slow to answer. */
function processHandle(
  stdout: string,
  code: number,
  answered: Effect.Effect<void> = Effect.void,
  stderr = "",
) {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(900_000_101),
    exitCode: Effect.as(answered, ChildProcessSpawner.ExitCode(code)),
    exitStatus: Effect.as(answered, { _tag: "Exited", code: ChildProcessSpawner.ExitCode(code) }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.unwrap(
      Effect.as(
        answered,
        stdout.length === 0 ? Stream.empty : Stream.succeed(encoder.encode(stdout)),
      ),
    ),
    stderr: Stream.unwrap(
      Effect.as(
        answered,
        stderr.length === 0 ? Stream.empty : Stream.succeed(encoder.encode(stderr)),
      ),
    ),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

// `fx status --json` and `fx models --json` from fx 0.0.15, trimmed to the
// fields T3 reads plus a few it ignores.
const status = (auth: string, fields: Record<string, unknown> = {}) =>
  JSON.stringify({ kind: "status", model: "default", auth, auth_refreshable: false, ...fields });
const models = (ids: ReadonlyArray<string>) =>
  JSON.stringify({ kind: "models", count: ids.length, private_models_hidden: false, ids });
const GATEWAY_MODELS = models(["anthropic/claude-sonnet-5.5", "anthropic/claude-opus-5.5"]);
const SIGNED_OUT_LISTING = JSON.stringify({
  kind: "models",
  error: "could not list models: AuthenticationRejected",
  code: "AuthenticationRejected",
});
const UNKNOWN_BACKEND = { code: 1, stderr: "fx: unknown configured provider\n" } as const;

type MockOutput =
  | string
  | { readonly code: number; readonly stdout?: string; readonly stderr?: string };

interface Invocation {
  readonly args: string;
  readonly backend: string | undefined;
  readonly cwd: string | undefined;
}

/**
 * Answers `fx` invocations keyed by `FX_PROVIDER` and arguments, such as
 * `codex status --json`; the unscoped status is ` status --json`. HOME holds
 * an fx profile whose settings define `profileProviders`, or `FX_HOME` does
 * when `profileInFxHome` is set.
 */
const check = (
  outputs: Record<string, MockOutput>,
  profileProviders: ReadonlyArray<string> = [],
  versionDelay: Duration.Input = 0,
  versionSpawned?: Deferred.Deferred<void>,
  profileInFxHome = false,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-fx-status-" });
    const profile = path.join(home, profileInFxHome ? "fx-home" : ".fx");
    yield* fileSystem.makeDirectory(profile);
    yield* fileSystem.writeFileString(
      path.join(profile, "settings.json"),
      JSON.stringify({
        providers: Object.fromEntries(profileProviders.map((id) => [id, { protocol: "x" }])),
      }),
    );
    const invoked: Array<Invocation> = [];
    const spawner = ChildProcessSpawner.make((command) => {
      const standard = ChildProcess.isStandardCommand(command) ? command : undefined;
      const args = standard?.args.join(" ") ?? "";
      const backendValue = standard?.options.env?.FX_PROVIDER;
      const backend =
        typeof backendValue === "string" || backendValue === undefined
          ? backendValue
          : Redacted.value(backendValue);
      invoked.push({ args, backend, cwd: standard?.options.cwd });
      const output = args === "--version" ? "fx 0.0.15\n" : outputs[`${backend ?? ""} ${args}`];
      const resolved =
        typeof output === "string"
          ? { stdout: output, stderr: "", code: 0 }
          : output === undefined
            ? { stdout: "", stderr: "", code: 2 }
            : { stdout: output.stdout ?? "", stderr: output.stderr ?? "", code: output.code };
      return Effect.gen(function* () {
        if (args === "--version" && versionSpawned)
          yield* Deferred.succeed(versionSpawned, undefined);
        return processHandle(
          resolved.stdout,
          resolved.code,
          args === "--version" ? Effect.sleep(versionDelay) : Effect.void,
          resolved.stderr,
        );
      });
    });
    const draft = yield* checkFxProviderStatus(
      settings,
      profileInFxHome ? { HOME: home, FX_HOME: profile } : { HOME: home },
    ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
    return { draft, invoked };
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("checkFxProviderStatus", () => {
  it.effect.each([
    {
      label: "never answers",
      versionDelay: "Infinity",
      status: "error",
      version: null,
      message: "Failed to run `fx --version`.",
      invoked: ["--version"],
    },
  ] as const)("gives `fx --version` 10 s when it $label", (row) =>
    Effect.gen(function* () {
      const versionSpawned = yield* Deferred.make<void>();
      const fiber = yield* check(
        {
          " status --json": status("fx login"),
          "gateway status --json": status("fx login"),
          "gateway models --json": GATEWAY_MODELS,
          "google status --json": status("missing"),
          "codex status --json": status("missing"),
          "grok status --json": status("missing"),
        },
        [],
        row.versionDelay,
        versionSpawned,
      ).pipe(Effect.forkChild);
      yield* Deferred.await(versionSpawned);
      yield* TestClock.adjust("10 seconds");
      const { draft, invoked } = yield* Fiber.join(fiber);
      assert.equal(draft.status, row.status);
      assert.equal(draft.version, row.version);
      assert.equal(draft.message, row.message);
      assert.deepEqual(invoked.map(({ args }) => args).toSorted(), [...row.invoked].toSorted());
    }),
  );

  it.effect("lists each backend's models and marks signed-out backends", () =>
    Effect.gen(function* () {
      const { draft, invoked } = yield* check(
        {
          " status --json": status("chatgpt subscription", {
            model: "gpt-5.5",
            model_source: "Codex subscription",
          }),
          "gateway status --json": status("fx login"),
          "gateway models --json": GATEWAY_MODELS,
          "google status --json": status("Google AI Ultra plan"),
          "google models --json": models(["gemini-4-neon", "gemini-3.5-flash-lite"]),
          "codex status --json": status("chatgpt subscription"),
          "codex models --json": models(["gpt-5.5", "gpt-5.4-mini"]),
          "grok status --json": status("missing"),
          "local status --json": status("missing", {
            auth_help: "The configured provider credential is unavailable.",
          }),
        },
        ["local"],
      );
      // Never `fx acp`, which saves a session; signed-out backends list nothing.
      assert.deepEqual(invoked.map(({ backend, args }) => `${backend ?? ""} ${args}`).toSorted(), [
        " --version",
        " status --json",
        "codex models --json",
        "codex status --json",
        "gateway models --json",
        "gateway status --json",
        "google models --json",
        "google status --json",
        "grok status --json",
        "local status --json",
      ]);
      assert.equal(draft.status, "ready");
      assert.deepEqual(draft.auth, { status: "authenticated", label: "chatgpt subscription" });
      assert.deepEqual(
        draft.models.map((model) => [model.slug, model.name, model.subProvider]),
        [
          ["default", "Default (gpt-5.5)", undefined],
          [
            "gateway:anthropic/claude-sonnet-5.5",
            "anthropic/claude-sonnet-5.5",
            "Vercel AI Gateway",
          ],
          ["gateway:anthropic/claude-opus-5.5", "anthropic/claude-opus-5.5", "Vercel AI Gateway"],
          ["google:gemini-4-neon", "gemini-4-neon", "Google"],
          ["google:gemini-3.5-flash-lite", "gemini-3.5-flash-lite", "Google"],
          ["codex:gpt-5.5", "gpt-5.5", "Codex subscription"],
          ["codex:gpt-5.4-mini", "gpt-5.4-mini", "Codex subscription"],
        ],
      );
      assert.deepEqual(draft.subProviders, [
        { name: "Vercel AI Gateway" },
        { name: "Google" },
        { name: "Codex subscription" },
        {
          name: "Grok subscription",
          unavailableReason: "Signed out. Run `fx login grok` on this machine.",
        },
        { name: "local", unavailableReason: "The configured provider credential is unavailable." },
      ]);
      assert.isDefined(draft.versionAdvisory);
    }),
  );

  it.effect("omits built-in backends the installed fx does not recognize", () =>
    Effect.gen(function* () {
      const { draft, invoked } = yield* check({
        " status --json": status("fx login", { model: "anthropic/claude-sonnet-5.5" }),
        "gateway status --json": status("fx login"),
        "gateway models --json": GATEWAY_MODELS,
        "google status --json": UNKNOWN_BACKEND,
        "codex status --json": status("missing"),
        "grok status --json": status("missing"),
      });
      assert.equal(draft.status, "ready");
      assert.deepEqual(
        draft.subProviders?.map((subProvider) => subProvider.name),
        ["Vercel AI Gateway", "Codex subscription", "Grok subscription"],
      );
      assert.isFalse(
        invoked.some(({ backend, args }) => backend === "google" && args === "models --json"),
      );

      // A real failure on a recognized backend still marks listing incomplete rather than hiding it.
      const failed = yield* check({
        " status --json": status("fx login", { model: "anthropic/claude-sonnet-5.5" }),
        "gateway status --json": status("fx login"),
        "gateway models --json": GATEWAY_MODELS,
        "google status --json": { code: 1, stderr: "fx: failed to read config\n" },
        "codex status --json": status("missing"),
        "grok status --json": status("missing"),
      });
      assert.equal(failed.draft.status, "warning");
      assert.include(
        failed.draft.subProviders?.map((subProvider) => subProvider.name) ?? [],
        "Google",
      );
    }),
  );

  it.effect("stays usable while fx's default backend is signed out", () =>
    Effect.gen(function* () {
      const { draft } = yield* check({
        " status --json": status("missing", { model: "spacexai/grok-4.7" }),
        "gateway status --json": status("missing"),
        "gateway models --json": GATEWAY_MODELS,
        "google status --json": status("missing"),
        "codex status --json": status("chatgpt subscription"),
        "codex models --json": models(["gpt-5.5"]),
        "grok status --json": status("missing"),
      });
      assert.equal(draft.status, "warning");
      assert.deepEqual(draft.auth, { status: "authenticated", label: "Codex subscription" });
      assert.equal(
        draft.message,
        "fx's default backend, Vercel AI Gateway, is signed out. Pick a model on another backend or sign in.",
      );
      // The gateway lists its public catalog signed out, but none of it can run.
      assert.deepEqual(
        draft.models.map((model) => model.slug),
        ["default", "codex:gpt-5.5"],
      );

      // An earlier backend whose sign-in fx could not report does not hide Codex's.
      const unreadable = yield* check({
        " status --json": status("missing", { model: "spacexai/grok-4.7" }),
        "gateway models --json": GATEWAY_MODELS,
        "google status --json": status("missing"),
        "codex status --json": status("chatgpt subscription"),
        "codex models --json": models(["gpt-5.5"]),
        "grok status --json": status("missing"),
      });
      assert.deepEqual(unreadable.draft.auth, {
        status: "authenticated",
        label: "Codex subscription",
      });
    }),
  );

  it.effect("offers Full access only when `fx status` lists that mode", () =>
    Effect.gen(function* () {
      const backends = {
        "gateway status --json": status("fx login"),
        "gateway models --json": GATEWAY_MODELS,
        "google status --json": status("missing"),
        "codex status --json": status("missing"),
        "grok status --json": status("missing"),
      };
      // fx 0.0.13 lists no modes and has no full-access mode.
      const withoutModes = yield* check({ ...backends, " status --json": status("fx login") });
      assert.deepEqual(withoutModes.draft.supportedRuntimeModes, ["approval-required", "auto"]);
      // fx 0.0.14+ lists the ACP session modes (src/core/output/output_contracts.zig).
      const withModes = yield* check({
        ...backends,
        " status --json": status("fx login", {
          modes: [{ id: "auto" }, { id: "ask" }, { id: "full-access" }],
        }),
      });
      assert.deepEqual(withModes.draft.supportedRuntimeModes, [
        "approval-required",
        "auto",
        "full-access",
      ]);
    }),
  );

  it.effect("reports a machine signed out of every backend", () =>
    Effect.gen(function* () {
      const signedOut = yield* check({
        " status --json": status("missing", { model: "spacexai/grok-4.7" }),
        "gateway status --json": status("missing"),
        "google status --json": status("missing"),
        "codex status --json": status("missing"),
        "codex models --json": SIGNED_OUT_LISTING,
        "grok status --json": status("missing"),
      });
      assert.equal(signedOut.draft.status, "error");
      assert.equal(signedOut.draft.auth.status, "unauthenticated");
      assert.equal(signedOut.draft.message, "Run `fx login` to sign in.");

      // An fx whose status output T3 cannot read is not reported as signed out.
      const unknown = yield* check({ " status --json": "not json" });
      assert.equal(unknown.draft.status, "warning");
      assert.equal(unknown.draft.auth.status, "unknown");
    }),
  );
  it.effect("uses display names and per-model effort levels from `fx models --json`", () =>
    Effect.gen(function* () {
      const gatewayPayload = JSON.stringify({
        kind: "models",
        count: 4,
        private_models_hidden: false,
        ids: [
          "google/gemini-4-neon",
          "openai/gpt-no-medium",
          "meta/llama-non-reasoning",
          "custom/no-metadata",
        ],
        models: [
          {
            id: "google/gemini-4-neon",
            name: "Gemini 4 Neon",
            efforts: ["none", "minimal", "low", "medium", "high"],
            fast: false,
            ultrafast: false,
          },
          {
            id: "openai/gpt-no-medium",
            name: "GPT No Medium",
            efforts: ["low", "high", "max"],
          },
          {
            id: "meta/llama-non-reasoning",
            name: "Llama Non-Reasoning",
            efforts: [],
          },
          {
            id: "custom/no-metadata",
            name: null,
            efforts: null,
          },
        ],
      });
      const { draft } = yield* check({
        " status --json": status("fx login", { model: "meta/llama-non-reasoning" }),
        "gateway status --json": status("fx login"),
        "gateway models --json": gatewayPayload,
        "codex status --json": status("missing"),
        "grok status --json": status("missing"),
        "google status --json": status("missing"),
      });

      assert.deepEqual(
        draft.models.map((model) => [model.slug, model.name]),
        [
          ["default", "Default (Llama Non-Reasoning)"],
          ["gateway:google/gemini-4-neon", "Gemini 4 Neon"],
          ["gateway:openai/gpt-no-medium", "GPT No Medium"],
          ["gateway:meta/llama-non-reasoning", "Llama Non-Reasoning"],
          ["gateway:custom/no-metadata", "custom/no-metadata"],
        ],
      );

      const effortOf = (slug: string) => {
        const model = draft.models.find((entry) => entry.slug === slug);
        const descriptor = model?.capabilities?.optionDescriptors?.find(
          (entry) => entry.id === "effort",
        );
        return descriptor?.type === "select" ? descriptor.options : undefined;
      };

      // "Default" resolves per folder at session time, so it keeps the fallback effort list
      // even when the machine-wide default advertises no effort levels.
      const fallbackEffort = [
        { id: "auto", label: "Auto" },
        { id: "low", label: "Low" },
        { id: "medium", label: "Medium", isDefault: true },
        { id: "high", label: "High" },
        { id: "xhigh", label: "Extra High" },
        { id: "max", label: "Max" },
      ];
      assert.deepEqual(effortOf("default"), fallbackEffort);
      assert.deepEqual(effortOf("gateway:google/gemini-4-neon"), [
        { id: "auto", label: "Auto" },
        { id: "none", label: "None" },
        { id: "minimal", label: "Minimal" },
        { id: "low", label: "Low" },
        { id: "medium", label: "Medium", isDefault: true },
        { id: "high", label: "High" },
      ]);
      assert.deepEqual(effortOf("gateway:openai/gpt-no-medium"), [
        { id: "auto", label: "Auto", isDefault: true },
        { id: "low", label: "Low" },
        { id: "high", label: "High" },
        { id: "max", label: "Max" },
      ]);
      assert.isUndefined(effortOf("gateway:meta/llama-non-reasoning"));
      assert.deepEqual(effortOf("gateway:custom/no-metadata"), fallbackEffort);
    }),
  );
});

describe("readFxDefaultChoice", () => {
  // fx's settings can give one folder its own model, which `fx status` reports only there.
  it.effect("reads fx's default backend and model in the thread's folder", () =>
    Effect.forEach(
      [
        [{ model: "openai/gpt-5.5" }, { backend: "gateway", model: "openai/gpt-5.5" }],
        [
          { model: "gemini-4-neon", model_source: "Google" },
          { backend: "google", model: "gemini-4-neon" },
        ],
        [
          { model: "gpt-5.5", model_source: "Codex subscription" },
          { backend: "codex", model: "gpt-5.5" },
        ],
        [
          { model: "llama3", model_source: "local" },
          { backend: "local", model: "llama3" },
        ],
      ] as const,
      ([fields, expected]) =>
        Effect.gen(function* () {
          const cwds: Array<string | undefined> = [];
          const spawner = ChildProcessSpawner.make((command) => {
            if (ChildProcess.isStandardCommand(command)) cwds.push(command.options.cwd);
            return Effect.succeed(processHandle(status("fx login", fields), 0));
          });
          const choice = yield* readFxDefaultChoice(settings, {}, "/work/project").pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          );
          assert.deepEqual(choice, expected);
          assert.deepEqual(cwds, ["/work/project"]);
        }),
      { discard: true },
    ).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("buildInitialFxProviderSnapshot", () => {
  const SUPERVISED_AND_AUTO = ["approval-required", "auto"] as const;
  const WITH_FULL_ACCESS = [...SUPERVISED_AND_AUTO, "full-access"] as const;
  it.effect(
    "offers Full access before the first check only when this instance's last check did",
    () =>
      Effect.forEach(
        [
          {
            cache: { instanceId: "fx", driver: "fx", supportedRuntimeModes: SUPERVISED_AND_AUTO },
            enabled: true,
            expected: SUPERVISED_AND_AUTO,
          },
          {
            cache: {
              instanceId: "fx",
              driver: "fx",
              supportedRuntimeModes: WITH_FULL_ACCESS,
            },
            enabled: true,
            expected: WITH_FULL_ACCESS,
          },
          {
            cache: {
              instanceId: "fx",
              driver: "fx",
              supportedRuntimeModes: WITH_FULL_ACCESS,
            },
            enabled: false,
            expected: SUPERVISED_AND_AUTO,
          },
          // A file left by another driver under the same instance id says nothing about fx.
          {
            cache: {
              instanceId: "fx",
              driver: "muse",
              supportedRuntimeModes: WITH_FULL_ACCESS,
            },
            enabled: true,
            expected: SUPERVISED_AND_AUTO,
          },
          { cache: undefined, enabled: true, expected: SUPERVISED_AND_AUTO },
        ],
        (row) =>
          Effect.gen(function* () {
            const fileSystem = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const cacheDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-fx-cache-" });
            if (row.cache !== undefined) {
              yield* fileSystem.writeFileString(
                path.join(cacheDir, "fx.json"),
                JSON.stringify({ ...row.cache, enabled: true, models: [], status: "ready" }),
              );
            }
            const remembered = yield* readFxRememberedFullAccess({ cacheDir, instanceId: "fx" });
            const draft = yield* buildInitialFxProviderSnapshot(
              { ...settings, enabled: row.enabled },
              remembered,
            );
            assert.deepEqual(draft.supportedRuntimeModes, row.expected);
          }).pipe(Effect.scoped),
        { discard: true },
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
