import { describe, expect, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { installedExtension } from "@t3tools/contracts/extension";
import { clientRpcRequiredScopes } from "@t3tools/contracts/clientRpcPermissions";
import { WsRpcGroup } from "@t3tools/contracts/rpc";

import { requiredScopeForRpcMethod } from "../auth/RpcAuthorization.ts";

const extensionTags = () => [...WsRpcGroup.requests.keys()].filter((tag) => tag.startsWith("ext."));

// CI builds without TRUCODE_EXTENSION_DIR; run this file again with it set to
// packages/extension-api/fixtures/example to check the other half.
describe.runIf(installedExtension() === null)("a build without an extension", () => {
  it("adds no RPCs and authorizes none", () => {
    expect(extensionTags()).toEqual([]);
    expect(() => requiredScopeForRpcMethod("ext.example.ping")).toThrow(/no declared/u);
  });
});

describe.runIf(installedExtension()?.id === "example")("a build with the example extension", () => {
  it("merges its RPCs into the socket's group with their declared access", () => {
    expect(extensionTags().toSorted()).toEqual(["ext.example.ping", "ext.example.rename"]);
    expect(requiredScopeForRpcMethod("ext.example.ping")).toBe(AuthOrchestrationReadScope);
    expect(requiredScopeForRpcMethod("ext.example.rename")).toBe(AuthOrchestrationOperateScope);
    expect(clientRpcRequiredScopes("ext.example.rename", { name: "x" })).toEqual([
      AuthOrchestrationOperateScope,
    ]);
    expect(clientRpcRequiredScopes("ext.example.ping", { name: "x" })).toEqual([]);
  });
});
