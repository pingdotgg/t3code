import { McpServerName, type ResolvedMcpServer, type ServerSettings } from "@t3tools/contracts";
import {
  resolveSelfInvocation,
  selfInvocationArgs,
  type SelfInvocation,
} from "@t3tools/shared/nodeRuntime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { MEITUAN_SSO_MCP_CLI_COMMAND } from "./meituanSsoMcpConstants.ts";

export const MEITUAN_SSO_MCP_SERVER_NAME = McpServerName.make(MEITUAN_SSO_MCP_CLI_COMMAND);

export const resolveOptionalSelfInvocation = Effect.gen(function* () {
  const pathOption = yield* Effect.serviceOption(Path.Path);
  return Option.isSome(pathOption)
    ? yield* resolveSelfInvocation().pipe(Effect.provideService(Path.Path, pathOption.value))
    : undefined;
});

export function resolveBuiltInMeituanMcpServers(
  settings: Pick<ServerSettings, "meituanIntegrationEnabled">,
  selfInvocation: SelfInvocation | undefined,
): ReadonlyArray<ResolvedMcpServer> {
  if (settings.meituanIntegrationEnabled !== true || selfInvocation === undefined) return [];
  return [
    {
      name: MEITUAN_SSO_MCP_SERVER_NAME,
      transport: {
        type: "stdio",
        command: selfInvocation.command,
        args: [...selfInvocationArgs(selfInvocation, [MEITUAN_SSO_MCP_CLI_COMMAND])],
        env: [{ name: "ELECTRON_RUN_AS_NODE", value: "1", sensitive: false }],
      },
    },
  ];
}
