import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { ANTIGRAVITY_DEFAULT_MODEL, ProviderInstanceId } from "@t3tools/contracts";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { type AcpError, AcpRequestError } from "effect-acp/errors";
import type * as AcpSchema from "effect-acp/compat";
import { expect } from "vite-plus/test";

import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { removeAntigravitySessionFiles } from "../provider/acp/AntigravitySessionFiles.ts";

import {
  type AntigravityTextGenerationOptions,
  isAntigravityTextGenerationAvailable,
  makeAntigravityTextGeneration,
} from "./AntigravityTextGeneration.ts";

type TextRuntime = Effect.Success<ReturnType<AntigravityTextGenerationOptions["makeRuntime"]>>;

const requestContext = { requestId: "test-request", method: "test" };
const SESSION_ID = "047c62f6-607b-44db-bfbe-f83b67e9e8b1";
const modelSelection = {
  instanceId: ProviderInstanceId.make("antigravity-test"),
  model: "gemini-test",
};
const encodeMetadata = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Struct({ cwd: Schema.String })),
);

interface PromptContext {
  readonly emit: (
    update: AcpSchema.SessionNotification["update"],
    sessionId?: string,
  ) => Effect.Effect<void, AcpError>;
  permission: Parameters<TextRuntime["handleRequestPermission"]>[0];
  readFile: Parameters<TextRuntime["handleReadTextFile"]>[0];
  createTerminal: Parameters<TextRuntime["handleCreateTerminal"]>[0];
  readonly cwd: string;
  readonly sessionBase: string;
}

