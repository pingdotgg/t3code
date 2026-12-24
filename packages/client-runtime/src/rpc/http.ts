import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import { makeGroupClientCache, remoteApiBaseUrl } from "./authHttp.ts";

export {
  environmentRequestFailure,
  executeEnvironmentHttpRequest,
  layerRemoteHttpClient,
  RemoteEnvironmentAuthFetchError,
  RemoteEnvironmentAuthTimeoutError,
  RemoteEnvironmentAuthUndeclaredStatusError,
  type RemoteEnvironmentRequestError,
} from "./authHttp.ts";

export const makeEnvironmentHttpApiClient = (httpBaseUrl: string) =>
  HttpApiClient.make(EnvironmentHttpApi, {
    baseUrl: remoteApiBaseUrl(httpBaseUrl),
  });

const cachedGroupClient = makeGroupClientCache();
const urlBuilders = new Map<string, HttpApiClient.UrlBuilder<typeof EnvironmentHttpApi>>();

export const makeEnvironmentHttpApiGroupClient = <
  Group extends keyof typeof EnvironmentHttpApi.groups,
>(
  httpBaseUrl: string,
  group: Group,
) =>
  cachedGroupClient(httpBaseUrl, group, (httpClient, baseUrl) =>
    HttpApiClient.group(EnvironmentHttpApi, { httpClient, group, baseUrl }),
  );

export const makeEnvironmentHttpApiUrlBuilder = (httpBaseUrl: string) => {
  const baseUrl = remoteApiBaseUrl(httpBaseUrl);
  let builder = urlBuilders.get(baseUrl);
  if (builder === undefined) {
    builder = HttpApiClient.urlBuilder(EnvironmentHttpApi, { baseUrl });
    urlBuilders.set(baseUrl, builder);
  }
  return builder;
};
