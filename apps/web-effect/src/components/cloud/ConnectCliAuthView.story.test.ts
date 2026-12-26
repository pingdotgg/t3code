import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Component from "effect/ui/Component";
import * as Story from "effect/ui/testing/Story";

import {
  ConnectCliAuthMessage,
  ConnectCliAuthView,
  OpenCliSignIn,
  ReadCliAuthorizeRequest,
} from "./ConnectCliAuthView.ts";

const request = { state: "s1", challenge: "c1", loopbackPort: 4567 };
const signedOut = { status: "signed-out" as const, account: null };

it.effect("waits for the link's request before it asks to sign in", () =>
  Effect.gen(function* () {
    const s = yield* Story.make(ConnectCliAuthView, {});
    // Signed out before the hash was read: nothing to sign in for yet.
    s.keepPending(ReadCliAuthorizeRequest).send(
      ConnectCliAuthMessage.ReceivedCloudAuth({ auth: signedOut }),
    );
    assert.isFalse(s.model.signInOpened);
    s.resolve(ReadCliAuthorizeRequest, ConnectCliAuthMessage.ReadAuthorizeRequest({ request }));
    assert.isTrue(s.model.signInOpened);
    s.expectExact(OpenCliSignIn.make({ request })).resolve(OpenCliSignIn, Component.noop);
  }),
);

it.effect("a link without a request says so instead of signing in", () =>
  Effect.gen(function* () {
    const s = yield* Story.make(ConnectCliAuthView, {});
    s.resolve(
      ReadCliAuthorizeRequest,
      ConnectCliAuthMessage.ReadAuthorizeRequest({ request: null }),
    )
      .send(ConnectCliAuthMessage.ReceivedCloudAuth({ auth: signedOut }))
      .expectNone();
    assert.isTrue(s.model.requestRead);
    assert.isFalse(s.model.signInOpened);
  }),
);
