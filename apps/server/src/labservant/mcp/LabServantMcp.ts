import * as Layer from "effect/Layer";

/**
 * The `labservant` MCP server at `/mcp/labservant`, built from `LabServantToolkit`
 * (./tools.ts). T6 hosts it; until sessions receive it (v0.1.14), agents use
 * `t3 labservant … --json`.
 */
export const layer = Layer.empty;
