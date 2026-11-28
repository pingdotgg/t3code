/** Fork MCP toolkits. Kept out of `layerTools`, whose tool budget AgentContextBudget.test.ts measures. */
import * as Layer from "effect/Layer";

import type { toolkitRegistration } from "../McpHttpServer.ts";
import * as OrchestratorMcpService from "../OrchestratorMcpService.ts";
import * as BoardHandlers from "../toolkits/board/handlers.ts";
import { BoardToolkit } from "../toolkits/board/tools.ts";
import * as ClaudeMcpHandlers from "../toolkits/claudeMcp/handlers.ts";
import { ClaudeMcpToolkit } from "../toolkits/claudeMcp/tools.ts";

/** McpHttpServer passes its registration helper in; importing it here would be a load-time cycle. */
export const makeForkToolkitRegistrations = (register: typeof toolkitRegistration) =>
  Layer.mergeAll(
    // board_dispatch starts workers through OrchestratorMcpService.
    register(BoardToolkit, BoardHandlers.layer).pipe(Layer.provide(OrchestratorMcpService.layer)),
    register(ClaudeMcpToolkit, ClaudeMcpHandlers.layer),
  );
