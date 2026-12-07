import { assert, it } from "@effect/vitest";

import { isPushServiceEndpoint } from "./webPush.ts";

it("takes subscriptions only at the browsers' push services", () => {
  for (const endpoint of [
    "https://fcm.googleapis.com/fcm/send/abc:def",
    "https://updates.push.services.mozilla.com/wpush/v2/x",
    "https://web.push.apple.com/QH",
    "https://wns2-db5p.notify.windows.com/w/?token=x",
  ]) {
    assert.isTrue(isPushServiceEndpoint(endpoint), endpoint);
  }
  for (const endpoint of [
    "https://nas.internal.example/push",
    "https://localhost/push",
    "https://fcm.googleapis.com.example.com/x",
    "https://fcm.googleapis.com:8443/x",
    "http://fcm.googleapis.com/x",
    "not a url",
  ]) {
    assert.isFalse(isPushServiceEndpoint(endpoint), endpoint);
  }
});
