import { RelayApi } from "@t2code/contracts/relay";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

export const makeRelayEnvironmentClient = (connection: {
  readonly url: string;
  readonly environmentCredential: string;
}) =>
  HttpApiClient.make(RelayApi, {
    baseUrl: connection.url,
    transformClient: relayEnvironmentClient(connection.environmentCredential),
  });

export function relayEnvironmentClient(token: string) {
  return HttpClient.mapRequest(HttpClientRequest.setHeader("authorization", `Bearer ${token}`));
}
