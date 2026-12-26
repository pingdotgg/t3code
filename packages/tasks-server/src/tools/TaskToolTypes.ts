import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";

/**
 * A task tool as the MCP server lists it. These replace the V1 fork's dynamic
 * tool API: upstream v2 gives every provider the core MCP server, so the task
 * tools register there instead of as per-provider dynamic tools.
 */
export interface TaskToolSpec {
  readonly type: "function";
  readonly name: string;
  readonly description: string;
  /** Missing classification fails closed and is treated as a write. */
  readonly mutation?: "read" | "write";
  readonly inputSchema: Record<string, unknown>;
}

export interface TaskToolInvocationContext {
  readonly source: "provider" | "mcp" | "unknown";
  /** Authoritative resolved safety policy. Missing runtime context defaults to deny. */
  readonly mutationPolicy: "allow" | "deny";
  readonly threadId?: ThreadId;
  /** The calling v2 run; V1 called this the turn. */
  readonly turnId?: RunId;
  readonly providerInstanceId?: ProviderInstanceId;
  readonly modelSelection?: ModelSelection;
  readonly runtimeMode?: RuntimeMode;
  readonly interactionMode?: ProviderInteractionMode;
  /**
   * The calling thread has an active run of the provider that called, as core
   * requires before a thread acts on other threads. Tools that start or
   * continue a run refuse a caller that is not live.
   */
  readonly live?: boolean;
}

export interface TaskToolCallResult {
  readonly isError: boolean;
  readonly text: string;
}
