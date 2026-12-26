import type { McpAppId } from "@t3tools/client-runtime/bot-apps";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { useNavigate } from "@tanstack/react-router";

export interface BotsSearch {
  /** The app whose setup is open. */
  readonly app?: McpAppId | "other" | undefined;
  /** The environment shown; without it, the one Sharing & access picks. */
  readonly machine?: EnvironmentId | undefined;
}

export function readBotsSearch(search: object): BotsSearch {
  const { app, machine } = search as Record<string, unknown>;
  return {
    ...(typeof app === "string" ? { app: app as McpAppId } : {}),
    ...(typeof machine === "string" ? { machine: machine as EnvironmentId } : {}),
  };
}

/** Opens the Bots page. A feature's route is not in the router's own types. */
export const openBots = (navigate: ReturnType<typeof useNavigate>, search: BotsSearch = {}) =>
  navigate({ to: "/bots", search } as never);
