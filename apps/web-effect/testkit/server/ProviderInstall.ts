import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { type ProviderInstallState } from "@t3tools/contracts/providerSetup";
import { type ServerProvider } from "@t3tools/contracts/server";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { answer, subscription } from "@t3tools/client-runtime/testkit/Wire";

import type { ServerContext } from "./Context.ts";

/** What installing an agent puts on this server. */
export interface ProviderInstallOptions {
  /** The version an install leaves installed; 1.0.0 unless set. */
  readonly version?: string;
}

/**
 * Agent installs as the server's installer runs them, finished at once: the agent is installed and
 * signed out, which its providers push says, and its subscribers see the install succeed.
 */
export const install = (ctx: ServerContext, options: ProviderInstallOptions = {}) => {
  const { host } = ctx;
  const version = options.version ?? "1.0.0";
  const states = new Map<string, ProviderInstallState>();
  const providerOf = (instanceId: string) =>
    host.serverConfig.providers.find((provider) => provider.instanceId === instanceId);
  const idle = (
    instanceId: string,
    provider: ServerProvider | undefined,
  ): ProviderInstallState => ({
    driver: provider?.driver ?? ProviderDriverKind.make(instanceId),
    operationId: null,
    phase: "idle",
    downloadedBytes: 0,
    totalBytes: null,
    version: null,
    installedVersion: provider?.version ?? null,
    canRemove: false,
    message: null,
  });
  const stream = subscription(host, WS_METHODS.providerInstallSubscribe, ({ instanceId }) => [
    states.get(instanceId) ?? idle(instanceId, providerOf(instanceId)),
  ]);
  let operations = 0;
  const starts = answer(host, WS_METHODS.providerInstallStart, ({ instanceId }) => {
    const state: ProviderInstallState = {
      ...idle(instanceId, providerOf(instanceId)),
      operationId: `install-${ctx.idPrefix}-${++operations}`,
      phase: "succeeded",
      version,
      installedVersion: version,
    };
    states.set(instanceId, state);
    const providers = host.serverConfig.providers.map((provider) =>
      provider.instanceId === instanceId
        ? {
            ...provider,
            installed: true,
            version,
            status: "error" as const,
            auth: { status: "unauthenticated" as const },
          }
        : provider,
    );
    host.serverConfig = { ...host.serverConfig, providers };
    host.pushServerConfig({ version: 1, type: "providerStatuses", payload: { providers } });
    stream.push([state], (payload) => payload.instanceId === instanceId);
    return state;
  });
  return { starts };
};

export type FakeProviderInstall = ReturnType<typeof install>;
