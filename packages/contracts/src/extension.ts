import { extensionContracts } from "@t3tools/extension/contracts";
import {
  extensionContractProblems,
  extensionRpcPrefix,
  type ExtensionAccess,
} from "@t3tools/extension-api";
import * as RpcGroup from "effect/rpc/RpcGroup";

import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type AuthEnvironmentScope,
} from "./auth.ts";

/**
 * The build-time extension's contracts, or null when this build has none. Invalid contracts throw
 * here, at import, so a broken extension fails the build's first test rather than a user's session.
 */
export const BUILD_EXTENSION = (() => {
  if (extensionContracts === null) return null;
  const problems = extensionContractProblems(extensionContracts);
  if (problems.length > 0) {
    throw new Error(`The build's extension is invalid: ${problems.join("; ")}.`);
  }
  return extensionContracts;
})();

/** The extension's RPCs; empty without one. Merged into `WsRpcGroup` at runtime only. */
export const ExtensionRpcGroup = BUILD_EXTENSION?.rpcs ?? RpcGroup.make();

const scopeFor = (access: ExtensionAccess): AuthEnvironmentScope =>
  access === "write" ? AuthOrchestrationOperateScope : AuthOrchestrationReadScope;

/** The scope each extension RPC needs, by tag. */
export const EXTENSION_RPC_SCOPES: Readonly<Record<string, AuthEnvironmentScope>> =
  BUILD_EXTENSION === null
    ? {}
    : Object.fromEntries(
        Object.entries(BUILD_EXTENSION.access as Record<string, ExtensionAccess>).map(
          ([tag, access]) => [tag, scopeFor(access)],
        ),
      );

/** Whether `method` is one of this build's extension RPCs. */
export const isExtensionRpcMethod = (method: string) =>
  BUILD_EXTENSION !== null &&
  method.startsWith(extensionRpcPrefix(BUILD_EXTENSION.id)) &&
  Object.hasOwn(EXTENSION_RPC_SCOPES, method);

/**
 * Adds the extension's RPCs to a group without changing its static type: the built-in group is
 * already near TypeScript's instantiation limit, and an extension's types are checked in its own
 * build. Callers reach extension RPCs through the extension helpers, never by static tag.
 */
export const withExtensionRpcs = <G extends RpcGroup.Any>(group: G): G =>
  BUILD_EXTENSION === null
    ? group
    : ((group as unknown as RpcGroup.RpcGroup<never>).merge(ExtensionRpcGroup) as unknown as G);
