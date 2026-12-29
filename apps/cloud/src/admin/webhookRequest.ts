// oxlint-disable effecttsgo/node-builtin-import -- owns the socket, because `fetch` cannot check the address it connects to.
import * as NodeCrypto from "node:crypto";
import * as NodeDns from "node:dns";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import type * as NodeNet from "node:net";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { type Place, placeOf, placeOfAddress } from "../outboundAddress.ts";

const TIMEOUT_MS = 10_000;
/** Of an error's body, for the administrator who looks into it. */
const MAX_SNIPPET_BYTES = 2_048;

/** `loopback` lets a webhook reach this machine, for an instance that itself runs on one. */
interface Reach {
  readonly loopback: boolean;
}

const mayReach = (place: Place, { loopback }: Reach) =>
  place === "public" || (loopback && place === "loopback");

/** What is wrong with the address, for the administrator who enters it. */
export const webhookUrlProblem = (text: string, reach: Reach): string | undefined => {
  if (!URL.canParse(text)) return "The webhook's address is not a URL.";
  const url = new URL(text);
  if (url.username || url.password) return "The webhook's address must not hold a password.";
  const place = placeOf(url);
  if (!mayReach(place, reach)) {
    return "The webhook's address is not allowed: it leads to a private network.";
  }
  return url.protocol === "https:" || (url.protocol === "http:" && place === "loopback")
    ? undefined
    : "The webhook's address has to start with https://.";
};

/** Org admins choose the name, and its owner decides where it leads at this very moment. */
export const lookupWithin =
  (reach: Reach, lookup: typeof NodeDns.lookup = NodeDns.lookup): NodeNet.LookupFunction =>
  (hostname, options, callback) =>
    lookup(hostname, { ...options, all: true }, (error, addresses) => {
      const [first] = addresses ?? [];
      if (error || !first) return callback(error ?? new Error("The name has no address"), []);
      if (!addresses.every(({ address }) => mayReach(placeOfAddress(address), reach))) {
        return callback(new Error("The name leads to a private network, which is not allowed"), []);
      }
      return options.all ? callback(null, addresses) : callback(null, first.address, first.family);
    });

const readSnippet = async (response: NodeHttp.IncomingMessage) => {
  const chunks: Array<Buffer> = [];
  let size = 0;
  for await (const chunk of response) {
    chunks.push(chunk);
    size += chunk.length;
    if (size >= MAX_SNIPPET_BYTES) break;
  }
  // PostgreSQL stores no NUL in a text.
  return Buffer.concat(chunks).subarray(0, MAX_SNIPPET_BYTES).toString().replaceAll("\0", "");
};

/** Follows no redirect: one could lead to an address that was refused here. */
const post = (
  url: URL,
  headers: Readonly<Record<string, string>>,
  body: Buffer,
  reach: Reach,
  signal: AbortSignal,
) =>
  new Promise<{ readonly status: number; readonly snippet: string }>((resolve, reject) => {
    const { request } = url.protocol === "https:" ? NodeHttps : NodeHttp;
    let answered = false;
    request(url, {
      method: "POST",
      // A pooled connection would skip the check of its address.
      agent: false,
      headers: { ...headers, "content-length": String(body.length) },
      lookup: lookupWithin(reach),
      signal,
    })
      .on("error", reject)
      // Without this, Node closes the connection and tells nobody.
      .on("upgrade", (_response, socket) => {
        socket.destroy();
        reject(new Error("The receiver tried to switch protocols (HTTP 101)."));
      })
      .on("close", () => {
        if (!answered) reject(new Error("The receiver closed the connection without an answer."));
      })
      .on("response", (response) => {
        answered = true;
        const status = response.statusCode ?? 0;
        if (status >= 200 && status < 300) {
          response.destroy();
          resolve({ status, snippet: "" });
          return;
        }
        readSnippet(response).then((snippet) => resolve({ status, snippet }), reject);
      })
      .end(body);
  });

/** `secret` as it was shown, prefix included. */
export const signWebhook = (secret: string, timestamp: number, body: string | Buffer) =>
  `sha256=${NodeCrypto.createHmac("sha256", secret).update(`${timestamp}.`).update(body).digest("hex")}`;

export interface Attempt {
  /** Null when no answer came. */
  readonly status: number | null;
  /** Null when it was accepted. */
  readonly error: string | null;
}

const encodeBody = (payload: unknown) => Buffer.from(JSON.stringify(payload));

const describe = (cause: unknown) => {
  if (!(cause instanceof Error)) return "The receiver could not be reached.";
  if (cause.name === "TimeoutError" || cause.cause instanceof DOMException) {
    return `The receiver did not answer within ${TIMEOUT_MS / 1_000} seconds.`;
  }
  // A failure to connect to every address of a name has a code and no message.
  return cause.message || String(Reflect.get(cause, "code") ?? cause.name);
};

/** Signs and sends one delivery. A failure is a result, not an error. */
export const sendWebhook = Effect.fn("sendWebhook")(function* (input: {
  readonly url: string;
  readonly secret: string;
  readonly deliveryId: string;
  readonly payload: unknown;
  readonly reach: Reach;
}) {
  const problem = webhookUrlProblem(input.url, input.reach);
  if (problem !== undefined) return { status: null, error: problem } satisfies Attempt;
  const timestamp = Math.floor((yield* Clock.currentTimeMillis) / 1_000);
  const body = encodeBody(input.payload);
  return yield* Effect.tryPromise({
    try: (interrupted) =>
      post(
        new URL(input.url),
        {
          "content-type": "application/json",
          "user-agent": "CabriCode-Webhooks",
          "x-cabricode-delivery": input.deliveryId,
          "x-cabricode-timestamp": String(timestamp),
          "x-cabricode-signature-256": signWebhook(input.secret, timestamp, body),
        },
        body,
        input.reach,
        AbortSignal.any([interrupted, AbortSignal.timeout(TIMEOUT_MS)]),
      ),
    catch: (cause): Attempt => ({ status: null, error: describe(cause) }),
  }).pipe(
    Effect.map(({ status, snippet }): Attempt => ({
      status,
      error:
        status >= 200 && status < 300
          ? null
          : `HTTP ${status}${status >= 300 && status < 400 ? ", a redirect, which is not followed" : ""}${snippet && `: ${snippet}`}`,
    })),
    Effect.catch(Effect.succeed),
  );
});
