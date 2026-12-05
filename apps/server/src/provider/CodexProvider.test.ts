import { assert, it } from "@effect/vitest";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import * as HostProcess from "@t3tools/shared/HostProcess";

import {
  applyPreferredCodexDefaultModel,
  codexCustomEndpoint,
  codexRoutesSpendNativeQuota,
  makeCodexWorkspaceProbe,
  mapCodexModelCapabilities,
} from "./CodexProvider.ts";

function makeFakeCodexAppServers(localPlugin: { root: string; icon: string; outsideIcon: string }) {
  const helpers: Array<{
    readonly codexHome: unknown;
    readonly crash: Effect.Effect<void>;
    readonly requests: Array<unknown>;
    closed: boolean;
  }> = [];
  const drive = {
    id: "drive@team",
    name: "drive",
    enabled: true,
    installed: true,
    authPolicy: "ON_USE",
    installPolicy: "AVAILABLE",
    source: { type: "remote" },
    interface: {
      displayName: "Drive",
      shortDescription: "Find files",
      composerIconUrl: "https://plugins.example.test/drive.svg",
      capabilities: [],
      screenshots: [],
      screenshotUrls: [],
    },
  };
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      const output = yield* Queue.unbounded<Uint8Array, Cause.Done>();
      const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const crash = Deferred.succeed(exited, ChildProcessSpawner.ExitCode(1)).pipe(
        Effect.andThen(Queue.end(output)),
        Effect.asVoid,
      );
      const helper = {
        codexHome: command._tag === "StandardCommand" ? command.options.env?.CODEX_HOME : undefined,
        crash,
        requests: [] as Array<unknown>,
        closed: false,
      };
      helpers.push(helper);
      yield* Effect.addFinalizer(() => Effect.sync(() => (helper.closed = true)));
      const respond = (id: unknown, result: unknown) =>
        Queue.offer(output, new TextEncoder().encode(`${JSON.stringify({ id, result })}\n`));
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(900_000_000 + helpers.length),
        exitCode: Deferred.await(exited),
        isRunning: Effect.map(Deferred.isDone(exited), (done) => !done),
        kill: () => crash,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.forEach((chunk: string | Uint8Array) =>
          Effect.forEach(
            (typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk))
              .split("\n")
              .filter(Boolean),
            (line) => {
              const frame = JSON.parse(line) as {
                readonly id?: number;
                readonly method: string;
                readonly params?: { readonly cwds: ReadonlyArray<string> };
              };
              if (frame.id === undefined) return Effect.void;
              if (frame.method === "initialize") {
                return respond(frame.id, {
                  codexHome: "/codex-home",
                  platformFamily: "unix",
                  platformOs: "linux",
                  userAgent: "codex/0.0.0",
                });
              }
              helper.requests.push({ method: frame.method, params: frame.params });
              if (frame.method === "plugin/installed") {
                if (frame.params?.cwds[0] === "/old-codex") {
                  return Queue.offer(
                    output,
                    new TextEncoder().encode(
                      JSON.stringify({
                        id: frame.id,
                        error: { code: -32601, message: "Method not found" },
                      }) + "\n",
                    ),
                  );
                }
                return respond(frame.id, {
                  marketplaces: [
                    {
                      name: "team",
                      plugins: [
                        drive,
                        {
                          ...drive,
                          id: "local@team",
                          source: { type: "local", path: localPlugin.root },
                          interface: {
                            ...drive.interface,
                            composerIconUrl: "http://plugins.example.test/drive.svg",
                            composerIcon: localPlugin.icon,
                          },
                        },
                        {
                          ...drive,
                          id: "outside@team",
                          source: { type: "local", path: localPlugin.root },
                          interface: {
                            ...drive.interface,
                            composerIconUrl: "file:///private.svg",
                            composerIcon: localPlugin.outsideIcon,
                          },
                        },
                        { ...drive, id: "disabled@team", enabled: false },
                        { ...drive, id: "uninstalled@team", installed: false },
                        { ...drive, id: "blocked@team", availability: "DISABLED_BY_ADMIN" },
                      ],
                    },
                    { name: "other", plugins: [{ ...drive, id: "drive@other" }] },
                  ],
                });
              }
              return respond(frame.id, {
                data: (frame.params?.cwds ?? []).map((cwd) => ({
                  cwd,
                  errors: [],
                  skills: [
                    {
                      name: `skill-in-${cwd}`,
                      path: `${cwd}/SKILL.md`,
                      enabled: true,
                      description: "",
                      scope: "repo",
                    },
                  ],
                })),
              });
            },
            { discard: true },
          ),
        ),
        stdout: Stream.fromQueue(output),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  return { helpers, spawner };
}

