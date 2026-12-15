import * as Output from "alchemy/Output";
import * as Effect from "effect/Effect";
import * as GCPBindings from "../GCPBindings.ts";
import { grantFor, type BindingIam, type GcpHttpOp } from "../HttpBinding.ts";
import type { CryptoKey } from "./CryptoKey.ts";
import type { CryptoKeyVersion } from "./CryptoKeyVersion.ts";

/**
 * Shared HTTP scaffolding for Cloud KMS CryptoKey bindings.
 * NOT exported from index.ts.
 */
export const makeCryptoKeyHttpBinding = <I extends { name?: string }, A, E>(options: {
  tag: string;
  iam: BindingIam;
  operation: GcpHttpOp<I, A, E>;
}) =>
  Effect.gen(function* () {
    const bind = yield* GCPBindings.Bind;
    const run = yield* GCPBindings.withCredentials(options.operation);
    return Effect.fn(function* (key: CryptoKey) {
      if (!globalThis.__ALCHEMY_RUNTIME__) {
        yield* bind`${options.tag}(${key})`({ iam: [grantFor(options.iam, key.name)] });
      }
      const name = yield* key.name;
      return Effect.fn(`${options.tag}(${key.LogicalId})`)(function* (request?: Omit<I, "name">) {
        return yield* run({
          ...(request as I),
          name: yield* name,
        } as I);
      });
    });
  });

/** The CryptoKey a version's full name belongs to. */
const parentKey = (version: string) => version.replace(/\/cryptoKeyVersions\/[^/]+$/, "");

/**
 * Shared HTTP scaffolding for Cloud KMS bindings that run on one
 * {@link CryptoKeyVersion} (MAC and asymmetric keys have no primary
 * version). The role is granted on the version's CryptoKey, whose IAM
 * policy its versions inherit. NOT exported from index.ts.
 */
export const makeCryptoKeyVersionHttpBinding = <I extends { name?: string }, A, E>(options: {
  tag: string;
  iam: BindingIam;
  operation: GcpHttpOp<I, A, E>;
}) =>
  Effect.gen(function* () {
    const bind = yield* GCPBindings.Bind;
    const run = yield* GCPBindings.withCredentials(options.operation);
    return Effect.fn(function* (version: CryptoKeyVersion) {
      if (!globalThis.__ALCHEMY_RUNTIME__) {
        yield* bind`${options.tag}(${version})`({
          iam: [grantFor(options.iam, Output.map(version.name, parentKey))],
        });
      }
      const name = yield* version.name;
      return Effect.fn(`${options.tag}(${version.LogicalId})`)(function* (
        request?: Omit<I, "name">,
      ) {
        return yield* run({ ...(request as I), name: yield* name } as I);
      });
    });
  });
