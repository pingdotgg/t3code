import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { SocietyEngine, ThreadInjection } from "@t3tools/society/core";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

/**
 * The society's service tag inside T3 Code's server. Kept in its own leaf module so
 * `ProviderSessionManager` can look up the society without importing `ThreadLaunchService` or
 * `ThreadManagementService` back through `societyRuntime.ts`.
 */
export interface SocietyRuntimeShape {
  readonly engine: SocietyEngine;
  /** The society instructions and MCP server for a thread, or null when it is not a society agent. */
  readonly getThreadInjection: (threadId: ThreadId) => Effect.Effect<ThreadInjection | null>;
  /** The port the HTTP server actually bound, for when config asked for an ephemeral `0`. */
  readonly setBoundPort: (port: number) => void;
}

export class SocietyRuntime extends Context.Service<SocietyRuntime, SocietyRuntimeShape>()(
  "t3/society/societyService/SocietyRuntime",
) {}
