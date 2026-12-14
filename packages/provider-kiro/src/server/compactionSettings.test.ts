import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import { resolveKiroHome } from "./compactionSettings.ts";

describe("resolveKiroHome", () => {
  it.effect("falls back to ~/.kiro for missing, relative, home, root and ancestor values", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const home = path.resolve(path.sep, "home", "tester");
      const root = path.parse(home).root;
      const expected = path.join(home, ".kiro");
      for (const configuredKiroHome of [
        undefined,
        "",
        "relative/home",
        home,
        root,
        path.dirname(home),
      ]) {
        expect(yield* resolveKiroHome({ configuredKiroHome, homeDirectory: home })).toBe(expected);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps an ordinary absolute profile directory", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const home = path.resolve(path.sep, "home", "tester");
      const profile = path.join(path.parse(home).root, "srv", "kiro-home");
      expect(yield* resolveKiroHome({ configuredKiroHome: profile, homeDirectory: home })).toBe(
        profile,
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
