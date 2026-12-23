import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { acpRegistryAgentEnvironment } from "./adapter.ts";

describe("acpRegistryAgentEnvironment", () => {
  it.effect("keeps the desktop server's ELECTRON_RUN_AS_NODE from the agent and its children", () =>
    Effect.gen(function* () {
      const host = { PATH: "/usr/bin", ELECTRON_RUN_AS_NODE: "1" };

      expect(yield* acpRegistryAgentEnvironment([], host)).toEqual({
        PATH: "/usr/bin",
        ELECTRON_RUN_AS_NODE: undefined,
      });
      expect(
        yield* acpRegistryAgentEnvironment(
          [{ name: "ELECTRON_RUN_AS_NODE", value: "1", sensitive: false }],
          host,
        ),
      ).toMatchObject({ ELECTRON_RUN_AS_NODE: "1" });
    }),
  );
});
