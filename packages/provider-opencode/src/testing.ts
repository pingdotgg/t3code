export {
  OPENCODE_DEFAULT_INSTANCE_ID,
  OPENCODE_PROVIDER,
  OPENCODE_SDK_PROTOCOL,
} from "./server/adapter.ts";
import * as Effect from "effect/Effect";
import { mcpNameRun, numberedMcpServerNames } from "./server/v2/adapter.ts";

export { OPENCODE_2_STILL_STOPPING, t3McpServerName } from "./server/v2/adapter.ts";
/** The names a server T3 started gives the thread with this number in its directory. */
export const openCode2McpServerNames = (number: number) =>
  numberedMcpServerNames(Effect.runSync(mcpNameRun), number);
