import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Headers from "effect/http/Headers";
import * as UrlParams from "effect/http/UrlParams";

export const layer = Layer.mergeAll(
  Layer.effect(
    Headers.CurrentRedactedNames,
    // `expo-session` carries the `eas login` session secret on Expo API requests;
    // `x-t3-bridge-authorization` carries outer SSH bridge tickets and peer tokens.
    Effect.map(Headers.CurrentRedactedNames, (names) => [
      ...names,
      "dpop",
      "expo-session",
      "x-t3-bridge-authorization",
    ]),
  ),
  Layer.effect(
    UrlParams.CurrentRedactedNames,
    // Socket tickets and proofs, pairing tokens, and OAuth codes travel in query strings, as do
    // the tokens and keys of signed mirror and collector URLs.
    Effect.map(UrlParams.CurrentRedactedNames, (names) => [
      ...names,
      "wsTicket",
      "t3BridgeTicket",
      "dpop",
      "token",
      "pairingUrl",
      "code",
      "state",
      "challenge",
      "access_token",
      "api_key",
      "apikey",
      "key",
      "X-Goog-Credential",
    ]),
  ),
);

const EVERY_NAME: ReadonlyArray<RegExp> = [/^/];

/**
 * `url` with its userinfo and every query value redacted, for a URL an operator configured,
 * whose credentials can sit under any parameter name.
 */
export const redactConfiguredUrl = (url: string): string => UrlParams.redactUrl(url, EVERY_NAME);

/** Redacts every query value in the URLs of HTTP requests, spans and errors `effect` makes. */
export const redactingEveryUrlParam = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.provideService(effect, UrlParams.CurrentRedactedNames, EVERY_NAME);
