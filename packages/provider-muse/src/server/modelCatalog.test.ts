import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { MuseSettings } from "../settings.ts";
import {
  museModelCapabilities,
  probeMuseHost,
  resolveMuseReasoningEffort,
} from "./modelCatalog.ts";
import type { MuseSdkHost } from "./sdk.ts";

const settings = Schema.decodeSync(MuseSettings);

describe("Muse model catalog", () => {
  it("normalizes saved and implicit efforts against the selected model before dispatch", () => {
    const fallback = museModelCapabilities();
    expect(resolveMuseReasoningEffort(fallback, undefined)).toBe("high");
    expect(resolveMuseReasoningEffort(fallback, "max")).toBe("max");
    expect(resolveMuseReasoningEffort(fallback, "ultra")).toBe("high");
    const restricted = museModelCapabilities({ variants: ["xhigh"] });
    expect(resolveMuseReasoningEffort(restricted, undefined)).toBe("xhigh");
    expect(resolveMuseReasoningEffort(restricted, "low")).toBe("xhigh");
    expect(
      resolveMuseReasoningEffort(museModelCapabilities({ variants: [] }), "max"),
    ).toBeUndefined();
    expect(resolveMuseReasoningEffort(undefined, "max")).toBe("max");
  });

  it.effect("returns the models when account/read never answers", () =>
    Effect.gen(function* () {
      let markAccountRequested = () => {};
      const accountRequested = new Promise<void>((resolve) => {
        markAccountRequested = resolve;
      });
      const host: MuseSdkHost = {
        initializeResult: { grantedCapabilities: [] },
        connection: {
          request: async (method) => {
            if (method !== "account/read") {
              return {
                providerId: "meta",
                models: [
                  {
                    modelId: "muse-wonder-1.0",
                    displayLabel: "",
                    providerId: "meta",
                    isDefault: true,
                  },
                ],
              };
            }
            markAccountRequested();
            return new Promise<never>(() => {});
          },
          command: async () => ({}),
          mintCommandId: () => "test-command",
          onNotification: () => {},
          onServerRequest: () => {},
          onProtocolError: () => {},
          closed: new Promise(() => {}),
        },
        exited: new Promise(() => {}),
        close: async () => {},
      };
      const probing = yield* probeMuseHost(
        settings({ enabled: true }),
        {},
        undefined,
        async () => host,
      ).pipe(Effect.scoped, Effect.forkChild);

      yield* Effect.promise(() => accountRequested);
      yield* TestClock.adjust("2 seconds");
      const { models, account } = yield* Fiber.join(probing);

      expect(models.map((model) => model.slug)).toEqual(["muse-wonder-1.0"]);
      expect(account).toBeUndefined();
    }),
  );
});