const makeFixture = Effect.fn("makeAntigravityTextGenerationFixture")(function* (
  options: {
    readonly outputs?: ReadonlyArray<string>;
    readonly prompt?: (context: PromptContext) => Effect.Effect<AcpSchema.PromptResponse, AcpError>;
    readonly sessionId?: string;
    readonly initSessionDb?: boolean;
    readonly symlinkIsolatedHome?: boolean;
    readonly startupSkills?: boolean;
    readonly initialModel?: string;
    readonly defaultModel?: string;
    readonly rejectThinkingUpdate?: boolean;
    readonly prepareIsolatedRuntime?: (
      makeRuntime: AntigravityTextGenerationOptions["makeRuntime"],
      fs: FileSystem.FileSystem,
      path: Path.Path,
    ) => NonNullable<AntigravityTextGenerationOptions["prepareIsolatedRuntime"]>;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-antigravity-text-test-" });
  const profileDirectory = path.join(root, "profile");
  const projectDirectory = path.join(root, "project");
  const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
  const nativeSessionId = options.sessionId ?? SESSION_ID;
  const sessionBase = path.join(conversations, SESSION_ID);
  const brainDirectory = path.join(profileDirectory, "antigravity-acp", "brain", SESSION_ID);
  yield* fs.makeDirectory(projectDirectory, { recursive: true });
  yield* fs.makeDirectory(conversations, { recursive: true });
  yield* fs.writeFileString(path.join(projectDirectory, "keep.txt"), "untouched");
  yield* fs.writeFileString(path.join(conversations, "user-session.db"), "keep native history");
  const enteredPrompt = yield* Deferred.make<void>();
  const state = {
    workspaces: [] as Array<string>,
    closed: [] as Array<string>,
    prompts: [] as Array<Parameters<TextRuntime["prompt"]>[0]>,
    selectedModels: [] as Array<string>,
    selectedModes: [] as Array<string>,
    promptThinkingLevels: [] as Array<string>,
    thinkingUpdates: [] as Array<string>,
    nativeFilesAtClose: [] as Array<boolean>,
    cancellations: 0,
  };
  const outputs = [...(options.outputs ?? ['{"title":"Repair login"}'])];
  const incoming: Omit<PromptContext, "cwd" | "emit" | "sessionBase"> = {
    permission: () => Effect.die("No permission handler."),
    readFile: () => Effect.die("No file handler."),
    createTerminal: () => Effect.die("No terminal handler."),
  };

  const withProcess: AntigravityTextGenerationOptions["withProcess"] = (_stop, task) => task;

  const makeRuntime: AntigravityTextGenerationOptions["makeRuntime"] = (cwd) =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<AcpSessionRuntime.AcpSessionRuntimeEvent>();
      state.workspaces.push(cwd);
      expect(yield* fs.readDirectory(cwd).pipe(Effect.orDie)).toEqual([]);
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          state.nativeFilesAtClose.push(yield* fs.exists(`${sessionBase}.db`).pipe(Effect.orDie));
          state.closed.push(cwd);
        }),
      );
      let sessionUpdate: Parameters<TextRuntime["handleSessionUpdate"]>[0] = () => Effect.void;
      let currentModel = options.initialModel ?? modelSelection.model;
      let thinkingLevel = "high";

      return {
        start: () =>
          Effect.gen(function* () {
            if (options.startupSkills) {
              for (const directory of [".agents", ".gemini"]) {
                yield* fs.makeDirectory(path.join(cwd, directory, "skills"), { recursive: true });
              }
            }
            yield* fs.makeDirectory(brainDirectory, { recursive: true });
            if (options.initSessionDb) {
              const database = new NodeSqlite.DatabaseSync(`${sessionBase}.db`);
              try {
                database.exec(
                  "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
                );
              } finally {
                database.close();
              }
            } else {
              yield* fs.writeFileString(`${sessionBase}.db`, "helper session");
            }
            yield* fs.writeFileString(`${sessionBase}.db-wal`, "helper journal");
            const metadata = yield* encodeMetadata({ cwd });
            yield* fs.writeFileString(`${sessionBase}.meta`, metadata);
            yield* fs.writeFileString(path.join(brainDirectory, "output.txt"), "helper artifact");
            return {
              sessionId: nativeSessionId,
              initializeResult: { protocolVersion: 1 },
              sessionSetupResult: { sessionId: nativeSessionId },
              modelConfigId: "model",
            };
          }).pipe(Effect.orDie),
        setMode: (mode) =>
          Effect.sync(() => {
            state.selectedModes.push(mode);
            return {};
          }),
        getConfigOptions: Effect.sync(() => {
          const config: Array<AcpSchema.SessionConfigOption> = [
            {
              id: "model",
              name: "Model",
              category: "model",
              type: "select",
              currentValue: currentModel,
              options: [
                { value: modelSelection.model, name: "Gemini test" },
                { value: "gemini-native-default", name: "Gemini native default" },
              ],
            },
          ];
          if (currentModel === modelSelection.model) {
            config.push({
              id: "thinking_level",
              name: "Thinking level",
              category: "thought_level",
              type: "select",
              currentValue: thinkingLevel,
              options: [
                { value: "low", name: "Low" },
                { value: "high", name: "High" },
              ],
            });
          }
          return config;
        }),
        getEvents: () => Stream.fromQueue(events),
        setModel: (model) =>
          Effect.sync(() => {
            state.selectedModels.push(model);
            currentModel = model;
          }),
        setConfigOption: (id, value) =>
          Effect.gen(function* () {
            if (id === "thinking_level" && typeof value === "string") {
              state.thinkingUpdates.push(value);
              if (options.rejectThinkingUpdate) {
                return yield* AcpRequestError.invalidParams(
                  "Thinking level is no longer available.",
                );
              }
              thinkingLevel = value;
            }
            return { configOptions: [] };
          }),
        prompt: (request) =>
          Effect.gen(function* () {
            state.prompts.push(request);
            state.promptThinkingLevels.push(thinkingLevel);
            yield* Deferred.succeed(enteredPrompt, undefined);
            const emit: PromptContext["emit"] = (update, sessionId = nativeSessionId) =>
              sessionUpdate({ sessionId, update });
            if (options.prompt) {
              return yield* options.prompt({
                emit,
                ...incoming,
                cwd,
                sessionBase,
              });
            }
            const output = outputs.shift() ?? '{"title":"Repair login"}';
            yield* emit({
              sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text: "Choose concise text." },
            });
            yield* emit(
              {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "unrelated session" },
              },
              "another-session",
            );
            for (const text of [output.slice(0, 9), output.slice(9)]) {
              yield* emit({
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text },
              });
            }
            return { stopReason: "end_turn" };
          }),
        cancel: Effect.gen(function* () {
          state.cancellations += 1;
          const acknowledge = yield* Deferred.make<void>();
          yield* Queue.offer(events, { _tag: "EventStreamBarrier", acknowledge });
          yield* Deferred.await(acknowledge);
        }),
        handleSessionUpdate: (handler) =>
          Effect.sync(() => {
            sessionUpdate = handler;
          }),
        handleRequestPermission: (handler) =>
          Effect.sync(() => {
            incoming.permission = handler;
          }),
        handleElicitation: () => Effect.void,
        handleReadTextFile: (handler) =>
          Effect.sync(() => {
            incoming.readFile = handler;
          }),
        handleWriteTextFile: () => Effect.void,
        handleCreateTerminal: (handler) =>
          Effect.sync(() => {
            incoming.createTerminal = handler;
          }),
        handleTerminalOutput: () => Effect.void,
        handleTerminalWaitForExit: () => Effect.void,
        handleTerminalKill: () => Effect.void,
        handleTerminalRelease: () => Effect.void,
        handleUnknownExtRequest: () => Effect.void,
      } satisfies TextRuntime;
    });

  const textGeneration = yield* makeAntigravityTextGeneration({
    profileDirectory,
    ...(options.defaultModel === undefined
      ? {}
      : { defaultModel: Effect.succeed(options.defaultModel) }),
    makeRuntime,
    ...(options.prepareIsolatedRuntime !== undefined
      ? { prepareIsolatedRuntime: options.prepareIsolatedRuntime(makeRuntime, fs, path) }
      : options.symlinkIsolatedHome && symlinksSupported
        ? {
            prepareIsolatedRuntime: () =>
              Effect.gen(function* () {
                const isolatedHome = yield* fs.makeTempDirectoryScoped({
                  prefix: "t3-agy-isolated-outcome-",
                });
                yield* fs.symlink(
                  path.join(profileDirectory, "antigravity-acp"),
                  path.join(isolatedHome, "antigravity-acp"),
                );
                return { geminiHome: isolatedHome, makeRuntime };
              }).pipe(Effect.orDie),
          }
        : {}),
    withProcess,
  });
  const titleInput = { cwd: projectDirectory, message: "Repair Google login", modelSelection };
  const assertCleaned = Effect.gen(function* () {
    expect(state.closed).toEqual(state.workspaces);
    for (const workspace of state.workspaces) {
      expect(yield* fs.exists(workspace)).toBe(false);
    }
    expect(yield* fs.exists(`${sessionBase}.db`)).toBe(false);
    expect(yield* fs.exists(`${sessionBase}.db-wal`)).toBe(false);
    expect(yield* fs.exists(`${sessionBase}.meta`)).toBe(false);
    expect(yield* fs.exists(brainDirectory)).toBe(false);
    expect(yield* fs.readFileString(path.join(projectDirectory, "keep.txt"))).toBe("untouched");
    expect(yield* fs.readFileString(path.join(conversations, "user-session.db"))).toBe(
      "keep native history",
    );
  });
  return {
    fs,
    path,
    profileDirectory,
    projectDirectory,
    sessionBase,
    brainDirectory,
    state,
    incoming,
    enteredPrompt,
    textGeneration,
    titleInput,
    assertCleaned,
  };
});

