import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { ProviderInstanceId, ProviderSessionId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ClaudeAdapterV2 from "../../../../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { hookDecision } from "../../../claudeConfinement.testkit.ts";
import type { ProviderFake } from "../conformance.testkit.ts";
import { claude } from "./claude.ts";

const Runner = ClaudeAdapterV2.ClaudeAgentSdkQueryRunner;

export const captureClaudeOptions = (
  { thread, cwd, model, environment }: Parameters<ProviderFake["open"]>[0],
  toolLookup = true,
  request?: {
    readonly message: SDKUserMessage;
    readonly occupiedId?: string;
  },
) =>
  Effect.gen(function* () {
    const original = ClaudeAdapterV2.makeClaudeQueryOptions({
      modelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model,
      },
      nativeThreadId: "native",
      resume: false,
      cwd,
      attachmentsDir: "/attachments",
      environment,
      ...(toolLookup
        ? { mcpServers: { "t3-code": { type: "http", url: "http://127.0.0.1:3773/kin/mcp" } } }
        : {}),
    });
    const opened: Array<ClaudeAdapterV2.ClaudeAgentSdkQueryOpenInput> = [];
    const offered: SDKUserMessage[] = [];
    const base = Layer.succeed(
      Runner,
      Runner.of({
        allocateSessionId: Effect.succeed("session"),
        open: Effect.fn("test.claudeOpen")(function* (input) {
          opened.push(input);
          if (request === undefined) return yield* Effect.die("no Claude process in the fake");
          if (
            request.occupiedId !== undefined &&
            input.options.sessionId === request.occupiedId &&
            input.options.resume !== undefined
          )
            return yield* new ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerError({
              method: "initialize",
              cause: { _tag: "ClaudeQueryStartupExitError", cause: "Session ID already in use" },
            });
          const dead = Effect.die("unused SDK method");
          return {
            offer: (message, queued) =>
              Effect.sync(() => {
                offered.push(message);
                queued?.();
              }),
            messages: Stream.empty,
            setModel: () => dead,
            applyFlagSettings: () => dead,
            setPermissionMode: () => dead,
            renameSession: () => dead,
            stopTask: () => dead,
            backgroundTasks: () => dead,
            mcpServerStatus: dead,
            readMcpResource: () => dead,
            mcpAuthenticate: () => dead,
            mcpSubmitOAuthCallbackUrl: () => dead,
            reconnectMcpServer: () => dead,
            callMcpTool: () => dead,
            listPermissionRules: dead,
            interrupt: dead,
            close: Effect.void,
          };
        }),
        forkSession: () => Effect.die("unused"),
        subagentLaunchToolUseId: () => Effect.die("unused"),
        subagentModel: () => Effect.succeed(null),
        assertComplete: Effect.void,
      }),
    );
    yield* Effect.gen(function* () {
      yield* (yield* Runner)
        .open({
          threadId: ThreadId.make(thread),
          providerSessionId: ProviderSessionId.make("session"),
          options: original,
        })
        .pipe(
          Effect.tap((query) =>
            request === undefined ? Effect.void : query.offer(request.message),
          ),
          Effect.exit,
        );
    }).pipe(Effect.provide(claude.install(base)), Effect.orDie);
    const input = opened.at(-1);
    if (input === undefined) return yield* Effect.die("Claude did not open");
    return {
      original,
      options: input.options,
      leadingCacheBlock: input.leadingCacheBlock,
      opened,
      offered,
    };
  });

/** Claude's session is one options object; the fake records what Kin hands the SDK. */
export const claudeFake: ProviderFake = {
  driver: claude.driver,
  // The second predates tool_reference blocks: Claude Code lists every tool for it itself.
  models: ["claude-opus-5-5", "claude-3-5-haiku"],
  open: (input) =>
    Effect.gen(function* () {
      const { original, options, leadingCacheBlock } = yield* captureClaudeOptions(input);
      const { environment } = input;
      const settings = typeof options.settings === "object" ? options.settings : undefined;
      // A preset (or no list) is Claude Code's whole tool set, ToolSearch with it.
      const listed = Array.isArray(options.tools) ? options.tools : undefined;
      const searchable =
        options.env?.ENABLE_TOOL_SEARCH === "true" &&
        (listed === undefined || listed.includes("ToolSearch"));
      const servers = Object.values(options.mcpServers ?? {});
      const prompt = options.systemPrompt;
      return {
        changed: options !== original,
        instructions:
          leadingCacheBlock?.text ??
          (typeof prompt === "object" && !Array.isArray(prompt) && prompt.type === "custom"
            ? String(prompt.prompt)
            : undefined),
        kinToolsMounted: servers.length > 0,
        // Claude Code holds back every other MCP tool only while ToolSearch is on, and turns that
        // off itself for a model without it.
        holdsBack: searchable,
        deferredFindable: searchable,
        personalConfig: !(
          options.settingSources?.length === 0 &&
          options.strictMcpConfig === true &&
          settings?.autoMemoryEnabled === false
        ),
        builtins:
          listed === undefined ||
          listed.some((tool) => tool !== "ToolSearch" && tool !== "WebSearch"),
        webSearch: listed === undefined || listed.includes("WebSearch"),
        shell:
          options.env === undefined
            ? undefined
            : {
                path: options.env.PATH,
                agentName: options.env.KIN_AGENT_NAME,
                variables: Object.keys(environment).filter(
                  (name) => options.env?.[name] !== undefined,
                ),
              },
        askShell: Effect.promise(() => hookDecision(options, "Bash", { command: "gh pr list" })),
        askRead: Effect.promise(() => hookDecision(options, "Read", { file_path: "notes.md" })),
      };
    }),
};