it.effect("reuses one Codex workspace helper per launch until it idles out", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const temp = yield* fs.makeTempDirectoryScoped();
    const root = path.join(temp, "plugin");
    const icon = path.join(root, "icon.svg");
    const outsideIcon = path.join(temp, "outside.svg");
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"/>';
    yield* fs.makeDirectory(root);
    yield* fs.writeFileString(icon, svg);
    yield* fs.writeFileString(outsideIcon, svg);
    const { helpers, spawner } = makeFakeCodexAppServers({ root, icon, outsideIcon });
    const providerScope = yield* Scope.make();
    const probe = yield* makeCodexWorkspaceProbe().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Scope.provide(providerScope),
    );
    const read = (cwd: string, homePath = "/home-a", workspaceCwd = cwd) =>
      probe({ binaryPath: "codex", homePath, cwd, workspaceCwd, environment: {} });
    const skillNames = (cwd: string, homePath?: string) =>
      read(cwd, homePath).pipe(Effect.map(({ skills }) => skills.map((skill) => skill.name)));

    const alpha = yield* read("/alpha", "/home-a", "/alpha-worktree");
    assert.deepStrictEqual(
      alpha.skills.map((skill) => skill.name),
      ["skill-in-/alpha"],
    );
    assert.deepStrictEqual(alpha.plugins, [
      {
        id: "drive@team",
        name: "drive",
        displayName: "Drive",
        marketplace: "team",
        description: "Find files",
        iconUrl: "https://plugins.example.test/drive.svg",
      },
      {
        id: "local@team",
        name: "drive",
        displayName: "Drive",
        marketplace: "team",
        description: "Find files",
        iconUrl: `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`,
      },
      {
        id: "outside@team",
        name: "drive",
        displayName: "Drive",
        marketplace: "team",
        description: "Find files",
      },
      {
        id: "drive@other",
        name: "drive",
        displayName: "Drive",
        marketplace: "other",
        description: "Find files",
        iconUrl: "https://plugins.example.test/drive.svg",
      },
    ]);
    assert.deepStrictEqual(yield* skillNames("/beta"), ["skill-in-/beta"]);
    assert.strictEqual(helpers.length, 1);
    assert.deepStrictEqual(helpers[0]!.requests, [
      { method: "skills/list", params: { cwds: ["/alpha"], forceReload: true } },
      { method: "plugin/installed", params: { cwds: ["/alpha-worktree"] } },
      { method: "skills/list", params: { cwds: ["/beta"], forceReload: true } },
      { method: "plugin/installed", params: { cwds: ["/beta"] } },
    ]);

    const legacy = yield* read("/old-codex");
    assert.deepStrictEqual(
      legacy.skills.map((skill) => skill.name),
      ["skill-in-/old-codex"],
    );
    assert.deepStrictEqual(legacy.plugins, []);

    // Another home is another launch identity; the previous helper retires at once.
    assert.deepStrictEqual(yield* skillNames("/alpha", "/home-b"), ["skill-in-/alpha"]);
    assert.strictEqual(helpers.length, 2);
    assert.strictEqual(helpers[0]!.closed, true);
    assert.strictEqual(helpers[1]!.codexHome, "/home-b");

    // A helper that exits is replaced within the same read.
    yield* helpers[1]!.crash;
    assert.deepStrictEqual(yield* skillNames("/beta", "/home-b"), ["skill-in-/beta"]);
    assert.strictEqual(helpers.length, 3);

    yield* TestClock.adjust("29 seconds");
    assert.strictEqual(helpers[2]!.closed, false);
    yield* TestClock.adjust("1 second");
    assert.strictEqual(helpers[2]!.closed, true);
    assert.deepStrictEqual(yield* skillNames("/alpha", "/home-b"), ["skill-in-/alpha"]);
    assert.strictEqual(helpers.length, 4);

    yield* Scope.close(providerScope, Exit.void);
    assert.strictEqual(helpers[3]!.closed, true);
  }).pipe(
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer)),
  ),
);

it("maps current Codex model capability fields", () => {
  const capabilities = mapCodexModelCapabilities({
    additionalSpeedTiers: [],
    defaultReasoningEffort: "super-high",
    description: "Test model",
    displayName: "GPT Test",
    hidden: false,
    id: "gpt-test",
    isDefault: true,
    model: "gpt-test",
    availableAccessPrograms: { cyber: ["standard", "daybreakBlue"] },
    defaultServiceTier: "flex",
    serviceTiers: [
      {
        id: "priority",
        name: "Fast",
        description: "Lower latency responses.",
      },
      {
        id: "flex",
        name: "Flex",
        description: "Lower-cost asynchronous routing.",
      },
    ],
    supportedReasoningEfforts: [
      {
        description: "Maximum reasoning",
        reasoningEffort: "super-high",
      },
    ],
  });

  assert.deepStrictEqual(capabilities.optionDescriptors, [
    {
      id: "reasoningEffort",
      label: "Reasoning",
      type: "select",
      options: [{ id: "super-high", label: "super-high", isDefault: true }],
      currentValue: "super-high",
    },
    {
      id: "serviceTier",
      label: "Service Tier",
      type: "select",
      options: [
        { id: "default", label: "Standard" },
        {
          id: "priority",
          label: "Fast",
          description: "Lower latency responses.",
        },
        {
          id: "flex",
          label: "Flex",
          description: "Lower-cost asynchronous routing.",
          isDefault: true,
        },
      ],
      currentValue: "flex",
    },
    {
      id: "cyberAccessProgram",
      label: "Cyber Access",
      type: "select",
      options: [
        { id: "standard", label: "Standard", isDefault: true },
        { id: "daybreakBlue", label: "Daybreak Blue" },
      ],
      currentValue: "standard",
    },
  ]);
});

