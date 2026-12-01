import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as LabServantHandlers from "./handlers.ts";
import { LabServantToolkit } from "./tools.ts";

const INSTRUCTIONS = [
  "Manages isolated LabServant environments (`labservant.<city>`): each has its own checkout, site, application database and test database.",
  "Inspect first with `status`, `environment_show` and `environment_health`: check the branch, uncommitted changes, client and pending migrations before acting.",
  "Jobs run in the background. Follow them with `job_wait`; only status `done` is success. Read a failed job with `job` and `output: true` before retrying.",
  "Keep to one application database and one test database per environment, and leave other checkouts and the original client databases untouched.",
  "Removing an environment, resetting its test database, switching its client and data-discarding artisan or composer commands need the full environment name in `confirm` and the user's approval for each call.",
].join("\n");

/** The `labservant` MCP server: its own tool list at `/mcp/labservant`, behind T3's MCP auth. */
export const layer = McpHttpServer.layerSeparateMcpTransport({
  name: "labservant",
  path: "/mcp/labservant",
  instructions: INSTRUCTIONS,
  registrations: McpHttpServer.toolkitRegistration(LabServantToolkit, LabServantHandlers.layer),
});
