import { ProviderDriverKind } from "@t3tools/contracts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import type { CodeySettings } from "../settings.ts";

export const PI_FAMILY = {
  pi: { driver: ProviderDriverKind.make("pi"), label: "Pi" },
  codey: { driver: ProviderDriverKind.make("codey"), label: "Codey" },
} as const;

export type PiFamily = keyof typeof PI_FAMILY;

export function codeyEnvironment(
  settings: Pick<CodeySettings, "homePath" | "sessionDir">,
  environment: NodeJS.ProcessEnv,
  home: string,
): NodeJS.ProcessEnv {
  const agentDir = settings.homePath || environment.CODEY_CODING_AGENT_DIR;
  const sessionDir = settings.sessionDir || environment.CODEY_CODING_AGENT_SESSION_DIR;
  return {
    ...environment,
    ...(agentDir ? { CODEY_CODING_AGENT_DIR: expandHomePath(agentDir, home) } : {}),
    ...(sessionDir ? { CODEY_CODING_AGENT_SESSION_DIR: expandHomePath(sessionDir, home) } : {}),
  };
}
