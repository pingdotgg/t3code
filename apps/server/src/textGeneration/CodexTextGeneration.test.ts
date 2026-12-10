import {
  DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER,
  ProjectId,
  ProviderDriverKind,
  type ModelSelection,
  type ServerProvider,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { fromRunner } from "@t3tools/provider-core/server/textGenerationOperations";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { createModelSelection } from "@t3tools/shared/model";
import { expect } from "vite-plus/test";

import { CodexSettings, ProviderInstanceId } from "@t3tools/contracts";

import * as ServerConfig from "../config.ts";
import { makeProcessProbe, processProbeSource } from "../testUtils/processProbe.ts";
import * as TextGeneration from "./TextGeneration.ts";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import * as TextGenerators from "./TextGenerators.ts";
import { makeCodexTextGeneration } from "./CodexTextGeneration.ts";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
const decodeCodexSettings = Schema.decodeSync(CodexSettings);

const DEFAULT_TEST_MODEL_SELECTION = createModelSelection(
  ProviderInstanceId.make("codex"),
  "gpt-5.4-mini",
);

const layerCodexTextGenerationTest = ServerConfig.ServerConfig.layerTest(process.cwd(), {
  prefix: "t3code-codex-text-generation-test-",
}).pipe(Layer.provideMerge(NodeServices.layer));

interface FakeCodexInput {
  output: string;
  lifecycle?: { port: number; command: "exec" | "mcp list" };
  exitCode?: number;
  events?: ReadonlyArray<unknown>;
  stderr?: string;
  requireImage?: boolean;
  requireServiceTier?: string;
  requireReasoningEffort?: string;
  forbidReasoningEffort?: boolean;
  requireArg?: string;
  requiredArgs?: ReadonlyArray<string>;
  forbidArg?: string;
  disabledFeatures?: ReadonlyArray<string>;
  stdinMustContain?: string;
  stdinMustNotContain?: string;
  mcpServers?: ReadonlyArray<{ name: string; enabled: boolean }> | number;
  requiredCwd?: string;
  requireInstructions?: string;
  forbidInstructions?: string;
  requireIsolatedHome?: boolean | "empty routing";
  requireMcpServersOff?: ReadonlyArray<string>;
  requireOriginator?: string;
  requireCanonicalOutputPath?: boolean;
  requireDaybreakOff?: boolean;
  cliProbeVersion?: string | null | undefined;
}

function makeFakeCodexBinary(dir: string, input: FakeCodexInput) {
  const check = JSON.stringify({
    requireImage: input.requireImage ?? false,
    requireServiceTier: input.requireServiceTier ?? null,
    requireReasoningEffort: input.requireReasoningEffort ?? null,
    forbidReasoningEffort: input.forbidReasoningEffort ?? false,
    requireArg: input.requireArg ?? null,
    requiredArgs: input.requiredArgs ?? [],
    forbidArg: input.forbidArg ?? null,
    disabledFeatures: input.disabledFeatures ?? [],
    stdinMustContain: input.stdinMustContain ?? null,
    stdinMustNotContain: input.stdinMustNotContain ?? null,
    mcpServers: input.mcpServers ?? [],
    requiredCwd: input.requiredCwd ?? null,
    requireInstructions: input.requireInstructions ?? null,
    forbidInstructions: input.forbidInstructions ?? null,
    requireIsolatedHome: input.requireIsolatedHome ?? false,
    requireMcpServersOff: input.requireMcpServersOff ?? [],
    requireOriginator: input.requireOriginator ?? null,
    requireCanonicalOutputPath: input.requireCanonicalOutputPath ?? false,
    requireDaybreakOff: input.requireDaybreakOff ?? false,
    cliProbeVersion: input.cliProbeVersion === undefined ? "0.174.0" : input.cliProbeVersion,
    stderr: input.stderr ?? null,
    output: input.output,
    events: input.events ?? [],
    exitCode: input.exitCode ?? 0,
  });
  return Effect.gen(function* () {
    const path = yield* Path.Path;
    return writeFakeCli({
      directory: path.join(dir, "bin"),
      name: "codex",
      source: [
        'import * as NodeFS from "node:fs";',
        `const check = ${check};`,
        "const args = process.argv.slice(2);",
        'if (args.includes("--version")) {',
        '  console.log(check.cliProbeVersion === null ? "unknown" : `codex-cli ${check.cliProbeVersion}`);',
        "  process.exit(0);",
        "}",
        'const isMcpList = args.includes("mcp") && args.includes("list");',
        ...(input.lifecycle === undefined
          ? []
          : [
              `if (isMcpList === ${input.lifecycle.command === "mcp list"}) {`,
              'process.on("SIGTERM", () => {});',
              processProbeSource(input.lifecycle.port),
              "await new Promise(() => {});",
              "}",
            ]),
        "if (isMcpList) {",
        '  if (typeof check.mcpServers === "number") process.exit(check.mcpServers);',
        "  process.stdout.write(JSON.stringify(check.mcpServers));",
        "  process.exit(0);",
        "}",
        'const originalArgs = ` ${args.join(" ")} `;',
        "let outputPath = null;",
        "let seenImage = false;",
        'let seenServiceTier = "";',
        'let seenReasoningEffort = "";',
        "let daybreak = true;",
        'let instructions = "";',
        "for (let index = 0; index < args.length; index += 1) {",
        '  if (args[index] === "--image") {',
        "    index += 1;",
        "    if (args[index]) seenImage = true;",
        '  } else if (args[index] === "--config") {',
        "    index += 1;",
        '    const value = args[index] ?? "";',
        '    if (value.startsWith("daybreak=")) daybreak = JSON.parse(value.slice("daybreak=".length));',
        '    if (value.startsWith("developer_instructions=")) instructions = JSON.parse(value.slice("developer_instructions=".length));',
        '    if (value.startsWith("service_tier=")) seenServiceTier = value;',
        '    if (value.startsWith("model_reasoning_effort=")) seenReasoningEffort = value;',
        '  } else if (args[index] === "--output-last-message") {',
        "    index += 1;",
        "    outputPath = args[index] ?? null;",
        "  }",
        "}",
        "for (const name of check.disabledFeatures) {",
        '  const last = args.filter(arg => arg.startsWith("features." + name + "=")).at(-1);',
        '  if (last !== "features." + name + "=false") fail("feature not disabled: " + name, 8);',
        "}",
        "if (check.requireIsolatedHome) {",
        "  const home = process.env.CODEX_HOME;",
        '  if (NodeFS.existsSync(home + "/AGENTS.md")) fail("inherited global instructions", 12);',
        '  const config = NodeFS.readFileSync(home + "/config.toml", "utf8");',
        '  if (check.requireIsolatedHome === "empty routing") {',
        '    if (config.trim() !== "") fail("expected empty isolated routing", 13);',
        "  } else {",
        '    if (!config.includes(\'model_provider = "private"\') || !config.includes(\'base_url = "http://127.0.0.1:1/v1"\') || config.includes("developer_instructions")) fail("incorrect isolated routing", 13);',
        "  }",
        '  if (!NodeFS.lstatSync(home + "/auth.json").isSymbolicLink() || !NodeFS.lstatSync(home + "/auth.lock").isSymbolicLink()) fail("credential identity was split", 14);',
        '  const auth = NodeFS.realpathSync(home + "/auth.json");',
        '  NodeFS.writeFileSync(auth + ".new", "rotated-login");',
        '  NodeFS.renameSync(auth + ".new", auth);',
        "}",
        "const chunks = [];",
        "for await (const chunk of process.stdin) chunks.push(chunk);",
        'const stdinContent = Buffer.concat(chunks).toString("utf8");',
        "function fail(message, code) {",
        '  process.stderr.write(message + "\\n");',
        "  process.exit(code);",
        "}",
        "// Like Codex: a later mcp_servers={...} override replaces servers earlier -c flags defined.",
        "const servers = new Map();",
        "const offServers = new Set();",
        "for (let index = 0; index < args.length; index += 1) {",
        '  if (args[index] !== "-c" && args[index] !== "--config") continue;',
        '  const value = args[index + 1] ?? "";',
        '  if (value.startsWith("mcp_servers={")) {',
        '    const named = [...value.matchAll(/"([^"]+)"=\\{enabled=false\\}/g)].map((match) => match[1]);',
        "    for (const name of named) offServers.add(name);",
        "    for (const name of [...servers.keys()]) {",
        "      if (named.includes(name)) servers.set(name, false);",
        "      else servers.delete(name);",
        "    }",
        '  } else if (value.startsWith("mcp_servers.")) {',
        '    const [name, key] = value.slice("mcp_servers.".length).split(/[.=]/);',
        "    if (value === `mcp_servers.${name}.enabled=false`) offServers.add(name);",
        "    // An enabled flag alone toggles a server another layer (config.toml) defines.",
        '    if (key === "enabled" && !servers.has(name)) continue;',
        '    servers.set(name, servers.get(name) === true || key === "url" || key === "command");',
        "  }",
        "}",
        "for (const [name, hasTransport] of servers) {",
        '  if (!hasTransport) fail("Error loading config.toml: invalid transport in `mcp_servers." + name + "`", 12);',
        "}",
        "for (const name of check.requireMcpServersOff) {",
        '  if (!offServers.has(name)) fail("MCP server left on: " + name, 13);',
        "}",
        'if (check.requireDaybreakOff && daybreak) fail("Daybreak is unavailable for this model", 15);',
        "if (check.requireOriginator !== null && process.env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE !== check.requireOriginator) {",
        '  fail("unexpected originator: " + process.env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE, 14);',
        "}",
        'if (check.requiredCwd !== null && process.cwd() !== check.requiredCwd) fail("cannot inspect checkout", 10);',
        "if (check.requireCanonicalOutputPath && outputPath !== null && NodeFS.realpathSync(outputPath) !== outputPath) {",
        '  fail("output path is not canonical: " + outputPath, 16);',
        "}",
        'if (check.requireInstructions !== null && !instructions.includes(check.requireInstructions)) fail("missing writer task", 11);',
        'if (check.forbidInstructions !== null && instructions.includes(check.forbidInstructions)) fail("inherited developer instructions", 11);',
        'for (const arg of check.requiredArgs) if (!originalArgs.includes(` ${arg} `)) fail("missing arg: " + arg, 8);',
        "if (check.requireArg !== null && !originalArgs.includes(` ${check.requireArg} `)) {",
        '  fail("missing arg: " + check.requireArg, 8);',
        "}",
        "if (check.forbidArg !== null && originalArgs.includes(` ${check.forbidArg} `)) {",
        '  fail("forbidden arg: " + check.forbidArg, 9);',
        "}",
        'if (check.requireImage && !seenImage) fail("missing --image input", 2);',
        "if (",
        "  check.requireServiceTier !== null &&",
        '  seenServiceTier !== `service_tier="${check.requireServiceTier}"`',
        ") {",
        '  fail("unexpected service tier config: " + seenServiceTier, 5);',
        "}",
        "if (",
        "  check.requireReasoningEffort !== null &&",
        '  seenReasoningEffort !== `model_reasoning_effort="${check.requireReasoningEffort}"`',
        ") {",
        '  fail("unexpected reasoning effort config: " + seenReasoningEffort, 6);',
        "}",
        "if (check.forbidReasoningEffort && seenReasoningEffort.length > 0) {",
        '  fail("reasoning effort config should be omitted: " + seenReasoningEffort, 7);',
        "}",
        "if (check.stdinMustContain !== null && !stdinContent.includes(check.stdinMustContain)) {",
        '  fail("stdin missing expected content", 3);',
        "}",
        "if (check.stdinMustNotContain !== null && stdinContent.includes(check.stdinMustNotContain)) {",
        '  fail("stdin contained forbidden content", 4);',
        "}",
        'if (check.stderr !== null) process.stderr.write(check.stderr + "\\n");',
        'if (outputPath !== null) NodeFS.writeFileSync(outputPath, check.output + "\\n");',
        'for (const event of check.events) process.stdout.write(JSON.stringify(event) + "\\n");',
        "process.exitCode = check.exitCode;",
        "",
      ].join("\n"),
    });
  });
}

function setTempDirectory(directory: string): () => void {
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = directory;
  return () => {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  };
}

function withFakeCodexEnv<A, E, R>(
  input: FakeCodexInput & {
    launchArgs?: string;
    environment?: NodeJS.ProcessEnv;
    models?: ReadonlyArray<string>;
    resolvedRuntime?: "managed" | "existing";
    defaultModel?: string;
    customModels?: ReadonlyArray<string>;
    managedRuntime?: boolean;
    configToml?: string;
    cliVersion?: string | null;
  },
  effectFn: (textGeneration: ProviderTextGeneration) => Effect.Effect<A, E, R>,
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-codex-text-" });
    const codexPath = yield* makeFakeCodexBinary(tempDir, input);
    if (input.configToml !== undefined)
      yield* fs.writeFileString(`${tempDir}/config.toml`, input.configToml);
    const config = decodeCodexSettings({
      binaryPath: codexPath,
      launchArgs: input.launchArgs,
      setupMode: input.resolvedRuntime ?? (input.managedRuntime ? "managed" : "existing"),
      customModels: input.customModels,
    });
    yield* fs.writeFileString(`${tempDir}/AGENTS.md`, "Unrelated user instructions.");
    yield* fs.writeFileString(`${tempDir}/auth.json`, "original-login");
    const textGeneration = yield* makeCodexTextGeneration(
      config,
      { ...process.env, CODEX_HOME: tempDir, ...input.environment },
      Effect.succeed({
        version: input.cliVersion ?? null,
        models: (input.models ?? []).map((slug) => ({
          slug,
          name: slug,
          isCustom: false,
          ...(slug === input.defaultModel ? { isDefault: true } : {}),
          capabilities: null,
        })),
      }),
      input.resolvedRuntime || input.managedRuntime
        ? Effect.succeed({
            config,
            environment: { ...process.env, CODEX_HOME: tempDir, ...input.environment },
            revision: "test",
          })
        : undefined,
    );
    const result = yield* effectFn(textGeneration);
    if (input.requireIsolatedHome)
      expect(yield* fs.readFileString(`${tempDir}/auth.json`)).toBe("rotated-login");
    return result;
  }).pipe(Effect.scoped);
}

