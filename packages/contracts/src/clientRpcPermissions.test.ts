import { describe, expect, it } from "vite-plus/test";

import { AuthAccessWriteScope, AuthProvidersManageScope, AuthSettingsWriteScope } from "./auth.ts";
import { clientRpcRequiredScopes } from "./clientRpcPermissions.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import { WS_METHODS } from "./rpc.ts";

const providerInstanceMutation = {
  operation: "remove" as const,
  instanceId: ProviderInstanceId.make("codex_work"),
};

describe("client RPC permissions", () => {
  it("derives server settings update scopes from the payload", () => {
    expect(clientRpcRequiredScopes(WS_METHODS.serverUpdateSettings, undefined)).toEqual([
      AuthSettingsWriteScope,
    ]);
    expect(
      clientRpcRequiredScopes(WS_METHODS.serverUpdateSettings, {
        patch: { autoUpdateProviders: true },
      }),
    ).toEqual([AuthProvidersManageScope]);
    expect(
      clientRpcRequiredScopes(WS_METHODS.serverUpdateSettings, {
        patch: { requireConnectDeviceApproval: true },
      }),
    ).toEqual([AuthAccessWriteScope]);
    expect(
      clientRpcRequiredScopes(WS_METHODS.serverUpdateSettings, {
        patch: {},
        providerInstanceMutation,
      }),
    ).toEqual([AuthProvidersManageScope]);
    expect(
      clientRpcRequiredScopes(WS_METHODS.serverUpdateSettings, {
        patch: { defaultAutoPull: true },
        providerInstanceMutation,
      }),
    ).toEqual([AuthSettingsWriteScope, AuthProvidersManageScope]);
  });
});
