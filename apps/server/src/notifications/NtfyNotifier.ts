import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Context from "effect/Context";
import { HttpClient, HttpClientRequest } from "effect/http";

import * as ServerSettings from "../serverSettings.ts";

export class NtfyNotifier extends Context.Service<
  NtfyNotifier,
  {
    /** True when ntfy accepted the push; false when no topic is set or the push failed. */
    readonly notify: (input: {
      readonly title: string;
      readonly body: string;
      readonly threadUrl?: string | undefined;
    }) => Effect.Effect<boolean>;
  }
>()("t3/notifications/NtfyNotifier") {}

// ntfy decodes RFC 2047 words; a raw non-ASCII header value makes fetch throw.
const encodeHeader = (value: string) =>
  /^[\x20-\x7e]*$/.test(value)
    ? value
    : `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const http = yield* HttpClient.HttpClient;

  const notify = Effect.fn("NtfyNotifier.notify")(
    function* (input: {
      readonly title: string;
      readonly body: string;
      readonly threadUrl?: string | undefined;
    }) {
      const { ntfyServerUrl, ntfyTopic } = yield* settings.getSettings;
      if (ntfyTopic === "") return false;
      const url = `${ntfyServerUrl.replace(/\/+$/, "")}/${encodeURIComponent(ntfyTopic)}`;
      const response = yield* http.execute(
        HttpClientRequest.post(url).pipe(
          HttpClientRequest.setHeaders({
            Title: encodeHeader(input.title),
            Tags: "sonder",
            ...(input.threadUrl ? { Click: input.threadUrl } : {}),
          }),
          HttpClientRequest.bodyText(input.body),
        ),
      );
      if (response.status >= 200 && response.status < 300) return true;
      yield* Effect.logWarning("ntfy push rejected", { status: response.status });
      return false;
    },
    Effect.timeout("5 seconds"),
    Effect.catch(() => Effect.as(Effect.logWarning("ntfy push failed"), false)),
  );

  return NtfyNotifier.of({ notify });
});

export const layer = Layer.effect(NtfyNotifier, make);
