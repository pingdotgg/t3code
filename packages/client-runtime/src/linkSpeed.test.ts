import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

import * as Story from "../testkit/story/Story.ts";
import { linkLooksSlow } from "./clock.ts";

const box = Story.Host.define("env-link-speed", {
  label: "Link Speed",
  httpBaseUrl: "https://link-speed.example.test",
  dpopEnabled: true,
});

it.effect("a busy host on a fast link does not make the link look slow", () => {
  const gate = Deferred.makeUnsafe<void>();
  return Story.make({
    name: "busy-host",
    initialCloudAccount: { accountId: "account-1" },
    hosts: [box],
  })(
    Story.do("hold the first answer", (state) => state.host(box).setDeferInitialConfig(gate)),
    Story.Relay.linkHost(box),
    Story.Client.registerRelay(box),
    ...Array.from({ length: 20 }, () => Story.advance("50 millis")),
    Story.advance("600 millis"),
    Story.do("answer", () => void Deferred.doneUnsafe(gate, Effect.void)),
    Story.advance("10 millis"),
    Story.do("the link is not slow", () => {
      expect(linkLooksSlow()).toBe(false);
    }),
  );
});
