import {
  createHtmlRenderCache,
  createHtmlRenderLoader,
} from "@t3tools/client-runtime/html-render-cache";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as MobileDatabase from "../persistence/mobile-database";

const CACHE_KIND = "html-render";
const CACHE_SCHEMA_VERSION = 1;

let database: MobileDatabase.MobileDatabase["Service"] | undefined;

export function attachHtmlRenderDatabase(service: MobileDatabase.MobileDatabase["Service"]) {
  database = service;
}

const runDatabase = <A, E>(
  use: (database: MobileDatabase.MobileDatabase["Service"]) => Effect.Effect<A, E>,
) =>
  database
    ? Effect.runPromise(use(database))
    : Promise.reject(new Error("HTML render storage is not attached."));

export const htmlRenderDatabaseCache = createHtmlRenderCache({
  storage: {
    get: ({ environmentId, attachmentId }) =>
      runDatabase((database) =>
        database
          .loadCache(environmentId, CACHE_KIND, attachmentId)
          .pipe(Effect.map(Option.getOrNull)),
      ),
    put: ({ environmentId, attachmentId }, html) =>
      runDatabase((database) =>
        database.saveCache(environmentId, CACHE_KIND, attachmentId, CACHE_SCHEMA_VERSION, html),
      ),
    clearEnvironment: (environmentId) =>
      runDatabase((database) => database.clearCacheKind(environmentId, CACHE_KIND)),
  },
  load: createHtmlRenderLoader(),
});
