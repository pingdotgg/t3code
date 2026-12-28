import { RpcScopeAuthorization } from "@t3tools/contracts/rpc";
import { isExtensionRpcMethod, lateExtensionRpcGroup } from "@t3tools/contracts/extension";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcSchema from "effect/rpc/RpcSchema";

import { WsRpcClientGroup } from "./clientGroup.ts";

type ClientMethod = (payload: unknown, options?: unknown) => unknown;
type ExtensionClient = Readonly<Record<string, ClientMethod>>;

/**
 * Serves RPCs of an extension installed after this socket's client was made: a runtime add-on
 * (docs/internals/19_runtime-addon.md). The first call makes a second client for those RPCs on the
 * same socket; every other tag goes to `client` unchanged. The server only offers them on a socket
 * opened after it installed the add-on, and it ends older sockets, so this one already has them.
 */
export function withLateExtensionRpcs<Client extends object>(
  client: Client,
  makeClient: (group: RpcGroup.RpcGroup<never>) => Effect.Effect<ExtensionClient>,
): Client {
  // Keyed by the registry's group, which stays the same object while the extension is installed.
  let made: {
    readonly source: RpcGroup.RpcGroup<never>;
    readonly client: Effect.Effect<ExtensionClient>;
  } | null = null;
  const extensionClient = (source: RpcGroup.RpcGroup<never>) => {
    if (made?.source !== source) {
      const group = source.middleware(RpcScopeAuthorization) as unknown as RpcGroup.RpcGroup<never>;
      made = { source, client: Effect.runSync(Effect.cached(makeClient(group))) };
    }
    return made.client;
  };
  return new Proxy(client, {
    get(target, property, receiver) {
      if (typeof property !== "string" || property in target || !isExtensionRpcMethod(property)) {
        return Reflect.get(target, property, receiver);
      }
      const late = lateExtensionRpcGroup(WsRpcClientGroup);
      const rpc = late?.requests.get(property) as
        | { readonly successSchema: Parameters<typeof RpcSchema.isStreamSchema>[0] }
        | undefined;
      if (late === null || rpc === undefined) return undefined;
      const call = (made: ExtensionClient, payload: unknown, options: unknown) =>
        (made[property] as ClientMethod)(payload, options);
      return RpcSchema.isStreamSchema(rpc.successSchema)
        ? (payload: unknown, options?: unknown) =>
            Stream.unwrap(
              Effect.map(
                extensionClient(late),
                (made) => call(made, payload, options) as Stream.Stream<unknown, unknown>,
              ),
            )
        : (payload: unknown, options?: unknown) =>
            Effect.flatMap(
              extensionClient(late),
              // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- An extension's RPC errors are its own schemas, which the host does not know.
              (made) => call(made, payload, options) as Effect.Effect<unknown, unknown>,
            );
    },
  });
}
