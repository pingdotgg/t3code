import { describe, expect, it } from "vite-plus/test";

import { AuthSettingsWriteScope } from "./auth.ts";
import { clientRpcRequiredScopes } from "./clientRpcPermissions.ts";
import { WS_METHODS } from "./rpc.ts";

describe("client RPC permissions", () => {
  it("guards server settings updates with the settings write scope", () => {
    expect(clientRpcRequiredScopes(WS_METHODS.serverUpdateSettings, undefined)).toEqual([
      AuthSettingsWriteScope,
    ]);
  });
});
