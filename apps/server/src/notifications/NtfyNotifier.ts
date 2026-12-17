import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Context from "effect/Context";
import * as Ref from "effect/Ref";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import { parseCredentialDestination } from "../mcp/mcpUpstreamDestination.ts";
import * as ServerSettings from "../serverSettings.ts";

const DEDUPE_WINDOW_MS = 60_000;

export interface NtfyPush {
  readonly title: string;
  readonly body: string;
  readonly threadUrl?: string | undefined;
  /** Clients that see the same event send the same key; a repeat within a minute is dropped. */
  readonly dedupeKey?: string | undefined;
}

export class NtfyNotifier extends Context.Service<
  NtfyNotifier,
  {
    /** True when ntfy accepted the push; false when no topic is set, it was dropped, or it failed. */
    readonly notify: (input: NtfyPush) => Effect.Effect<boolean>;
  }
>()("t3/notifications/NtfyNotifier") {}

// ntfy decodes RFC 2047 words; a raw non-ASCII header value makes fetch throw.
const encodeHeader = (value: string) =>
  /^[\x20-\x7e]*$/.test(value)
    ? value
    : `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;

const httpClickUrl = (value: string | undefined) => {
  if (value === undefined || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  return url.protocol === "https:" || url.protocol === "http:" ? url.href : undefined;
};

const failureTag = (error: unknown) =>
  typeof error === "object" && error !== null && "_tag" in error ? String(error._tag) : "Unknown";

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const http = yield* HttpClient.HttpClient;
  const seenKeys = yield* Ref.make(new Map<string, number>());
  const failedAt = yield* Ref.make<number | null>(null);

  // Claims the key atomically so concurrent clients cannot both send; old keys are pruned here.
  const claimKey = (key: string, now: number) =>
    Ref.modify(seenKeys, (seen) => {
      const next = new Map([...seen].filter(([, seenAt]) => now - seenAt < DEDUPE_WINDOW_MS));
      const duplicate = next.has(key);
      if (!duplicate) next.set(key, now);
      return [!duplicate, next] as const;
    });

  const send = (input: NtfyPush, serverUrl: URL, topic: string) => {
    const click = httpClickUrl(input.threadUrl);
    return HttpClient.withScope(http)
      .execute(
        HttpClientRequest.post(
          `${serverUrl.href.replace(/\/+$/, "")}/${encodeURIComponent(topic)}`,
        ).pipe(
          HttpClientRequest.setHeaders({
            Title: encodeHeader(input.title),
            Tags: "sonder",
            ...(click ? { Click: click } : {}),
          }),
          HttpClientRequest.bodyText(input.body),
        ),
      )
      .pipe(
        Effect.map(({ status }) => status),
        Effect.scoped,
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        // The topic is the only secret guarding the channel; keep it out of spans.
        Effect.withTracerEnabled(false),
      );
  };

  const notify = Effect.fn("NtfyNotifier.notify")(function* (input: NtfyPush) {
    const { ntfyServerUrl, ntfyTopic } = yield* settings.getSettings.pipe(
      Effect.orElseSucceed(() => ({ ntfyServerUrl: "", ntfyTopic: "" })),
    );
    if (ntfyTopic === "") return false;
    const now = yield* Clock.currentTimeMillis;
    // A push without a key is the user's own test, so an earlier outage must not block it.
    if (input.dedupeKey !== undefined) {
      const lastFailure = yield* Ref.get(failedAt);
      if (lastFailure !== null && now - lastFailure < DEDUPE_WINDOW_MS) return false;
      if (!(yield* claimKey(input.dedupeKey, now))) return false;
    }
    const fail = Effect.fnUntraced(function* (reason: string) {
      yield* Effect.logWarning("ntfy push failed", { reason });
      yield* Ref.set(failedAt, now);
      return false;
    });
    const serverUrl = parseCredentialDestination(ntfyServerUrl);
    if (serverUrl === undefined) return yield* fail("InvalidServerUrl");
    return yield* send(input, serverUrl, ntfyTopic).pipe(
      Effect.timeout("5 seconds"),
      Effect.matchEffect({
        onFailure: (error) => fail(failureTag(error)),
        onSuccess: (status) =>
          status >= 200 && status < 300 ? Effect.succeed(true) : fail(`Status${status}`),
      }),
    );
  });

  return NtfyNotifier.of({ notify });
});

export const layer = Layer.effect(NtfyNotifier, make);
