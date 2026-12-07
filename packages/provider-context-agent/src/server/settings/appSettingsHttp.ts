/**
 * Reading and changing one of the context-agent app's settings (`/api/settings/*`), failing with
 * the settings relay's error.
 *
 * @module provider-context-agent/server/settings/appSettingsHttp
 */
import { ContextAgentAppSettingsError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";
import type * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { normalizeAppUrl } from "../status.ts";
import {
  acceptEngineAnswer,
  type EngineFailures,
  readEngineAnswer,
  sendToEngine,
} from "./engineHttp.ts";

export const settingsError = (reason: ContextAgentAppSettingsError["reason"], message: string) =>
  new ContextAgentAppSettingsError({ reason, message });

const failures: EngineFailures<ContextAgentAppSettingsError> = {
  unreachable: () => settingsError("unreachable", "The context-agent app did not answer."),
  refused: (message) => settingsError("refused", message),
};

/** The app's answer to a GET of `path`, read with `schema`. */
export const getAppSetting = <S extends Schema.Top & { readonly DecodingServices: never }>(
  httpClient: HttpClient.HttpClient,
  appUrl: string,
  schema: S,
  path: string,
): Effect.Effect<S["Type"], ContextAgentAppSettingsError> =>
  sendToEngine(
    httpClient,
    HttpClientRequest.get(`${normalizeAppUrl(appUrl)}${path}`),
    failures,
  ).pipe(Effect.flatMap(readEngineAnswer(schema, failures)));

/**
 * POSTs `body`, or nothing for a command that takes none, to `path`; the change reaches clients
 * when the settings are read again.
 */
export const postAppSetting = (
  httpClient: HttpClient.HttpClient,
  appUrl: string,
  path: string,
  body?: object,
): Effect.Effect<void, ContextAgentAppSettingsError> => {
  const request = HttpClientRequest.post(`${normalizeAppUrl(appUrl)}${path}`);
  return sendToEngine(
    httpClient,
    body === undefined ? request : HttpClientRequest.bodyJsonUnsafe(request, body),
    failures,
  ).pipe(Effect.flatMap(acceptEngineAnswer(failures)));
};