it("uses standard routing when the catalog has no default service tier", () => {
  const capabilities = mapCodexModelCapabilities({
    additionalSpeedTiers: ["fast"],
    defaultReasoningEffort: "medium",
    defaultServiceTier: null,
    description: "Test model",
    displayName: "GPT Test",
    hidden: false,
    id: "gpt-test",
    isDefault: true,
    model: "gpt-test",
    serviceTiers: [
      {
        id: "priority",
        name: "Fast",
        description: "1.5x speed, increased usage",
      },
      {
        id: "ultrafast",
        name: "Ultrafast",
        description: "The fastest available responses for latency-sensitive work.",
      },
    ],
    supportedReasoningEfforts: [],
  });

  assert.deepStrictEqual(capabilities.optionDescriptors, [
    {
      id: "serviceTier",
      label: "Service Tier",
      type: "select",
      options: [
        { id: "default", label: "Standard", isDefault: true },
        {
          id: "priority",
          label: "Fast",
          description: "1.5x speed, increased usage",
        },
        {
          id: "ultrafast",
          label: "Ultrafast",
          description: "Even faster, more expensive",
        },
      ],
      currentValue: "default",
    },
  ]);
});

it("marks the most preferred available model as default", () => {
  const models = applyPreferredCodexDefaultModel([
    { slug: "gpt-5.6-terra", name: "GPT-5.6-Terra", isCustom: false, capabilities: null },
    { slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, isDefault: true, capabilities: null },
  ]);

  assert.deepStrictEqual(
    models.map((model) => ({ slug: model.slug, isDefault: model.isDefault })),
    [
      { slug: "gpt-5.6-terra", isDefault: true },
      { slug: "gpt-5.4", isDefault: undefined },
    ],
  );
});

it("ranks qualified Codex models while preserving their wire ids", () => {
  const models = applyPreferredCodexDefaultModel([
    {
      slug: "openai.gpt-5.6-luna",
      name: "Luna",
      isCustom: false,
      isDefault: true,
      capabilities: null,
    },
    { slug: "openai.gpt-5.6-sol", name: "Sol", isCustom: false, capabilities: null },
  ]);
  assert.deepStrictEqual(
    models.filter((model) => model.isDefault).map((model) => model.slug),
    ["openai.gpt-5.6-sol"],
  );
});

it("ignores custom models that shadow a preferred slug", () => {
  const models = applyPreferredCodexDefaultModel([
    { slug: "gpt-5.6-sol", name: "gpt-5.6-sol", isCustom: true, capabilities: null },
    { slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, isDefault: true, capabilities: null },
  ]);

  assert.deepStrictEqual(models.find((model) => model.isDefault)?.slug, "gpt-5.4");
});

it("reports native quota only for an OpenAI login on a native route", () => {
  const chatgpt = { type: "chatgpt", email: "a@example.com", planType: "pro" } as const;
  const hub = {
    model_provider: "hub",
    model_providers: { hub: { base_url: "https://hub.example.com/v1" } },
  };
  const cases = [
    ["default route", chatgpt, true, {}, true],
    ["openai base url", chatgpt, true, { openai_base_url: "https://chatgpt.com/x" }, true],
    ["openai proxy url", chatgpt, true, { openai_base_url: "https://proxy.example.com" }, false],
    ["custom provider", chatgpt, true, hub, false],
    ["unknown provider id", chatgpt, true, { model_provider: "missing" }, false],
    ["unreadable config", chatgpt, true, null, false],
    ["login not required", chatgpt, false, {}, false],
    ["api key", { type: "apiKey" }, true, {}, false],
  ] as const;
  for (const [name, account, requiresOpenaiAuth, config, expected] of cases) {
    assert.strictEqual(
      codexRoutesSpendNativeQuota({ account, requiresOpenaiAuth }, config),
      expected,
      name,
    );
  }
  // The custom endpoint is what a usage-limit hub is matched against.
  assert.strictEqual(codexCustomEndpoint(hub), "https://hub.example.com");
  assert.strictEqual(
    codexCustomEndpoint({ openai_base_url: "http://127.0.0.1:8317/v1" }),
    "http://127.0.0.1:8317",
  );
  assert.strictEqual(codexCustomEndpoint({ openai_base_url: "https://chatgpt.com/x" }), undefined);
  assert.strictEqual(codexCustomEndpoint({}), undefined);
});
