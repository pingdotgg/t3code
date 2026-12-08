import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import { parseCustomFrontend } from "./DesktopCustomFrontend.ts";

describe("parseCustomFrontend", () => {
  it.effect("accepts http(s) dev servers and absolute folders only", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const parse = (value: string) => parseCustomFrontend(value, path);

      const lan = parse("http://192.168.1.10:5799/some/path");
      assert.deepEqual(lan, { _tag: "DevServer", origin: new URL("http://192.168.1.10:5799") });
      assert.equal(parse("https://desk.example.ts.net:7305")._tag, "DevServer");
      assert.equal(parse("/tmp/build")._tag, "Directory");
      assert.equal(parse("file:///tmp/build")._tag, "DesktopCustomFrontendInvalidError");
      assert.equal(parse("javascript:alert(1)")._tag, "DesktopCustomFrontendInvalidError");
      assert.equal(parse("relative/dist")._tag, "DesktopCustomFrontendInvalidError");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
