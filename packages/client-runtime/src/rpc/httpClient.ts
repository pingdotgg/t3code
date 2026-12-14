import * as HttpObservability from "@t3tools/shared/httpObservability";
import * as Layer from "effect/Layer";
import { FetchHttpClient, type HttpClient } from "effect/http";

export const layerRemoteHttpClient = (
  fetchFn: typeof globalThis.fetch,
): Layer.Layer<HttpClient.HttpClient> =>
  Layer.merge(
    FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetchFn))),
    HttpObservability.layer,
  );
