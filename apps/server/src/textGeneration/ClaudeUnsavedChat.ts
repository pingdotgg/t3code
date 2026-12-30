import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { ClaudeSettings } from "@t3tools/contracts/settings";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import {
  type ClaudeModelCatalog,
  resolveClaudeCatalogApiModelId,
  resolveClaudeModelSlug,
  scopeClaudeModelCatalog,
} from "../provider/ClaudeModelCatalog.ts";
import { resolveClaudeSdkExecutablePath } from "../provider/Drivers/ClaudeExecutable.ts";
import {
  hasClaudeManagedMcpConfig,
  makeClaudeEnvironment,
} from "../provider/Drivers/ClaudeHome.ts";
import {
  readClaudeLaunchArgSettings,
  readClaudeUserSettings,
} from "../provider/Drivers/ClaudeSkills.ts";
import { isolatedClaudeSettings } from "./ClaudeTextGeneration.ts";
import { makeUnsavedChatTurns, unsavedChatError } from "./UnsavedChatTurns.ts";

const encodeSettings = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

/** One Claude Code process with session persistence off, kept running between turns. */
export const makeClaudeUnsavedChat = Effect.fn("makeClaudeUnsavedChat")(function* (
  settings: ClaudeSettings,
  environment: NodeJS.ProcessEnv,
  modelCatalog: Effect.Effect<ClaudeModelCatalog>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { providerStatusCacheDir } = yield* ServerConfig.ServerConfig;
  const env = yield* makeClaudeEnvironment(settings, environment);
  const executable = yield* resolveClaudeSdkExecutablePath(settings.binaryPath || "claude", env);

  const open: NonNullable<ProviderInstance["openUnsavedChat"]> = Effect.fn(
    "ClaudeUnsavedChat.open",
  )(
    function* ({ modelSelection, instructions }) {
      const cwd = path.join(providerStatusCacheDir, "claude-unsaved-chat");
      yield* fs
        .makeDirectory(cwd, { recursive: true })
        .pipe(Effect.mapError(unsavedChatError("Could not create Claude's folder.")));
      const catalog = scopeClaudeModelCatalog(yield* modelCatalog, settings.customModels);
      const model = resolveClaudeCatalogApiModelId(catalog, {
        ...modelSelection,
        model: resolveClaudeModelSlug(catalog, modelSelection.model),
      });
      const launchArgSettings = yield* readClaudeLaunchArgSettings({
        settings,
        cwd,
        fileSystem: fs,
        path,
      }).pipe(Effect.mapError(unsavedChatError("Could not read Claude's launch arguments.")));
      const userSettings = yield* readClaudeUserSettings(settings, cwd, env);
      // They can hold credentials; a file keeps them out of the process list.
      const settingsFile = yield* fs
        .makeTempFileScoped({ prefix: "t3code-claude-settings-", suffix: ".json" })
        .pipe(
          Effect.tap((file) =>
            Effect.flatMap(
              encodeSettings({
                ...isolatedClaudeSettings(userSettings, launchArgSettings),
                disableAllHooks: true,
              }),
              (contents) => fs.writeFileString(file, contents),
            ),
          ),
          Effect.mapError(unsavedChatError("Could not write Claude's settings.")),
        );
      const managedMcpConfig = yield* hasClaudeManagedMcpConfig();
      const { query } = yield* Effect.tryPromise({
        try: () => import("@anthropic-ai/claude-agent-sdk"),
        catch: unsavedChatError("Could not load the Claude Agent SDK."),
      });

      const prompts = yield* Queue.unbounded<SDKUserMessage>();
      const abortController = yield* Effect.acquireRelease(
        Effect.sync(() => new AbortController()),
        (controller) => Effect.sync(() => controller.abort()),
      );
      const claude = query({
        prompt: Stream.toAsyncIterable(Stream.fromQueue(prompts)),
        options: {
          persistSession: false,
          pathToClaudeCodeExecutable: executable,
          abortController,
          cwd,
          env: {
            ...env,
            ENABLE_CLAUDEAI_MCP_SERVERS: "false",
            // The user's advisor would read the conversation too, and takes ten seconds or more.
            CLAUDE_CODE_DISABLE_ADVISOR_TOOL: "1",
            CLAUDE_CODE_AUTO_CONNECT_IDE: "0",
            CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: "1",
          },
          model,
          systemPrompt: instructions,
          effort: "low",
          thinking: { type: "disabled" },
          tools: [],
          mcpServers: {},
          ...(managedMcpConfig ? {} : { strictMcpConfig: true }),
          settingSources: [],
          settings: settingsFile,
          permissionMode: "dontAsk",
          stderr: () => {},
        },
      });

      const turns = yield* makeUnsavedChatTurns({
        start: (text) =>
          Queue.offer(prompts, {
            type: "user",
            parent_tool_use_id: null,
            message: { role: "user", content: text },
          }).pipe(Effect.asVoid),
        interrupt: Effect.promise(() => claude.interrupt().catch(() => {})),
      });
      yield* Stream.fromAsyncIterable(claude, unsavedChatError("Claude stopped.")).pipe(
        Stream.runForEach((message) =>
          message.type !== "result"
            ? Effect.void
            : turns.ended(
                message.subtype !== "success"
                  ? Effect.fail(unsavedChatError(`Claude: ${message.subtype}`)())
                  : message.is_error
                    ? Effect.fail(unsavedChatError(message.result)())
                    : Effect.succeed(message.result),
              ),
        ),
        Effect.andThen(Effect.fail(unsavedChatError("Claude stopped.")())),
        Effect.catch(turns.stopped),
        Effect.forkScoped,
      );
      return { ask: turns.ask };
    },
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
  );
  return open;
});