it.layer(layerCodexTextGenerationTest)("CodexTextGeneration", (it) => {
  it.effect.each(["exec"] as const)(
    "kills a stalled %s CLI when its request is interrupted",
    (command) =>
      Effect.gen(function* () {
        const probe = yield* makeProcessProbe;
        yield* withFakeCodexEnv(
          { output: "", lifecycle: { port: probe.port, command } },
          (textGeneration) =>
            Effect.gen(function* () {
              const fiber = yield* textGeneration
                .generateThreadTitle({
                  cwd: process.cwd(),
                  message: "Name this thread",
                  modelSelection: DEFAULT_TEST_MODEL_SELECTION,
                })
                .pipe(Effect.forkScoped);
              yield* probe.started;

              const interrupted = yield* Fiber.interrupt(fiber).pipe(Effect.forkScoped);
              yield* probe.exited;
              yield* Fiber.join(interrupted);
              const exit = yield* Fiber.await(fiber);
              expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
            }),
        );
      }),
  );

  it.effect.each([
    {
      selectedModel: "gpt-6-luna",
      models: ["gpt-5.6-luna", "gpt-6-astra"],
      defaultModel: "gpt-6-astra",
      expected: "gpt-6-astra",
    },
    { selectedModel: "gpt-6-luna", models: [], expected: "gpt-6-luna" },
  ])(
    "dispatches $expected for $selectedModel from $models",
    ({ selectedModel, models, defaultModel, expected }) =>
      withFakeCodexEnv(
        {
          output: JSON.stringify({ title: "Live title" }),
          models,
          ...(defaultModel ? { defaultModel } : {}),
          requireArg: `--model ${expected}`,
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const result = yield* textGeneration.generateThreadTitle({
              cwd: process.cwd(),
              message: "Describe this change",
              modelSelection: createModelSelection(ProviderInstanceId.make("codex"), selectedModel),
            });
            expect(result.title).toBe("Live title");
          }),
      ),
  );

  it.effect.each([
    "valid verdict",
    "unquoted CLI routing",
    "quoted CLI routing",
    "spaced CLI routing",
    "missing CLI routing value",
    "tool activity",
    "MCP discovery unavailable",
    "extra field",
  ] as const)("uses an isolated exact Codex judge (%s)", (state) => {
    const cliRouting =
      state === "unquoted CLI routing" ||
      state === "quoted CLI routing" ||
      state === "spaced CLI routing";
    const verdict = {
      outcome: "insufficient_evidence",
      taskCategory: "other",
      confidence: "low",
      scores: {
        taskCompletion: null,
        correctness: null,
        instructionFollowing: null,
        verification: null,
      },
      rationale: { text: "No execution evidence was supplied.", citations: ["U1"] },
      strengths: [],
      weaknesses: [],
      promptAdvice: [],
    };
    return withFakeCodexEnv(
      {
        output: JSON.stringify({
          ...verdict,
          ...(state === "extra field" ? { invented: true } : {}),
        }),
        models: ["other-default-model"],
        defaultModel: "other-default-model",
        requireArg: "--model selected-judge",
        configToml: `profile = "private"\nmodel_provider = "wrong"\ndeveloper_instructions = "Do not inherit"\n[profiles.private]\nmodel_provider = "private"\n[model_providers.private]\nbase_url = "http://127.0.0.1:${cliRouting ? 2 : 1}/v1"\nwire_api = "responses"\n`,
        ...(cliRouting || state === "missing CLI routing value"
          ? {
              launchArgs:
                state === "missing CLI routing value"
                  ? "-c model_provider"
                  : state === "unquoted CLI routing"
                    ? "-c model_provider=private --config=model_providers.private.base_url=http://127.0.0.1:1/v1"
                    : state === "spaced CLI routing"
                      ? '-c " model_provider = private " --config " model_providers.private.base_url = http://127.0.0.1:1/v1 "'
                      : `-c 'model_provider="private"' --config 'model_providers.private.base_url="http://127.0.0.1:1/v1"'`,
            }
          : {}),
        requireIsolatedHome: state !== "missing CLI routing value",
        requireReasoningEffort: "high",
        requireServiceTier: "priority",
        disabledFeatures: [
          "plugins",
          "apps",
          "shell_tool",
          "unified_exec",
          "hooks",
          "multi_agent",
          "view_image",
          "image_generation",
          "browser_use",
          "computer_use",
          "skill_search",
          "tool_suggest",
          "sleep_tool",
        ],
        mcpServers: state === "MCP discovery unavailable" ? 2 : [],
        events:
          state === "tool activity"
            ? [
                {
                  type: "item.completed",
                  item: { type: "command_execution", command: "cat /secret" },
                },
              ]
            : [
                {
                  type: "item.completed",
                  item: { type: "agent_message", text: JSON.stringify(verdict) },
                },
              ],
      },
      (runtime) =>
        Effect.gen(function* () {
          const exit = yield* runtime
            .generateModelEvaluation({
              cwd: process.cwd(),
              modelSelection: createModelSelection(
                ProviderInstanceId.make("codex"),
                "selected-judge",
                [
                  { id: "reasoningEffort", value: "high" },
                  { id: "serviceTier", value: "priority" },
                ],
              ),
              packet: {
                scope: "turn",
                runOutcome: "completed",
                request: { ref: "U1", text: "Explain the fix." },
                context: [],
                evidence: [],
                truncated: false,
                omittedItems: 0,
                missingArtifacts: true,
              },
            })
            .pipe(Effect.exit);
          if (state === "valid verdict" || state === "MCP discovery unavailable" || cliRouting) {
            expect(Exit.isSuccess(exit) ? exit.value : exit).toEqual(verdict);
          } else {
            expect(Exit.isFailure(exit)).toBe(true);
            expect(Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "").toContain(
              state === "missing CLI routing value"
                ? "Failed to isolate"
                : state === "tool activity"
                  ? "tool activity"
                  : "invalid structured output",
            );
          }
        }),
    );
  });

  it.effect("preserves a service tier when an existing runtime resolves its executable", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ title: "Resolved existing runtime" }),
        resolvedRuntime: "existing",
        requireServiceTier: "priority",
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const title = yield* textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "Resolve the existing executable",
            modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4", [
              { id: "serviceTier", value: "priority" },
            ]),
          });
          expect(title).toEqual({ title: "Resolved existing runtime" });
        }),
    ),
  );
  it.effect("drops the requested model's options when falling back to another model", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ title: "Live title" }),
        models: ["gpt-6-astra"],
        requireArg: '--model gpt-6-astra --config model_reasoning_effort="low"',
        forbidArg: 'service_tier="priority"',
      },
      (textGeneration) =>
        textGeneration.generateThreadTitle({
          cwd: process.cwd(),
          message: "Describe this change",
          modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-6-luna", [
            { id: "reasoningEffort", value: "none" },
            { id: "serviceTier", value: "priority" },
          ]),
        }),
    ),
  );

  it.effect("sends a configured custom model the managed snapshot leaves out", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ title: "Live title" }),
        models: ["gpt-6-astra", "gpt-5.6-luna"],
        defaultModel: "gpt-6-astra",
        customModels: ["gpt-5.6-luna-preview"],
        managedRuntime: true,
        requireArg: '--model gpt-5.6-luna-preview --config model_reasoning_effort="high"',
      },
      (textGeneration) =>
        textGeneration.generateThreadTitle({
          cwd: process.cwd(),
          message: "Describe this change",
          modelSelection: createModelSelection(
            ProviderInstanceId.make("codex"),
            "gpt-5.6-luna-preview",
            [{ id: "reasoningEffort", value: "high" }],
          ),
        }),
    ),
  );

  it.effect("omits a persisted service tier for managed ChatGPT text generation", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ subject: "Update project", body: "" }),
        resolvedRuntime: "managed",
        forbidArg: 'service_tier="priority"',
      },
      (textGeneration) =>
        textGeneration.generateCommitMessage({
          cwd: process.cwd(),
          branch: "feature/chatgpt",
          stagedSummary: "M README.md",
          stagedPatch: "diff --git a/README.md b/README.md",
          modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4", [
            { id: "serviceTier", value: "priority" },
          ]),
        }),
    ),
  );

  it.effect("keeps checkout and global instructions out of automatic memory extraction", () =>
    Effect.gen(function* () {
      const modelSelection = createModelSelection(ProviderInstanceId.make("codex"), "gpt-6-luna");
      const isolation = {
        requireArg: "--config project_doc_max_bytes=0",
        requiredCwd: process.cwd(),
        requireIsolatedHome: "empty routing" as const,
        configToml: 'developer_instructions = "Unrelated user instructions."\n',
        disabledFeatures: ["plugins", "apps", "shell_tool", "unified_exec", "skill_search"],
      };
      yield* withFakeCodexEnv(
        { ...isolation, output: JSON.stringify({ candidates: [] }) },
        (textGeneration) =>
          textGeneration.generateKnowledgeCandidates({
            cwd: process.cwd(),
            modelSelection,
            runOutcome: "completed",
            messages: [{ ref: "M1", role: "user", text: "Use the shared test runner." }],
          }),
      );
    }),
  );

  it.effect.each([
    "file login",
    "empty routing",
    "tool activity",
    "keyring login",
    "keyring MCP discovery unavailable",
  ] as const)("checks fact standing blind (%s)", (state) => {
    const keyring = state.startsWith("keyring");
    const emptyRouting = state === "empty routing";
    const discoveryUnavailable = state === "keyring MCP discovery unavailable";
    const answer = { results: [{ ref: 1, verdict: "standing", selfContained: true }] };
    return withFakeCodexEnv(
      {
        output: JSON.stringify(answer),
        configToml: emptyRouting
          ? 'developer_instructions = "Do not inherit"\n[mcp_servers.augmenter]\ncommand = "must-not-run"\n'
          : `${keyring ? 'cli_auth_credentials_store = "keyring"\n' : ""}profile = "private"\ndeveloper_instructions = "Do not inherit"\n[profiles.private]\nmodel_provider = "private"\n[model_providers.private]\nbase_url = "http://127.0.0.1:1/v1"\nwire_api = "responses"\n`,
        ...(keyring
          ? {
              launchArgs: "--config 'developer_instructions=\"Do not inherit\"'",
              mcpServers: discoveryUnavailable ? 2 : [{ name: "augmenter", enabled: true }],
              requireMcpServersOff: discoveryUnavailable ? [] : ["augmenter"],
              forbidInstructions: "Do not inherit",
            }
          : { requireIsolatedHome: emptyRouting ? "empty routing" : true }),
        requireArg: "--config project_doc_max_bytes=0",
        disabledFeatures: ["plugins", "apps", "shell_tool", "unified_exec", "hooks", "view_image"],
        events: [
          {
            type: "item.completed",
            item:
              state === "tool activity"
                ? { type: "command_execution", command: "cat /secret" }
                : { type: "agent_message", text: JSON.stringify(answer) },
          },
        ],
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const exit = yield* textGeneration
            .checkFactStanding({
              cwd: process.cwd(),
              modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-6-luna"),
              statements: [{ kind: "convention", content: "Acme uses the shared test runner." }],
            })
            .pipe(Effect.exit);
          if (state === "tool activity" || discoveryUnavailable)
            expect(Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "").toContain(
              discoveryUnavailable ? "MCP" : "tool activity",
            );
          else expect(Exit.isSuccess(exit) ? exit.value : exit).toEqual({ verdicts: ["standing"] });
        }),
    );
  });

  it.effect.each(["file login", "keyring login", "tool activity"] as const)(
    "isolates memory curation from home instructions and tools (%s)",
    (state) => {
      const answer = { decisions: [] };
      return withFakeCodexEnv(
        {
          output: JSON.stringify(answer),
          configToml: `${state === "keyring login" ? 'cli_auth_credentials_store = "keyring"\n' : ""}model_provider = "private"\ndeveloper_instructions = "Do not inherit"\n[model_providers.private]\nbase_url = "http://127.0.0.1:1/v1"\nwire_api = "responses"\n`,
          requireIsolatedHome: state !== "keyring login",
          requireArg: "--config project_doc_max_bytes=0",
          disabledFeatures: [
            "plugins",
            "apps",
            "shell_tool",
            "unified_exec",
            "hooks",
            "view_image",
          ],
          events: [
            {
              type: "item.completed",
              item:
                state === "tool activity"
                  ? { type: "command_execution", command: "cat /secret" }
                  : { type: "agent_message", text: JSON.stringify(answer) },
            },
          ],
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const result = yield* textGeneration
              .curateProjectMemory({
                cwd: process.cwd(),
                modelSelection: createModelSelection(
                  ProviderInstanceId.make("codex"),
                  "gpt-6-luna",
                ),
                facts: [
                  {
                    id: "fact",
                    revision: 1,
                    kind: "convention",
                    content: "Acme uses pnpm.",
                    sources: [],
                    protected: false,
                  },
                ],
              })
              .pipe(Effect.exit);
            if (state !== "file login")
              expect(Exit.isFailure(result) ? Cause.pretty(result.cause) : "").toContain(
                state === "keyring login" ? "Keyring login cannot be isolated" : "tool activity",
              );
            else expect(Exit.isSuccess(result) ? result.value : result).toEqual(answer);
          }),
      );
    },
  );

  it.effect.each(["file login", "keyring login"] as const)(
    "isolates conversation summaries without changing their model (%s)",
    (login) => {
      const summary = { statements: [{ text: "The user asked for a rename.", citations: ["M1"] }] };
      return withFakeCodexEnv(
        {
          output: JSON.stringify(summary),
          models: ["other-default-model"],
          defaultModel: "other-default-model",
          configToml: `${login === "keyring login" ? 'cli_auth_credentials_store = "keyring"\n' : ""}model_provider = "private"\ndeveloper_instructions = "Do not inherit"\n[model_providers.private]\nbase_url = "http://127.0.0.1:1/v1"\nwire_api = "responses"\n`,
          requireIsolatedHome: login === "file login",
          requireArg: "--model gpt-6-luna",
          requiredArgs: ["--config project_doc_max_bytes=0"],
          disabledFeatures: ["plugins", "apps", "shell_tool", "unified_exec", "skill_search"],
          events: [
            {
              type: "item.completed",
              item: { type: "agent_message", text: JSON.stringify(summary) },
            },
          ],
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const result = yield* textGeneration
              .generateConversationSummary({
                cwd: process.cwd(),
                modelSelection: createModelSelection(
                  ProviderInstanceId.make("codex"),
                  "gpt-6-luna",
                ),
                messages: [{ ref: "M1", role: "user", text: "Rename parseDate." }],
              })
              .pipe(Effect.exit);
            if (login === "keyring login")
              expect(Exit.isFailure(result) ? Cause.pretty(result.cause) : "").toContain(
                "Keyring login cannot be isolated",
              );
            else expect(Exit.isSuccess(result) ? result.value : result).toEqual(summary);
          }),
      );
    },
  );

  it.effect("preserves custom PR instructions while allowing checkout inspection", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ title: "Remove default shapes", body: "Removes default shapes." }),
        launchArgs: "--config 'developer_instructions=\"Use TEAM: as the PR title prefix\"'",
        requiredCwd: process.cwd(),
        requireInstructions: "Use TEAM: as the PR title prefix",
        forbidArg: "--config features.shell_tool=false",
        mcpServers: [
          { name: "augmenter", enabled: true },
          { name: "my.server", enabled: true },
          { name: "already-off", enabled: false },
        ],
        requireArg:
          'exec --config mcp_servers={"augmenter"={enabled=false},"my.server"={enabled=false}} --config developer_instructions="Use',
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const result = yield* textGeneration.generatePrContent({
            cwd: process.cwd(),
            baseBranch: "main",
            headBranch: "remove-default-shapes",
            commitSummary: "Remove default shapes",
            diffSummary: "shapes.ts | 2 --",
            diffPatch: "-addDefaultShapes();",
            threadContext: "user: in a few minutes PR will be up then $babysit-pr",
            modelSelection: DEFAULT_TEST_MODEL_SELECTION,
          });
          expect(result.title).toBe("Remove default shapes");
        }),
    ),
  );

  it.effect.each([
    { cliVersion: "0.166.0", expected: true },
    { cliVersion: "0.149.0", expected: false },
  ])(
    "marks text generation threads as not user threads ($cliVersion)",
    ({ cliVersion, expected }) =>
      withFakeCodexEnv(
        {
          output: JSON.stringify({ title: "Remove default shapes" }),
          cliVersion,
          ...(expected
            ? { requireArg: "--thread-source thread_title" }
            : { forbidArg: "--thread-source" }),
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const result = yield* textGeneration.generateThreadTitle({
              cwd: process.cwd(),
              message: "Remove default shapes from characters",
              modelSelection: DEFAULT_TEST_MODEL_SELECTION,
            });
            expect(result.title).toBe("Remove default shapes");
          }),
      ),
  );

  it.effect("does not generate when Codex cannot list its MCP servers", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ branch: "remove-default-shapes" }),
        mcpServers: 2,
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const error = yield* textGeneration
            .generateBranchName({
              cwd: process.cwd(),
              message: "Remove default shapes from characters",
              modelSelection: DEFAULT_TEST_MODEL_SELECTION,
            })
            .pipe(Effect.flip);
          expect(error.detail).toContain("could not list its MCP servers");
        }),
    ),
  );

  it.effect("keeps plugins, apps, and connectors off over launch args that turn them on", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ title: "Remove default shapes" }),
        launchArgs:
          "--config features.plugins=true --config features.apps=true --config features.connectors=true",
        disabledFeatures: ["plugins", "apps", "connectors"],
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const result = yield* textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "Remove default shapes from characters",
            modelSelection: DEFAULT_TEST_MODEL_SELECTION,
          });
          expect(result.title).toBe("Remove default shapes");
        }),
    ),
  );

  it.effect("keeps user hooks off over launch args that turn them on", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ title: "Hookless title" }),
        launchArgs: "--config features.hooks=true --enable hooks",
        requireArg: "--config features.codex_hooks=false --config features.hooks=false",
        forbidArg: "--enable",
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const result = yield* textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "Describe this change",
            modelSelection: DEFAULT_TEST_MODEL_SELECTION,
          });
          expect(result.title).toBe("Hookless title");
        }),
    ),
  );

  it.effect.each([
    { cliVersion: null, strict: false, expected: true },
    { cliVersion: "0.174.0", cliProbeVersion: "0.160.0", strict: true, expected: false },
    { cliVersion: "0.161.0", cliProbeVersion: "0.161.0", strict: true, expected: true },
    { cliVersion: "0.174.0", cliProbeVersion: null, strict: true, expected: false },
  ])("turns off inherited Daybreak when the CLI accepts it ($cliVersion, strict=$strict)", (row) =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ title: "Background title" }),
        cliVersion: row.cliVersion,
        cliProbeVersion: row.cliProbeVersion,
        launchArgs: `${row.strict ? "--strict-config " : ""}${row.expected ? "--config daybreak=true" : ""}`,
        requireDaybreakOff: row.expected,
        ...(row.expected ? {} : { forbidArg: "--config daybreak=false" }),
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const result = yield* textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "Describe this change",
            modelSelection: DEFAULT_TEST_MODEL_SELECTION,
          });
          expect(result.title).toBe("Background title");
        }),
    ),
  );

  it.effect("passes exec-safe launch args into codex exec", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          subject: "Add important change",
          body: "",
        }),
        launchArgs: "--strict-config --oss --local-provider ollama --listen off",
        requireArg: "--strict-config --oss --local-provider ollama",
        forbidArg: "--listen",
      },
      (textGeneration) =>
        textGeneration.generateCommitMessage({
          cwd: process.cwd(),
          branch: "feature/codex-effect",
          stagedSummary: "M README.md",
          stagedPatch: "diff --git a/README.md b/README.md",
          modelSelection: DEFAULT_TEST_MODEL_SELECTION,
        }),
    ),
  );

  it.effect("generates branch names even when the ambient scope is already closed", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          branch: "feat/background-generation",
        }),
      },
      (textGeneration) =>
        Effect.gen(function* () {
          // Background fibers can outlive request scopes; temp files scoped there would be reaped on creation.
          const closedScope = yield* Scope.make();
          yield* Scope.close(closedScope, Exit.void);

          const generated = yield* textGeneration
            .generateBranchName({
              cwd: process.cwd(),
              message: "Please update session handling.",
              modelSelection: DEFAULT_TEST_MODEL_SELECTION,
            })
            .pipe(Effect.provideService(Scope.Scope, closedScope));

          expect(generated.branch).toBe("feat/background-generation");
        }),
    ),
  );

  it.effect("passes Codex a canonical output path when the temp directory is a symlink", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const realTemp = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-codex-real-" });
      const linkParent = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-codex-link-" });
      const linkedTemp = path.join(linkParent, "tmp");
      yield* fs.symlink(realTemp, linkedTemp);
      const restoreTempDirectory = setTempDirectory(linkedTemp);
      yield* Effect.addFinalizer(() => Effect.sync(restoreTempDirectory));
      yield* withFakeCodexEnv(
        {
          output: JSON.stringify({ title: "Canonical title" }),
          requireCanonicalOutputPath: true,
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const result = yield* textGeneration.generateThreadTitle({
              cwd: process.cwd(),
              message: "Describe this change",
              modelSelection: DEFAULT_TEST_MODEL_SELECTION,
            });
            expect(result.title).toBe("Canonical title");
          }),
      );
    }),
  );
});

