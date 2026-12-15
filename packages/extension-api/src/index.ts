/**
 * The build-time extension slot's shared contract. An extension is one module set (contracts,
 * server, web) chosen when the app is built; see docs/internals/18_extension-slot.md. Everything
 * exported from this package is the stable surface an extension builds against.
 *
 * This module is imported by `@t3tools/contracts`, so it may import `effect` and nothing else.
 */
import * as Schema from "effect/Schema";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcGroup from "effect/rpc/RpcGroup";

/** Bumped when a change to this package would break an extension built against the last one. */
export const EXTENSION_API_VERSION = 1;

/**
 * An extension id: 2-32 lowercase letters, digits and dashes, starting with a letter. It names the
 * extension's RPCs (`ext.<id>.*`), agent tools (`ext_<id>_*`, dashes as underscores) and routes
 * (`/x/<id>/…`).
 */
export const EXTENSION_ID_PATTERN = /^[a-z][a-z0-9-]{0,30}[a-z0-9]$/u;

/**
 * Who may call an RPC or tool. `read` needs the client's read grant; `write` needs the grant that
 * lets a client operate this environment, and the web hides write actions from clients without it.
 */
export type ExtensionAccess = "read" | "write";

/** The prefix every RPC tag of extension `id` starts with. */
export const extensionRpcPrefix = (id: string) => `ext.${id}.`;

/** The prefix every agent tool name of extension `id` starts with. */
export const extensionToolPrefix = (id: string) => `ext_${id.replaceAll("-", "_")}_`;

/** The path the extension's mode lives under in the web app. */
export const extensionRoutePrefix = (id: string) => `/x/${id}`;

/**
 * What an extension's `contracts` module exports as `extensionContracts`. The group is merged into
 * the app's RPC group at build time, so the module may import `effect` and
 * `@t3tools/extension-api` only: importing `@t3tools/contracts` from here would be an import cycle.
 */
export interface ExtensionContracts<Rpcs extends Rpc.Any = Rpc.Any> {
  readonly id: string;
  /** Every tag starts with `ext.<id>.`. Unary and stream RPCs are both allowed. */
  readonly rpcs: RpcGroup.RpcGroup<Rpcs>;
  /** One entry per RPC; an RPC without one fails the extension at startup. */
  readonly access: { readonly [Tag in Rpcs["_tag"]]: ExtensionAccess };
}

export const defineExtensionContracts = <Rpcs extends Rpc.Any>(
  contracts: ExtensionContracts<Rpcs>,
): ExtensionContracts<Rpcs> => contracts;

/** Why an extension's contracts cannot be installed; empty when they can. */
export const extensionContractProblems = (contracts: ExtensionContracts): ReadonlyArray<string> => {
  const problems: Array<string> = [];
  if (!EXTENSION_ID_PATTERN.test(contracts.id)) {
    problems.push(`extension id "${contracts.id}" must match ${EXTENSION_ID_PATTERN.source}`);
  }
  const prefix = extensionRpcPrefix(contracts.id);
  const access: Readonly<Record<string, ExtensionAccess | undefined>> = contracts.access;
  for (const tag of contracts.rpcs.requests.keys()) {
    if (!tag.startsWith(prefix) || tag.length === prefix.length) {
      problems.push(`RPC "${tag}" must be named "${prefix}<name>"`);
    }
    if (access[tag] !== "read" && access[tag] !== "write") {
      problems.push(`RPC "${tag}" needs an access entry ("read" or "write")`);
    }
  }
  return problems;
};

/**
 * A signed HTTP failure, safe to send to clients (never a token or body). `sign-in-required` means
 * the remote refused the credential (401 or a dead-binding code) and the person must sign in again;
 * `refused` is any other non-2xx, with `status` and the remote's `code`.
 */
export class SignedHttpError extends Schema.TaggedError<SignedHttpError>()("SignedHttpError", {
  reason: Schema.Literals([
    "sign-in-required",
    "not-configured",
    "unreachable",
    "refused",
    "invalid-response",
  ]),
  message: Schema.String,
  status: Schema.optionalKey(Schema.Int),
  /** The remote's stable error code, when its body carried one. */
  code: Schema.optionalKey(Schema.String),
}) {}

/** A failure an extension handler reports to a caller in its own words. */
export class ExtensionError extends Schema.TaggedError<ExtensionError>()("ExtensionError", {
  code: Schema.Literals(["invalid_request", "not_found", "conflict", "denied", "failed"]),
  message: Schema.String,
}) {}
