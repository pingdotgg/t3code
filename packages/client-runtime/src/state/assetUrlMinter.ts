import { type AssetCreateUrlInput, type EnvironmentId, WS_METHODS } from "@t3tools/contracts";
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
  const limits = new Map<EnvironmentId, Semaphore.Semaphore>();
  const limitFor = (environmentId: EnvironmentId) => {
    let limit = limits.get(environmentId);
    if (limit === undefined) {
      limit = Semaphore.makeUnsafe(ASSET_URL_MAX_IN_FLIGHT);
      limits.set(environmentId, limit);
    }
    return limit;
  };
  return AssetUrlMinter.of({
    mint: Effect.fn("AssetUrlMinter.mint")(function* (input: AssetCreateUrlInput) {
      const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
      return yield* requestAssetUrl(input).pipe(
        limitFor(supervisor.target.environmentId).withPermit,
      );
    }),
  });
});

export const layer = Layer.effect(AssetUrlMinter, make);
