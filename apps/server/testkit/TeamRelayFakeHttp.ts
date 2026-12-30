import type * as HttpClientRequest from "effect/http/HttpClientRequest";

import type { NostrEvent } from "../src/teamRelay/nostr.ts";

/** The NIP-98 or Blossom event a request signs in with. */
export const authEvent = (request: HttpClientRequest.HttpClientRequest) =>
  JSON.parse(
    Buffer.from(
      (request.headers["authorization"] ?? "").replace(/^Nostr /, ""),
      "base64",
    ).toString(),
  ) as NostrEvent;

export const rpcBody = (request: HttpClientRequest.HttpClientRequest) =>
  JSON.parse(
    request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "{}",
  ) as { method: string; params: Array<unknown> };
