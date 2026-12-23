import type { Clerk } from "@clerk/clerk-js";
import { TEST_RELAY_URL } from "@t3tools/client-runtime/testkit/FakeRelay";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ClerkSdk } from "../src/services/CloudAuth.ts";

/** The Clerk session token a signed-in Play sends the relay, as client-runtime's FakePlatform does. */
export const clerkTokenOf = (accountId: string) => `clerk-token-${accountId}`;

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
    session: { getToken: () => Promise.resolve(clerkTokenOf(accountId)) },
    addListener: () => () => {},
  }) as unknown as Clerk;

/** A build with T3 Connect over the fake relay, signed in as `accountId`; none when omitted. */
export const layerClerk = (accountId: string | undefined) =>
  Layer.succeed(
    ClerkSdk,
    accountId === undefined
      ? { config: null, load: () => Effect.die(new Error("This Play has no T3 Connect")) }
      : {
          config: {
            clerkPublishableKey: "pk_test_ZmFrZS5jbGVyay50ZXN0JA",
            clerkJwtTemplate: "t3-relay",
            relayUrl: TEST_RELAY_URL,
          },
          load: () => Effect.succeed(signedInClerk(accountId)),
        },
  );
