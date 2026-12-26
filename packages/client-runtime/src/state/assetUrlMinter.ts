import type { AssetCreateUrlInput } from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";

import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { request } from "../rpc/client.ts";

export const ASSET_URL_MAX_IN_FLIGHT = 6;

const requestAssetUrl = (input: AssetCreateUrlInput) => request(WS_METHODS.assetsCreateUrl, input);

export function resolveAssetUrl(httpBaseUrl: string, relativeUrl: string): string | null {
  try {
    if (relativeUrl.startsWith("/") && !relativeUrl.startsWith("//")) {
      const base = new URL(httpBaseUrl);
      const prefix = base.pathname.replace(/\/+$/u, "");
      if (prefix !== "" && !relativeUrl.startsWith(`${prefix}/`)) {
        const joined = new URL(relativeUrl, base.origin);
        joined.pathname = `${prefix}${joined.pathname}`;
        return joined.toString();
      }
    }
    return new URL(relativeUrl, httpBaseUrl).toString();
  } catch {
    return null;
  }
}

export type AssetUrlMintError = Effect.Error<ReturnType<typeof requestAssetUrl>>;

/**
 * Signs asset URLs. A thread with hundreds of images asks for hundreds at once; over a slow
 * remote they would all wait on one socket and read as stalled, so each environment mints a few
 * at a time. A mint that is interrupted, such as by a new session, gives its slot back.
 */
export class AssetUrlMinter extends Context.Service<
  AssetUrlMinter,
  {
    /** Mints in the environment the caller runs in, waiting for one of its slots. */
    readonly mint: (
      input: AssetCreateUrlInput,
    ) => Effect.Effect<
      Effect.Success<ReturnType<typeof requestAssetUrl>>,
      AssetUrlMintError,
      EnvironmentSupervisor.EnvironmentSupervisor
    >;
  }
>()("@t3tools/client-runtime/state/assetUrlMinter") {}

const make = Effect.sync(() => {
  const limits = new Map<
    EnvironmentId,
    { readonly semaphore: Semaphore.Semaphore; users: number }
  >();
  const withLimit = <A, E, R>(environmentId: EnvironmentId, effect: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const entry = limits.get(environmentId) ?? {
          semaphore: Semaphore.makeUnsafe(ASSET_URL_MAX_IN_FLIGHT),
          users: 0,
        };
        limits.set(environmentId, entry);
        entry.users += 1;
        return entry;
      }),
      (entry) => entry.semaphore.withPermit(effect),
      (entry) =>
        Effect.sync(() => {
          if (--entry.users === 0 && limits.get(environmentId) === entry) {
            limits.delete(environmentId);
          }
        }),
    );
  return AssetUrlMinter.of({
    mint: Effect.fn("AssetUrlMinter.mint")(function* (input: AssetCreateUrlInput) {
      const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
      return yield* withLimit(supervisor.target.environmentId, requestAssetUrl(input));
    }),
  });
});

export const layer = Layer.effect(AssetUrlMinter, make);
