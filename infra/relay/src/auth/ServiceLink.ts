/**
 * A trusted service (an sbxctl control plane) links environments for listed accounts: only the
 * link requests and one link's status, only for RELAY_SERVICE_LINK_USERS, with
 * RELAY_SERVICE_LINK_SECRET.
 */
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import type { ServiceLinkSettings } from "../Config.ts";
import { clerkBackendGet } from "./clerkBackendFetch.ts";

/** What a service sends in place of a Clerk token: this prefix, then the shared secret. */
export const SERVICE_LINK_TOKEN_PREFIX = "relaylink_";
export const SERVICE_LINK_FOR_HEADER = "x-relay-link-for";

/** The only requests a service link may make. */
const ALLOWED = [
  { method: "POST", path: /^\/v1\/client\/environment-link-challenges$/ },
  { method: "POST", path: /^\/v1\/client\/environment-links$/ },
  { method: "DELETE", path: /^\/v1\/client\/environment-links\/[^/]+$/ },
  // Whether one link is still active, so a woken sandbox the relay unlinked pairs again.
  { method: "GET", path: /^\/v1\/client\/environment-links\/[^/]+$/ },
] as const;

export class ServiceLinkRefused extends Schema.TaggedError<ServiceLinkRefused>()(
  "ServiceLinkRefused",
  { reason: Schema.String },
) {}

export const isServiceLinkToken = (token: string) => token.startsWith(SERVICE_LINK_TOKEN_PREFIX);

export const allowsServiceLink = (method: string, pathname: string) =>
  ALLOWED.some((allowed) => allowed.method === method.toUpperCase() && allowed.path.test(pathname));

const constantTimeEqual = (left: string, right: string) => {
  const a = new TextEncoder().encode(left);
  const b = new TextEncoder().encode(right);
  let difference = a.length ^ b.length;
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    difference |= (a[index] ?? 0) ^ (b[index] ?? 0);
  }
  return difference === 0;
};

/** The Clerk user a service link acts for; refused unless all of it holds. */
export const resolveServiceLinkUser = Effect.fn("relay.auth.service_link.resolve")(function* (
  settings: ServiceLinkSettings | undefined,
  clerk: { readonly secretKey: Redacted.Redacted<string>; readonly publishableKey: string },
  request: {
    readonly token: string;
    readonly method: string;
    readonly pathname: string;
    readonly email: string | undefined;
  },
  lookup: (email: string) => Promise<ReadonlyArray<string>> = (email) =>
    Effect.runPromise(
      clerkBackendGet<ReadonlyArray<{ readonly id: string }>>(
        clerk.secretKey,
        `/v1/users?email_address=${encodeURIComponent(email)}`,
      ).pipe(Effect.map((users) => users.map((user) => user.id))),
    ),
) {
  if (!settings) return yield* new ServiceLinkRefused({ reason: "not_configured" });
  const secret = request.token.slice(SERVICE_LINK_TOKEN_PREFIX.length);
  if (!constantTimeEqual(secret, Redacted.value(settings.secret))) {
    return yield* new ServiceLinkRefused({ reason: "wrong_secret" });
  }
  if (!allowsServiceLink(request.method, request.pathname)) {
    return yield* new ServiceLinkRefused({ reason: "request_not_allowed" });
  }
  const email = request.email?.trim().toLowerCase() ?? "";
  if (!email || !settings.users.includes(email)) {
    return yield* new ServiceLinkRefused({ reason: "user_not_allowed" });
  }
  const ids = yield* Effect.tryPromise({
    try: () => lookup(email),
    catch: () => new ServiceLinkRefused({ reason: "lookup_failed" }),
  });
  if (ids.length !== 1) return yield* new ServiceLinkRefused({ reason: "user_not_found" });
  return ids[0]!;
});