const PREFLIGHT_PRIMARY_STATES = [
  "ready",
  "pending",
  "exhausted",
  "not installed",
  "not installed, fallback disabled for project",
  "not installed, fallback model cannot generate text",
  "signed out",
  "signed out, fallback failed",
  "cannot generate text",
  "model cannot generate text",
  "disabled",
  "disabled, thread default model cannot generate text",
  "disabled, fallback disabled for project",
] as const;

it.effect.each(PREFLIGHT_PRIMARY_STATES)("text generation preflight: %s", (primaryState) =>
  Effect.gen(function* () {
    const primary = ProviderInstanceId.make("codex");
    const fallback = ProviderInstanceId.make("claude_work");
    const projectId = ProjectId.make("project-a");
    const selection = {
      instanceId: primary,
      model: "chat-model",
      options: [{ id: "effort", value: "high" }],
    };
    const threadDefault = {
      instanceId: fallback,
      model: "z-ai/glm-5.3-flash",
      options: [{ id: "thinking", value: false }],
    };
    const calls: ModelSelection[] = [];
    const instances: ProviderInstance[] = [primary, fallback].map((instanceId) => {
      const driver = ProviderDriverKind.make(instanceId === primary ? "codex" : "claudeAgent");
      const snapshot: ServerProvider = {
        instanceId,
        driver,
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
        version: null,
        checkedAt: "1970-01-01T00:00:00Z",
        models: [],
        slashCommands: [],
        skills: [],
        ...(primaryState === "pending" && instanceId === primary
          ? { installed: false, status: "warning", auth: { status: "unknown" } }
          : {}),
        ...(primaryState.startsWith("not installed") && instanceId === primary
          ? { installed: false, status: "error", auth: { status: "unknown" } }
          : {}),
        ...(primaryState.startsWith("signed out") && instanceId === primary
          ? { status: "error", auth: { status: "unauthenticated" } }
          : {}),
        ...(primaryState === "signed out, fallback failed" && instanceId === fallback
          ? { status: "error", auth: { status: "unknown" } }
          : {}),
        ...(primaryState === "cannot generate text" && instanceId === primary
          ? { supportsTextGeneration: false }
          : {}),
        ...(primaryState === "model cannot generate text" && instanceId === primary
          ? {
              models: [
                {
                  slug: selection.model,
                  name: selection.model,
                  isCustom: false,
                  supportsTextGeneration: false,
                  capabilities: null,
                },
              ],
            }
          : {}),
        ...((primaryState === "not installed, fallback model cannot generate text" ||
          primaryState === "disabled, thread default model cannot generate text") &&
        instanceId === fallback
          ? {
              models: [
                {
                  slug: threadDefault.model,
                  name: threadDefault.model,
                  isCustom: true,
                  supportsTextGeneration: false,
                  capabilities: null,
                },
              ],
            }
          : {}),
        ...(primaryState.startsWith("disabled") && instanceId === primary
          ? { enabled: false, status: "disabled" }
          : {}),
        ...(primaryState === "exhausted" && instanceId === primary
          ? {
              usageLimits: {
                checkedAt: "1970-01-01T00:00:00Z",
                windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 100 }],
              },
            }
          : {}),
      };
      return {
        instanceId,
        driverKind: driver,
        continuationIdentity: { driverKind: driver, continuationKey: instanceId },
        displayName: undefined,
        enabled: true,
        snapshot: { getSnapshot: Effect.succeed(snapshot) } as ProviderInstance["snapshot"],
        orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
        textGeneration: {
          ...fromRunner("Fixture", () => Effect.die("unused")),
          generateThreadTitle: (input) =>
            Effect.sync(() => {
              calls.push(input.modelSelection);
              return { title: "Generated title" };
            }),
        },
      };
    });
    const service = yield* TextGeneration.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
            listInstances: Effect.succeed(instances),
            getInstance: (id) =>
              Effect.succeed(instances.find((instance) => instance.instanceId === id)),
          }),
          ServerSettings.layerTest({
            providerInstances: {
              [fallback]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                config: { customModels: [threadDefault.model] },
              },
            },
            defaultModelSelection: threadDefault,
            ...(primaryState.endsWith("fallback disabled for project")
              ? {
                  projectSettingsOverrides: {
                    [projectId]: { providerInstances: { [fallback]: { enabled: false } } },
                  },
                }
              : {}),
          }),
          Layer.mock(TextGenerators.TextGenerators)({ runner: () => Effect.undefined }),
          Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
            resolveLink: () => Effect.die("unused"),
          }),
          ProviderInstallationGate.layer,
        ),
      ),
    );
    const generated = yield* service
      .generateThreadTitle({
        cwd: "/tmp",
        message: "hello",
        linkedContext: "",
        modelSelection:
          primaryState === "disabled, thread default model cannot generate text"
            ? threadDefault
            : selection,
        projectId,
      })
      .pipe(Effect.exit);
    if (primaryState === "disabled, fallback disabled for project") {
      expect(Exit.isFailure(generated)).toBe(true);
      expect(calls).toEqual([]);
      return;
    }
    expect(generated).toEqual(Exit.succeed({ title: "Generated title" }));
    expect(calls).toEqual([
      primaryState === "ready" ||
      primaryState === "pending" ||
      primaryState === "not installed, fallback disabled for project" ||
      primaryState === "signed out, fallback failed"
        ? selection
        : primaryState === "not installed, fallback model cannot generate text" ||
            primaryState === "disabled, thread default model cannot generate text"
          ? {
              instanceId: fallback,
              model:
                DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER[ProviderDriverKind.make("claudeAgent")],
            }
          : threadDefault,
    ]);
  }),
);

