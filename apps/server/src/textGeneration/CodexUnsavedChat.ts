import type { CodexSettings } from "@t3tools/contracts/settings";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import { withCodexAppServerClient } from "../provider/CodexProvider.ts";
import { makeUnsavedChatTurns, unsavedChatError } from "./UnsavedChatTurns.ts";

/** Everything Codex could act with, or read more than it was given. */
export const CODEX_TOOL_FEATURES = [
  "apps",
  "browser_use",
  "codex_hooks",
  "computer_use",
  "connectors",
  "goals",
  "hooks",
  "image_generation",
  "memories",
  "multi_agent",
  "plugins",
  "shell_tool",
  "tool_suggest",
  "unified_exec",
  "view_image",
];

const mcpServerNames = (config: { readonly [key: string]: unknown }): ReadonlyArray<string> => {
  const servers = config["mcp_servers"];
  return typeof servers === "object" && servers !== null ? Object.keys(servers) : [];
};

/** One Codex app-server with an ephemeral thread, kept running between turns. */
export const makeCodexUnsavedChat = Effect.fn("makeCodexUnsavedChat")(function* (
  settings: CodexSettings,
  environment: NodeJS.ProcessEnv,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { providerStatusCacheDir } = yield* ServerConfig.ServerConfig;

  const open: NonNullable<ProviderInstance["openUnsavedChat"]> = Effect.fn("CodexUnsavedChat.open")(
    function* ({ modelSelection, instructions }) {
      const cwd = path.join(providerStatusCacheDir, "codex-unsaved-chat");
      yield* fs
        .makeDirectory(cwd, { recursive: true })
        .pipe(Effect.mapError(unsavedChatError("Could not create Codex's folder.")));
      const { client } = yield* withCodexAppServerClient({
        binaryPath: settings.binaryPath,
        homePath: settings.homePath,
        launchArgs: settings.launchArgs,
        cwd,
        environment,
      }).pipe(Effect.mapError(unsavedChatError("Codex did not start.")));
      const { config } = yield* client
        .request("config/read", { cwd })
        .pipe(Effect.mapError(unsavedChatError("Could not read Codex's settings.")));
      const { thread } = yield* client
        .request("thread/start", {
          ephemeral: true,
          cwd,
          model: modelSelection.model,
          baseInstructions: instructions,
          sandbox: "read-only",
          approvalPolicy: "never",
          config: {
            web_search: "disabled",
            features: Object.fromEntries(CODEX_TOOL_FEATURES.map((name) => [name, false])),
            // Codex merges this table into the user's own, so each server is named.
            mcp_servers: Object.fromEntries(
              mcpServerNames(config).map((name) => [name, { enabled: false }]),
            ),
          },
        })
        .pipe(Effect.mapError(unsavedChatError("Codex could not start a conversation.")));
      if (!thread.ephemeral || (thread.path ?? null) !== null) {
        return yield* unsavedChatError("This Codex version saves the conversation.")();
      }

      const turnId = yield* Ref.make("");
      const said = yield* Ref.make("");
      const turns = yield* makeUnsavedChatTurns({
        start: Effect.fnUntraced(function* (text) {
          yield* Ref.set(said, "");
          const { turn } = yield* client
            .request("turn/start", {
              threadId: thread.id,
              effort: "low",
              input: [{ type: "text", text }],
            })
            .pipe(Effect.mapError(unsavedChatError("Codex did not take the question.")));
          yield* Ref.set(turnId, turn.id);
        }),
        interrupt: Ref.get(turnId).pipe(
          Effect.flatMap((id) =>
            client.request("turn/interrupt", { threadId: thread.id, turnId: id }),
          ),
          Effect.ignore,
        ),
      });
      yield* client.handleServerNotification("item/completed", ({ item }) =>
        item.type === "agentMessage" ? Ref.set(said, item.text) : Effect.void,
      );
      yield* client.handleServerNotification("turn/completed", ({ turn }) =>
        Effect.flatMap(Ref.get(said), (text) =>
          turns.ended(
            turn.status === "completed"
              ? Effect.succeed(text)
              : Effect.fail(unsavedChatError(turn.error?.message ?? `Codex: ${turn.status}`)()),
          ),
        ),
      );
      yield* client.awaitTermination.pipe(
        Effect.mapError(unsavedChatError("Codex stopped.")),
        Effect.catch(turns.stopped),
        Effect.forkScoped,
      );
      return { ask: turns.ask };
    },
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
  );
  return open;
});