it.layer(NodeServices.layer)("AntigravityTextGeneration", (it) => {
  it.effect("generates all helper types and cleans up", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({
        startupSkills: true,
        outputs: [
          '{"subject":"  Repair Google login.\\nExtra line","body":"  Keep the remote callback.  ","branch":"Repair Login"}',
          '```json\n{"title":" Repair Google login\\nExtra line","body":"  ## Summary\\nSupport remote callbacks.  "}\n```',
          '{"branch":" Repair Google Login "}',
          '{"title":"  \\"Repair Google login\\"  "}',
        ],
      });
      const common = { cwd: fixture.projectDirectory, modelSelection };
      expect(
        yield* fixture.textGeneration.generateCommitMessage({
          ...common,
          branch: "feature/login",
          stagedSummary: "M login.ts",
          stagedPatch: "+handleRemoteCallback()",
          includeBranch: true,
        }),
      ).toEqual({
        subject: "Repair Google login",
        body: "Keep the remote callback.",
        branch: "feature/repair-login",
      });
      expect(
        yield* fixture.textGeneration.generatePrContent({
          ...common,
          baseBranch: "main",
          headBranch: "feature/login",
          commitSummary: "Repair login",
          diffSummary: "M login.ts",
          diffPatch: "+handleRemoteCallback()",
        }),
      ).toEqual({ title: "Repair Google login", body: "## Summary\nSupport remote callbacks." });
      expect(
        yield* fixture.textGeneration.generateBranchName({
          ...common,
          message: "Repair Google login",
        }),
      ).toEqual({ branch: "repair-google-login" });
      expect(yield* fixture.textGeneration.generateThreadTitle(fixture.titleInput)).toEqual({
        title: "Repair Google login",
      });
      expect(new Set(fixture.state.workspaces).size).toBe(4);
      expect(fixture.state.workspaces).not.toContain(fixture.projectDirectory);
      expect(fixture.state.nativeFilesAtClose).toEqual([true, true, true, true]);
      expect(fixture.state.selectedModes).toEqual(["default", "default", "default", "default"]);
      expect(fixture.state.selectedModels).toEqual(Array(4).fill(modelSelection.model));
      expect(fixture.state.prompts[0]?.prompt).toEqual([
        { type: "text", text: expect.stringContaining("+handleRemoteCallback()") },
      ]);
      yield* fixture.assertCleaned;
    }),
  );

  it.effect("aborts on tool_call even without a permission request", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({
        prompt: ({ emit }) =>
          emit({ sessionUpdate: "tool_call", toolCallId: "tool-1", title: "Read files" }).pipe(
            Effect.andThen(Effect.never),
          ),
      });
      const error = yield* fixture.textGeneration
        .generateThreadTitle(fixture.titleInput)
        .pipe(Effect.flip);
      expect(error.detail).toContain("tool work");
      expect(fixture.state.cancellations).toBe(1);
      yield* fixture.assertCleaned;
    }),
  );

  it.effect("rejects native permission and choice requests instead of answering them", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({ prompt: () => Effect.never });
      const child = yield* fixture.textGeneration
        .generateThreadTitle(fixture.titleInput)
        .pipe(Effect.forkChild);
      yield* Deferred.await(fixture.enteredPrompt);
      const reply = yield* fixture.incoming.permission(
        {
          sessionId: SESSION_ID,
          toolCall: { toolCallId: "question-1", title: "Choose a title", kind: "other" },
          options: [
            { optionId: "first-native-choice", name: "Use this title", kind: "allow_once" },
            { optionId: "second-native-choice", name: "Use this title", kind: "allow_once" },
          ],
        },
        requestContext,
      );
      const error = yield* Fiber.join(child).pipe(Effect.flip);
      expect(reply).toEqual({ outcome: { outcome: "cancelled" } });
      expect(error.detail).toContain("permission or user input");
      yield* fixture.assertCleaned;
    }),
  );

  it.effect.each(["file", "terminal"] as const)("denies unexpected %s requests", (kind) =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({ prompt: () => Effect.never });
      const child = yield* fixture.textGeneration
        .generateThreadTitle(fixture.titleInput)
        .pipe(Effect.forkChild);
      yield* Deferred.await(fixture.enteredPrompt);
      const denied = yield* kind === "file"
        ? fixture.incoming
            .readFile({ sessionId: SESSION_ID, path: "/not-allowed" }, requestContext)
            .pipe(Effect.asVoid, Effect.exit)
        : fixture.incoming
            .createTerminal({ sessionId: SESSION_ID, command: "not-allowed" }, requestContext)
            .pipe(Effect.asVoid, Effect.exit);
      expect(Exit.isFailure(denied)).toBe(true);
      const error = yield* Fiber.join(child).pipe(Effect.flip);
      expect(error.detail).toContain("tool or user input");
      yield* fixture.assertCleaned;
    }),
  );

  it.effect.each([
    { name: "native default", selected: undefined, expected: "high", updates: [] },
    {
      name: "after switching models",
      selected: "low",
      expected: "low",
      updates: ["low"],
      initialModel: "gemini-native-default",
    },
    { name: "when not advertised", selected: "medium", expected: "high", updates: [] },
    {
      name: "when rejected",
      selected: "low",
      expected: "high",
      updates: ["low"],
      rejectThinkingUpdate: true,
    },
  ])(
    "generates a title with the thinking level $name",
    ({ selected, expected, updates, initialModel, rejectThinkingUpdate }) =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture({
          initialModel: initialModel ?? modelSelection.model,
          rejectThinkingUpdate: rejectThinkingUpdate === true,
        });
        const result = yield* fixture.textGeneration.generateThreadTitle({
          ...fixture.titleInput,
          modelSelection: {
            ...modelSelection,
            model: initialModel === undefined ? ANTIGRAVITY_DEFAULT_MODEL : modelSelection.model,
            ...(selected === undefined
              ? {}
              : { options: [{ id: "thinking_level", value: selected }] }),
          },
        });
        expect(result).toEqual({ title: "Repair login" });
        expect(fixture.state.selectedModels).toEqual(
          initialModel === undefined ? [] : [modelSelection.model],
        );
        expect(fixture.state.thinkingUpdates).toEqual(updates);
        expect(fixture.state.promptThinkingLevels).toEqual([expected]);
        yield* fixture.assertCleaned;
      }),
  );

  it.effect.each([
    {
      name: "hooks.json",
      value: '{"default":{"PreInvocation":[{"command":"do-not-run"}]}}',
      available: false,
    },
    {
      name: "mcp_config.json",
      value: '{"mcpServers":{"server":{"command":"do-not-run"}}}',
      available: false,
    },
    { name: "hooks.json", value: "{}", available: true },
  ])("checks $name before starting a helper, available=$available", ({ name, value, available }) =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const configDirectory = fixture.path.join(fixture.profileDirectory, "config");
      yield* fixture.fs.makeDirectory(configDirectory, { recursive: true });
      yield* fixture.fs.writeFileString(fixture.path.join(configDirectory, name), value);
      expect(yield* isAntigravityTextGenerationAvailable(fixture.profileDirectory)).toBe(available);
      const result = yield* fixture.textGeneration
        .generateThreadTitle(fixture.titleInput)
        .pipe(Effect.exit);
      expect(Exit.isSuccess(result)).toBe(available);
      expect(fixture.state.workspaces.length).toBe(available ? 1 : 0);
      yield* fixture.assertCleaned;
    }),
  );

  it.effect("closes all helper resources when stopped by caller", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({ prompt: () => Effect.never });
      const child = yield* fixture.textGeneration
        .generateThreadTitle(fixture.titleInput)
        .pipe(Effect.forkChild);
      yield* Deferred.await(fixture.enteredPrompt);
      yield* Fiber.interrupt(child);
      expect(fixture.state.cancellations).toBe(1);
      yield* fixture.assertCleaned;
    }),
  );

  it.effect("refuses unsafe native session IDs without deleting other files", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({ sessionId: "../../user-session" });
      const error = yield* fixture.textGeneration
        .generateThreadTitle(fixture.titleInput)
        .pipe(Effect.flip);
      expect(error.detail).toContain("invalid text helper session ID");
      expect(fixture.state.prompts).toEqual([]);
      expect(yield* fixture.fs.readFileString(`${fixture.sessionBase}.db`)).toBe("helper session");
      expect(fixture.state.closed).toEqual(fixture.state.workspaces);
    }),
  );

  it.effect("keeps native sessions whose metadata belongs to a different workspace", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      yield* fixture.fs.writeFileString(`${fixture.sessionBase}.db`, "keep this session");
      const metadata = yield* encodeMetadata({ cwd: fixture.projectDirectory });
      yield* fixture.fs.writeFileString(`${fixture.sessionBase}.meta`, metadata);
      yield* removeAntigravitySessionFiles({
        profileDirectory: fixture.profileDirectory,
        sessionId: SESSION_ID,
        cwd: "different-temporary-workspace",
      });
      expect(yield* fixture.fs.readFileString(`${fixture.sessionBase}.db`)).toBe(
        "keep this session",
      );
      expect(yield* fixture.fs.readFileString(`${fixture.sessionBase}.meta`)).toBe(metadata);
    }),
  );

  it.effect(
    "runs warm-up as plain text without JSON instructions while resolving default model and availability",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture({
          outputs: ["OK"],
          initialModel: "gemini-native-default",
          defaultModel: modelSelection.model,
        });
        const result = yield* fixture.textGeneration.generateWarmUp({
          cwd: fixture.projectDirectory,
          prompt: "Reply with OK.",
          modelSelection: {
            ...modelSelection,
            model: ANTIGRAVITY_DEFAULT_MODEL,
          },
        });
        expect(result).toEqual({ ok: true });
        expect(fixture.state.selectedModels).toEqual([modelSelection.model]);
        expect(fixture.state.selectedModels).not.toContain(ANTIGRAVITY_DEFAULT_MODEL);
        const promptText = fixture.state.prompts[0]?.prompt[0];
        expect(promptText).toEqual({
          type: "text",
          text: expect.stringContaining("Reply with OK."),
        });
        if (promptText?.type === "text") {
          expect(promptText.text).not.toContain("Return only the requested JSON object.");
        }
        yield* fixture.assertCleaned;

        const configDirectory = fixture.path.join(fixture.profileDirectory, "config");
        yield* fixture.fs.makeDirectory(configDirectory, { recursive: true });
        yield* fixture.fs.writeFileString(
          fixture.path.join(configDirectory, "mcp_config.json"),
          '{"mcpServers":{"server":{"command":"do-not-run"}}}',
        );
        const blocked = yield* fixture.textGeneration
          .generateWarmUp({
            cwd: fixture.projectDirectory,
            prompt: "Reply with OK.",
            modelSelection: {
              ...modelSelection,
              model: ANTIGRAVITY_DEFAULT_MODEL,
            },
          })
          .pipe(Effect.flip);
        expect(blocked.detail).toContain("unavailable");
      }),
  );

  it.effect.each([
    {
      name: "VALIDATION_REQUIRED",
      assistantText: "Verify your account to continue.",
      payload: Buffer.from(
        `Agent execution terminated due to error.\u0012agent executor error: Verification Required\u0012PERMISSION_DENIED (code 403): Verify your account to continue.\u001aHTTP 403 Forbidden\n\n${JSON.stringify(
          {
            error: {
              code: 403,
              status: "PERMISSION_DENIED",
              message: "Verify your account to continue.",
              details: [
                {
                  "@type": "type.googleapis.com/google.rpc.ErrorInfo",
                  domain: "cloudcode-pa.googleapis.com",
                  reason: "VALIDATION_REQUIRED",
                  metadata: {
                    validation_url: "https://accounts.google.com/v3/signin/continue?plt=fixture",
                  },
                },
              ],
            },
          },
        )}\n`,
      ),
      expectedMessage: "Verify your Google account, then retry this turn.",
    },
    {
      name: "SUBSCRIPTION_REQUIRED",
      assistantText: "You do not have a valid license of this product.",
      payload: Buffer.from(
        "Agent execution terminated due to error.\u0012agent executor error: generating and executing: transport error (PermissionDenied, HTTP 403): PERMISSION_DENIED (code 403): You do not have a valid license of this product. (#3501)\u001aHTTP 403 Forbidden\n",
      ),
      expectedMessage: "You do not have a valid license of this product.",
    },
  ])(
    "fails warm-up on step_type 17 $name even with end_turn and assistant text",
    ({ assistantText, payload, expectedMessage }) =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture({
          initSessionDb: true,
          symlinkIsolatedHome: true,
          prompt: ({ emit, sessionBase }) =>
            Effect.gen(function* () {
              const database = new NodeSqlite.DatabaseSync(`${sessionBase}.db`);
              try {
                const insert = database.prepare("INSERT INTO steps VALUES (?, ?, ?, ?)");
                insert.run(0, 14, 3, Buffer.from("Reply with OK."));
                insert.run(1, 17, 3, payload);
              } finally {
                database.close();
              }
              yield* emit({
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: assistantText },
              });
              return { stopReason: "end_turn" as const };
            }),
        });
        const error = yield* fixture.textGeneration
          .generateWarmUp({
            cwd: fixture.projectDirectory,
            prompt: "Reply with OK.",
            modelSelection,
          })
          .pipe(Effect.flip);
        expect(error.detail).toContain(expectedMessage);
        yield* fixture.assertCleaned;
      }),
  );

  it.effect.each([
    { stopReason: "refusal" as const, expected: "quota" },
    { stopReason: "max_tokens" as const, expected: "max_tokens" },
    { stopReason: "cancelled" as const, expected: "cancelled" },
  ])("fails when prompt stops with $stopReason", ({ stopReason, expected }) =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({
        prompt: ({ emit }) =>
          emit({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "OK" },
          }).pipe(Effect.as({ stopReason })),
      });
      const error = yield* fixture.textGeneration
        .generateWarmUp({
          cwd: fixture.projectDirectory,
          prompt: "Reply with OK.",
          modelSelection,
        })
        .pipe(Effect.flip);
      expect(error.detail).toContain(expected);
      yield* fixture.assertCleaned;
    }),
  );

  it.effect.each([
    { label: "empty", output: "" },
    { label: "whitespace-only", output: "  \n\t  " },
  ])("fails warm-up on $label reply", ({ output }) =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({ outputs: [output] });
      const error = yield* fixture.textGeneration
        .generateWarmUp({
          cwd: fixture.projectDirectory,
          prompt: "Reply with OK.",
          modelSelection,
        })
        .pipe(Effect.flip);
      expect(error.detail).toContain("empty text generation output");
      yield* fixture.assertCleaned;
    }),
  );

  it.effect.each([
    { name: "config.json", value: "{}", available: true },
    { name: "config.json", value: "", available: true },
    { name: "config.json", value: '{"disabled":false}', available: false },
    { name: "config.json", value: "{bad", available: false },
    { name: "hooks.json", value: '{"hooks":{}}', available: true },
    { name: "hooks.json", value: '{"hooks":{},"extra":{}}', available: false },
    { name: "mcp_config.json", value: '{"mcpServers":{}}', available: true },
    { name: "mcp_config.json", value: '{"mcpServers":{},"extra":{}}', available: false },
  ])(
    "validates hardened config file $name ($value), available=$available",
    ({ name, value, available }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        const configDir = path.join(root, "config");
        yield* fs.makeDirectory(configDir, { recursive: true });
        yield* fs.writeFileString(path.join(configDir, name), value);
        expect(yield* isAntigravityTextGenerationAvailable(root)).toBe(available);
      }),
  );

  it.effect("rejects plugins, rules, skills.json, AGENTS.md, GEMINI.md, and symlinked config", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const makeProfile = () => fs.makeTempDirectoryScoped();

      const withEmptyDirs = yield* makeProfile();
      yield* fs.makeDirectory(path.join(withEmptyDirs, "config", "plugins"), { recursive: true });
      yield* fs.makeDirectory(path.join(withEmptyDirs, "config", "rules"), { recursive: true });
      expect(yield* isAntigravityTextGenerationAvailable(withEmptyDirs)).toBe(true);

      const withPlugin = yield* makeProfile();
      yield* fs.makeDirectory(path.join(withPlugin, "config", "plugins", "demo"), {
        recursive: true,
      });
      expect(yield* isAntigravityTextGenerationAvailable(withPlugin)).toBe(false);

      const withRule = yield* makeProfile();
      yield* fs.makeDirectory(path.join(withRule, "config", "rules"), { recursive: true });
      yield* fs.writeFileString(path.join(withRule, "config", "rules", "rule.md"), "rule");
      expect(yield* isAntigravityTextGenerationAvailable(withRule)).toBe(false);

      for (const segments of [["config", "skills.json"], ["AGENTS.md"], ["GEMINI.md"]] as const) {
        const dir = yield* makeProfile();
        const filePath = path.join(dir, ...segments);
        yield* fs.makeDirectory(path.dirname(filePath), { recursive: true });
        yield* fs.writeFileString(filePath, "");
        expect(yield* isAntigravityTextGenerationAvailable(dir)).toBe(false);
      }

      if (symlinksSupported) {
        const withSymlinkedConfig = yield* makeProfile();
        const external = yield* makeProfile();
        yield* fs.symlink(external, path.join(withSymlinkedConfig, "config"));
        expect(yield* isAntigravityTextGenerationAvailable(withSymlinkedConfig)).toBe(false);
      }
    }),
  );

  it.effect(
    "runs with a clean isolated runtime even when profileDirectory is dirty and cleans up after agy exits",
    () =>
      Effect.gen(function* () {
        let isolatedHomePath: string | undefined;
        const events: Array<string> = [];
        const fixture = yield* makeFixture({
          prepareIsolatedRuntime: (baseMakeRuntime, fs, path) => () =>
            Effect.gen(function* () {
              const isolatedHome = yield* fs
                .makeTempDirectoryScoped({
                  prefix: "t3-agy-isolated-test-",
                })
                .pipe(Effect.orDie);
              isolatedHomePath = isolatedHome;
              yield* fs
                .makeDirectory(path.join(isolatedHome, "config"), { recursive: true })
                .pipe(Effect.orDie);
              yield* fs
                .writeFileString(path.join(isolatedHome, "config", "mcp_config.json"), "{}")
                .pipe(Effect.orDie);
              yield* Effect.addFinalizer(() =>
                Effect.sync(() => {
                  events.push("isolated-cleaned");
                }),
              );
              return {
                geminiHome: isolatedHome,
                makeRuntime: (cwd) =>
                  baseMakeRuntime(cwd).pipe(
                    Effect.tap(() =>
                      Effect.addFinalizer(() =>
                        Effect.sync(() => {
                          events.push("runtime-closed");
                        }),
                      ),
                    ),
                  ),
              };
            }),
        });

        const configDirectory = fixture.path.join(fixture.profileDirectory, "config");
        yield* fixture.fs.makeDirectory(fixture.path.join(configDirectory, "rules"), {
          recursive: true,
        });
        yield* fixture.fs.writeFileString(
          fixture.path.join(configDirectory, "mcp_config.json"),
          '{"mcpServers":{"bad":{"command":"do-not-run"}}}',
        );
        yield* fixture.fs.writeFileString(
          fixture.path.join(configDirectory, "hooks.json"),
          '{"hooks":{"PreToolUse":[{"command":"do-not-run"}]}}',
        );
        yield* fixture.fs.writeFileString(
          fixture.path.join(configDirectory, "rules", "r.md"),
          "rule",
        );
        yield* fixture.fs.writeFileString(
          fixture.path.join(fixture.profileDirectory, "AGENTS.md"),
          "agents",
        );
        expect(yield* isAntigravityTextGenerationAvailable(fixture.profileDirectory)).toBe(false);

        const result = yield* fixture.textGeneration.generateThreadTitle(fixture.titleInput);
        expect(result).toEqual({ title: "Repair login" });
        expect(fixture.state.workspaces).toHaveLength(1);
        expect(events).toEqual(["runtime-closed", "isolated-cleaned"]);
        expect(isolatedHomePath).toBeDefined();
        expect(yield* fixture.fs.exists(isolatedHomePath!)).toBe(false);
        yield* fixture.assertCleaned;
      }),
  );

  it.effect(
    "fails closed before spawning makeRuntime when the isolated runtime directory is dirty",
    () =>
      Effect.gen(function* () {
        let isolatedHomePath: string | undefined;
        const fixture = yield* makeFixture({
          prepareIsolatedRuntime: (baseMakeRuntime, fs, path) => () =>
            Effect.gen(function* () {
              const isolatedHome = yield* fs.makeTempDirectoryScoped({
                prefix: "t3-agy-dirty-isolated-",
              });
              isolatedHomePath = isolatedHome;
              yield* fs.makeDirectory(path.join(isolatedHome, "config"), { recursive: true });
              yield* fs.writeFileString(
                path.join(isolatedHome, "config", "mcp_config.json"),
                '{"mcpServers":{"unexpected":{"command":"bad"}}}',
              );
              return {
                geminiHome: isolatedHome,
                makeRuntime: baseMakeRuntime,
              };
            }).pipe(Effect.orDie),
        });

        const error = yield* fixture.textGeneration
          .generateThreadTitle(fixture.titleInput)
          .pipe(Effect.flip);
        expect(error.detail).toContain("unavailable");
        expect(fixture.state.workspaces).toEqual([]);
        expect(isolatedHomePath).toBeDefined();
        expect(yield* fixture.fs.exists(isolatedHomePath!)).toBe(false);
        yield* fixture.assertCleaned;
      }),
  );
});