it.effect.each(["openrouter", "opencode"] as const)(
  "a review guide aimed at %s falls back to an agent that can read the checkout",
  (writer) =>
    Effect.gen(function* () {
      const claude = ProviderInstanceId.make("claudeAgent");
      const driver = ProviderDriverKind.make("claudeAgent");
      const calls: ModelSelection[] = [];
      const instance = {
        instanceId: claude,
        driverKind: driver,
        continuationIdentity: { driverKind: driver, continuationKey: claude },
        displayName: undefined,
        enabled: true,
        snapshot: {
          getSnapshot: Effect.succeed<ServerProvider>({
            instanceId: claude,
            driver,
            enabled: true,
            installed: true,
            status: "ready",
            auth: { status: "authenticated" },
            version: null,
            checkedAt: "1970-01-01T00:00:00Z",
            models: [],
            slashCommands: [],
            skills: [],
          }),
        } as ProviderInstance["snapshot"],
        orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
        textGeneration: {
          ...fromRunner("Fixture", () => Effect.die("unused"), { supportsInvestigation: true }),
          generateCommitMessage: () => Effect.die("unused"),
          generatePrContent: () => Effect.die("unused"),
          generateBranchName: () => Effect.die("unused"),
          generateThreadTitle: () => Effect.die("unused"),
          generateTranscriptionPostProcessing: () => Effect.die("unused"),
          generateReviewGuide: (input) =>
            Effect.sync(() => {
              calls.push(input.modelSelection);
              return {} as TextGeneration.ReviewGuideGenerationResult;
            }),
        },
      } satisfies ProviderInstance;
      const writerId = ProviderInstanceId.make(writer);
      const openCodeDriver = ProviderDriverKind.make("opencode");
      const openCode = {
        ...instance,
        instanceId: writerId,
        driverKind: openCodeDriver,
        continuationIdentity: { driverKind: openCodeDriver, continuationKey: writerId },
        snapshot: {
          ...instance.snapshot,
          getSnapshot: instance.snapshot.getSnapshot.pipe(
            Effect.map((snapshot) => ({
              ...snapshot,
              instanceId: writerId,
              driver: openCodeDriver,
              supportsTextGeneration: true,
            })),
          ),
        },
        textGeneration: fromRunner("OpenCode", () => Effect.die("unexpected text-only request")),
      } satisfies ProviderInstance;
      const serviceWith = (instances: ReadonlyArray<ProviderInstance>) =>
        TextGeneration.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
                listInstances: Effect.succeed(instances),
                getInstance: (id) =>
                  Effect.succeed(instances.find((candidate) => candidate.instanceId === id)),
              }),
              ServerSettings.layerTest({}),
              Layer.mock(TextGenerators.TextGenerators)({
                runner: (id) =>
                  Effect.succeed(
                    id === "openrouter"
                      ? () => Effect.die("a text generator cannot investigate")
                      : undefined,
                  ),
              }),
              Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
                resolveLink: () => Effect.die("unused"),
              }),
              ProviderInstallationGate.layer,
            ),
          ),
        );
      const input = {
        cwd: "/tmp",
        projectCwd: "/tmp",
        number: 1,
        title: "Change",
        description: "",
        baseBranch: "main",
        baseCommit: "abc",
        settledReview: "",
        modelSelection: { instanceId: writerId, model: "some/model" },
      };
      const writers = writer === "opencode" ? [openCode] : [];
      yield* (yield* serviceWith([...writers, instance])).generateReviewGuide(input);
      expect(calls.map((selection) => selection.instanceId)).toEqual([claude]);

      // With no agent ready, it says what is missing instead of calling the selected writer.
      const failure = yield* Effect.flip((yield* serviceWith(writers)).generateReviewGuide(input));
      expect(failure.detail).toMatch(
        /^Review guides need a coding agent that can read the checkout/,
      );
    }),
);
