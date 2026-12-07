/**
 * Reading and changing one of the context-agent app's settings (`/api/settings/*`), failing with
 * the settings relay's error.
 *
 * @module provider-context-agent/server/settings/appSettingsHttp
 */
import { ContextAgentAppSettingsError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Schema from "effect/Schema";
import type * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { engineRefusalCode } from "../engineRefusals.ts";
import { normalizeAppUrl } from "../status.ts";
import {
  acceptEngineAnswer,
  type EngineAnswer,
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

const getRequest = (appUrl: string, path: string) =>
  HttpClientRequest.get(`${normalizeAppUrl(appUrl)}${path}`);

/** The app's answer to a GET of `path`, whatever its status; a silent app fails. */
export const getAppSettingAnswer = (
  httpClient: HttpClient.HttpClient,
  appUrl: string,
  path: string,
): Effect.Effect<EngineAnswer, ContextAgentAppSettingsError> =>
  sendToEngine(httpClient, getRequest(appUrl, path), failures);

/** A 200 answer read with `schema`; any other status is the app's refusal. */
export const readAppSettingAnswer = <S extends Schema.Top & { readonly DecodingServices: never }>(
  schema: S,
) => readEngineAnswer(schema, failures);

/** The app's answer to a GET of `path`, read with `schema`. */
export const getAppSetting = <S extends Schema.Top & { readonly DecodingServices: never }>(
  httpClient: HttpClient.HttpClient,
  appUrl: string,
  schema: S,
  path: string,
): Effect.Effect<S["Type"], ContextAgentAppSettingsError> =>
  getAppSettingAnswer(httpClient, appUrl, path).pipe(Effect.flatMap(readAppSettingAnswer(schema)));

/**
 * Like `getAppSetting`, but the app's refusal naming `code` is none: for a part whose refusal is
 * a state to show, not a failure of the whole settings.
 */
export const getAppSettingUnless = <S extends Schema.Top & { readonly DecodingServices: never }>(
  httpClient: HttpClient.HttpClient,
  appUrl: string,
  schema: S,
  path: string,
  code: string,
): Effect.Effect<Option.Option<S["Type"]>, ContextAgentAppSettingsError> =>
  getAppSettingAnswer(httpClient, appUrl, path).pipe(
    Effect.flatMap((answer) =>
      answer.status !== 200 && Option.contains(engineRefusalCode(answer.body), code)
        ? Effect.succeedNone
        : Effect.asSome(readAppSettingAnswer(schema)(answer)),
    ),
  );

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
