import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import * as ClaudeAdapterV2 from "./ClaudeAdapterV2.ts";

export const contextUsageUnsupported = Effect.fail(
  new ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerError({
    method: "getContextUsage",
    cause: new Error("Unsupported control request subtype"),
  }),
);

export const stubClaudeQuerySession = (
  overrides: Partial<ClaudeAdapterV2.ClaudeAgentSdkQuerySession> = {},
): ClaudeAdapterV2.ClaudeAgentSdkQuerySession => ({
  messages: Stream.never,
  offer: () => Effect.void,
  setModel: () => Effect.void,
  applyFlagSettings: () => Effect.void,
  setPermissionMode: () => Effect.void,
  renameSession: () => Effect.void,
  backgroundTasks: () => Effect.succeed(false),
  mcpServerStatus: Effect.succeed([]),
  readMcpResource: () => Effect.die("unexpected MCP resource read"),
  callMcpTool: () => Effect.die("unexpected MCP tool call"),
  mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
  mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
  reconnectMcpServer: () => Effect.die("unexpected MCP reconnect"),
  listPermissionRules: Effect.die("unexpected permission rules read"),
  getContextUsage: contextUsageUnsupported,
  stopTask: () => Effect.void,
  interrupt: Effect.void,
  close: Effect.void,
  ...overrides,
});

export const stubClaudeQueryRunner = (
  overrides: Partial<ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerShape> = {},
): ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerShape => ({
  allocateSessionId: Effect.succeed("native-thread-claude-stub"),
  open: () => Effect.succeed(stubClaudeQuerySession()),
  forkSession: () => Effect.die("unused"),
  subagentLaunchToolUseId: () => Effect.succeed(null),
  subagentModel: () => Effect.succeed(null),
  assertComplete: Effect.void,
  ...overrides,
});
