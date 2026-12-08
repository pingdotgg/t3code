import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import { isUnencryptedNetworkUrl, parseCustomFrontend } from "./DesktopCustomFrontend.ts";

describe("parseCustomFrontend", () => {
  it.effect("accepts local/LAN/tailnet http(s) servers and absolute or ~/ folders only", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const parse = (value: string) => parseCustomFrontend(value, path, "/Users/alice");

      const lan = parse("http://192.168.1.10:5799/some/path");
      assert.deepEqual(lan, { _tag: "DevServer", origin: new URL("http://192.168.1.10:5799") });
      assert.equal(parse("https://desk.example.ts.net:7305")._tag, "DevServer");
      assert.equal(parse("http://box.lan:5733")._tag, "DevServer");
      assert.equal(parse("/tmp/build")._tag, "Directory");
      assert.deepEqual(parse("~/projects/t3code/apps/web/dist"), {
        _tag: "Directory",
        path: path.resolve("/Users/alice/projects/t3code/apps/web/dist"),
      });

      assert.equal(parse("https://evil.example.com")._tag, "DesktopCustomFrontendInvalidError");
      assert.equal(parse("http://0.0.0.0:5733")._tag, "DesktopCustomFrontendInvalidError");
      assert.equal(parse("http://127.0.0.1:0")._tag, "DesktopCustomFrontendInvalidError");
      assert.equal(parse("file:///tmp/build")._tag, "DesktopCustomFrontendInvalidError");
      assert.equal(parse("javascript:alert(1)")._tag, "DesktopCustomFrontendInvalidError");
      assert.equal(parse("relative/dist")._tag, "DesktopCustomFrontendInvalidError");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("isUnencryptedNetworkUrl", () => {
  it("flags plain http on LAN hosts but not loopback, tailnet, or https", () => {
    assert.isTrue(isUnencryptedNetworkUrl(new URL("http://192.168.1.10:5799")));
    assert.isTrue(isUnencryptedNetworkUrl(new URL("http://box.lan:5799")));
    assert.isFalse(isUnencryptedNetworkUrl(new URL("http://127.0.0.1:5799")));
    assert.isFalse(isUnencryptedNetworkUrl(new URL("http://localhost:5799")));
    assert.isFalse(isUnencryptedNetworkUrl(new URL("http://100.101.102.103:5799")));
    assert.isFalse(isUnencryptedNetworkUrl(new URL("http://desk.example.ts.net:5799")));
    assert.isFalse(isUnencryptedNetworkUrl(new URL("https://192.168.1.10:5799")));
  });
});
