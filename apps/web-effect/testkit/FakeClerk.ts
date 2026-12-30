import type { Clerk } from "@clerk/clerk-js";
import { fakeClerkToken } from "@t3tools/client-runtime/testkit/FakePlatform";
import { TEST_RELAY_URL } from "@t3tools/client-runtime/testkit/FakeRelay";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ClerkSdk } from "../src/services/CloudAuth.ts";

/** The Clerk session token a signed-in Play sends the relay, as client-runtime's FakePlatform does. */
export const clerkTokenOf = fakeClerkToken;

/**
 * Clerk as its CDN script leaves it once loaded, signed in as `accountId`: the members CloudAuth
 * reads for the session and its relay token. Anything else it reaches is missing, and fails.
 */
const signedInClerk = (accountId: string) =>
  ({
    user: {
      id: accountId,
      fullName: null,
      primaryEmailAddress: null,
      imageUrl: "",
    },
    session: { id: `sess_${accountId}`, getToken: () => Promise.resolve(clerkTokenOf(accountId)) },
    addListener: () => () => {},
  }) as unknown as Clerk;

const config = {
  clerkPublishableKey: "pk_test_ZmFrZS5jbGVyay50ZXN0JA",
  clerkJwtTemplate: "t3-relay",
  relayUrl: TEST_RELAY_URL,
};

/** A build with T3 Connect over the fake relay, signed in as `accountId`; none when omitted. */
export const layerClerk = (accountId: string | undefined) =>
  Layer.succeed(
    ClerkSdk,
    accountId === undefined
      ? { config: null, load: () => Effect.die(new Error("This Play has no T3 Connect")) }
      : { config, load: () => Effect.succeed(signedInClerk(accountId)) },
  );

/** A build with T3 Connect whose Clerk script never loads, as when it is blocked. */
export const layerClerkNeverLoads = Layer.succeed(ClerkSdk, { config, load: () => Effect.never });
