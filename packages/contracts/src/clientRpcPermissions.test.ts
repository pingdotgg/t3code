import { describe, expect, it } from "@effect/vitest";

import { AuthEnvironmentMaintainScope } from "./auth.ts";
import { clientRpcRequiredScopes } from "./clientRpcPermissions.ts";
import { WS_METHODS } from "./rpc.ts";

describe("clientRpcRequiredScopes", () => {
  it("guards installing a prepared desktop update like the update that prepared it", () => {
    for (const method of [
      WS_METHODS.serverUpdateServer,
      WS_METHODS.serverUpdateServerWithProgress,
      WS_METHODS.serverCommitDesktopUpdate,
    ]) {
      expect(clientRpcRequiredScopes(method, { requestId: "prepared-1" })).toEqual([
        AuthEnvironmentMaintainScope,
      ]);
    }
  });
});
