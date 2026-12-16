/**
 * The server half of the extension slot. An extension's `server` module exports
 * `registerServerExtension`, which the server runs once at startup with a context built from its
 * own services. Nothing here exposes server internals: the context is the whole surface.
 */
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import type * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcGroup from "effect/rpc/RpcGroup";

import type { ExtensionAccess, ExtensionContracts, SignedHttpError } from "./index.ts";

export type SignedHttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export type SignedHttpQueryValue = string | number | boolean | ReadonlyArray<string>;

/** One part of a multipart body. The client serializes, hashes and sends exactly those bytes. */
export type SignedHttpMultipartPart =
  | { readonly name: string; readonly value: string }
  | {
      readonly name: string;
      readonly filename: string;
      readonly contentType: string;
      readonly data: Uint8Array;
    };

export interface SignedHttpRequest {
  readonly method: SignedHttpMethod;
  /** A path on the configured base URL, starting with `/`. Never a full URL. */
  readonly path: string;
  /** Appended in key order; `undefined` values are left out. Signed as part of the URL. */
  readonly query?: Readonly<Record<string, SignedHttpQueryValue | undefined>>;
  /** At most one of `json` and `multipart`. Neither sends no body. */
  readonly json?: unknown;
  readonly multipart?: ReadonlyArray<SignedHttpMultipartPart>;
  /** Extra headers; the auth headers cannot be overridden. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Defaults to 15 seconds. */
  readonly timeoutMillis?: number;
  /** A label the remote may rate-limit by (sent in the client's label header). */
  readonly label?: string;
}

export interface SignedHttpResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
}

/**
 * HTTP to the one remote this server holds a signing credential for, signed as the person the
 * server is bound to. Redirects are not followed.
 */
export interface SignedHttpClient {
  /** The base URL requests go to, or None while it is not configured. */
  readonly baseUrl: Effect.Effect<Option.Option<string>>;
  /**
   * Sends the request and returns any response, except: 401 or a dead-credential code fails with
   * `sign-in-required` (a dead-credential code also drops the credential), and no credential
   * fails with `not-configured`.
   */
  readonly execute: (
    request: SignedHttpRequest,
  ) => Effect.Effect<SignedHttpResponse, SignedHttpError>;
  /** `execute`, then a 2xx JSON body decoded with `schema`; other statuses fail with `refused`. */
  readonly json: <A>(
    request: SignedHttpRequest,
    schema: Schema.Decoder<A>,
  ) => Effect.Effect<A, SignedHttpError>;
}

/** Errors from the extension's own stores. */
export interface ExtensionStoreFailure {
  readonly _tag: "ExtensionStoreFailure";
  readonly message: string;
}

/** Secrets scoped to this extension; names are 1-64 of `[A-Za-z0-9._-]`. */
export interface ExtensionSecretStore {
  readonly get: (name: string) => Effect.Effect<Option.Option<Uint8Array>, ExtensionStoreFailure>;
  readonly set: (name: string, value: Uint8Array) => Effect.Effect<void, ExtensionStoreFailure>;
  readonly remove: (name: string) => Effect.Effect<void, ExtensionStoreFailure>;
}

/**
 * Settings scoped to this extension, kept in one JSON file per extension in the server's state
 * directory. Keys are 1-64 of `[A-Za-z0-9._-]`. A stored value that no longer decodes reads as None.
 */
export interface ExtensionSettingsStore {
  readonly get: <A, I>(key: string, schema: Schema.Codec<A, I>) => Effect.Effect<Option.Option<A>>;
  readonly set: <A, I>(
    key: string,
    schema: Schema.Codec<A, I>,
    value: A,
  ) => Effect.Effect<void, ExtensionStoreFailure>;
  readonly remove: (key: string) => Effect.Effect<void, ExtensionStoreFailure>;
}

/** Why an agent tool call failed, in words the agent can act on. */
export interface ExtensionToolFailure {
  readonly code: "invalid_request" | "capability_denied" | "failed";
  readonly message: string;
}

/**
 * An agent tool on the server's MCP endpoint. Tools act as this environment's person, so bots are
 * never offered them. `read` tools need a calling thread; `write` tools also need write access.
 */
export interface ExtensionTool<P = any, A = any> {
  /** `ext_<id>_<name>`, lowercase letters, digits and underscores. */
  readonly name: string;
  /** Model-facing text: what the tool does and when to call it. Keep it short. */
  readonly description: string;
  readonly parameters: Schema.Struct<Schema.Struct.Fields> & Schema.Codec<P, any>;
  readonly success: Schema.Codec<A, any>;
  readonly access: ExtensionAccess;
  readonly handle: (params: P) => Effect.Effect<A, ExtensionToolFailure>;
}

export const defineExtensionTool = <P, A>(tool: ExtensionTool<P, A>): ExtensionTool<P, A> => tool;

/** A handler for every RPC in the extension's group, with all of its services provided. */
export type ExtensionRpcHandlers<Rpcs extends Rpc.Any> = RpcGroup.HandlersFrom<Rpcs>;

export interface ServerExtensionContext<Rpcs extends Rpc.Any = Rpc.Any> {
  readonly extensionId: string;
  /** This server's environment id. */
  readonly environmentId: string;
  readonly http: SignedHttpClient;
  readonly secrets: ExtensionSecretStore;
  readonly settings: ExtensionSettingsStore;
  /** Installs the RPC handlers. Call it exactly once; RPCs without a handler fail the extension. */
  readonly handle: (handlers: ExtensionRpcHandlers<Rpcs>) => Effect.Effect<void>;
  /** Adds an agent tool. Call during registration only; later calls are ignored. */
  readonly addAgentTool: <P, A>(tool: ExtensionTool<P, A>) => Effect.Effect<void>;
}

/**
 * What an extension's `server` module exports. It runs once at startup inside the server's scope:
 * build services here (resources it acquires are released on shutdown), then call `ctx.handle`.
 * A failure or defect disables the extension and is logged; the server keeps running.
 */
export type RegisterServerExtension<Rpcs extends Rpc.Any = Rpc.Any> = (
  ctx: ServerExtensionContext<Rpcs>,
) => Effect.Effect<void, unknown, Scope.Scope>;

export const defineServerExtension = <Rpcs extends Rpc.Any>(
  _contracts: ExtensionContracts<Rpcs>,
  register: RegisterServerExtension<Rpcs>,
): RegisterServerExtension<Rpcs> => register;
