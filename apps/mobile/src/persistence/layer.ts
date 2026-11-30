import { Persistence } from "@t3tools/client-runtime/platform";
import * as Layer from "effect/Layer";

import * as PullRequestCacheStore from "../connection/pull-request-cache-store";
import * as EnvironmentCacheStore from "../connection/environment-cache-store";
import * as MobileDatabase from "./mobile-database";
import * as MobilePreferences from "./mobile-preferences";
import * as MobileSecureStorage from "./mobile-secure-storage";
import * as MobileStorage from "./mobile-storage";

const layerBase = Layer.merge(MobileDatabase.layer, MobileSecureStorage.layer);
const layerDependent = Layer.mergeAll(
  MobilePreferences.layer,
  MobileStorage.layer,
  EnvironmentCacheStore.layer,
  PullRequestCacheStore.layer,
).pipe(Layer.provide(layerBase));

// A cold start restores the last thread from these caches and then saves them again, which
// re-encodes every row on the thread that is drawing it. The saves wait until it is on screen.
const layerFirstCacheSaveDelay = Layer.succeed(Persistence.FirstCacheSaveDelay, "3 seconds");

export const layer = Layer.mergeAll(layerBase, layerDependent, layerFirstCacheSaveDelay);
