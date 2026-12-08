import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import { parseCustomFrontend } from "./DesktopCustomFrontend.ts";

describe("parseCustomFrontend", () => {
  // The renderer holds the preload bridge, so a remote origin would get the app's full trust.
  it.effect("accepts only loopback dev servers and absolute folders", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const tag = (value: string) => parseCustomFrontend(value, path)._tag;

      assert.equal(tag("http://127.0.0.1:5799/some/path"), "DevServer");
      assert.equal(tag("http://localhost:5799"), "DevServer");
      assert.equal(tag("http://[::1]:5799"), "DevServer");
      assert.equal(tag("/tmp/build"), "Directory");
      assert.equal(tag("http://192.168.1.10:5799"), "DesktopCustomFrontendInvalidError");
      assert.equal(tag("https://evil.example"), "DesktopCustomFrontendInvalidError");
      assert.equal(tag("http://localhost.evil.example"), "DesktopCustomFrontendInvalidError");
      assert.equal(tag("relative/dist"), "DesktopCustomFrontendInvalidError");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
