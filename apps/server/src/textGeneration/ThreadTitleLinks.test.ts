import { SourceControlProviderKind } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { SourceControlProviderError } from "@t3tools/contracts";
import { resolveThreadTitleLinks } from "./ThreadTitleLinks.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";

const layerRegistry = Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry);
const encodeSubject = Schema.encodeSync(
  Schema.fromJsonString(Schema.Struct({ title: Schema.String, body: Schema.String })),
);

it.effect(
  "uses provider-selected links, deduplicates anchors, and bounds lookups and summaries",
  () =>
    Effect.gen(function* () {
      const calls: string[] = [];
      const result = yield* resolveThreadTitleLinks({
        cwd: "/tmp/project",
        message:
          "https://docs.test/guide **HTTPS://forge.test/change/1**: 看看 https://forge.test/change/1。 https://forge.test/change/1，然后 （https://forge.test/change/1） [hTtPs://forge.test/change/1] HTTPS://forge.test/change/1#discussion HTTPS://forge.test/change/1?view=full `hTtPs://forge.test/change/2` hTtPs://forge.test/change/2. https://forge.test/change/3",
      }).pipe(
        Effect.provide(
          layerRegistry({
            resolveLink: ({ url, cwd }) =>
              Effect.succeed(
                url.host === "forge.test"
                  ? Effect.sync(() => {
                      expect(cwd).toBe("/tmp/project");
                      calls.push(url.href);
                      // Change 1 puts an emoji across each limit; change 2 ends one inside it.
                      const pad = url.pathname.endsWith("/1") ? 0 : 1;
                      return {
                        title: `${"t".repeat(299 - pad)}🚀${"t".repeat(100)}`,
                        body: `${"b".repeat(1_199 - pad)}🚀${"b".repeat(800)}`,
                      };
                    })
                  : undefined,
              ),
          }),
        ),
      );
      expect(calls).toEqual(["https://forge.test/change/1", "https://forge.test/change/2"]);
      expect(result).toBe(
        [
          `${calls[0]}\n${encodeSubject({ title: "t".repeat(299), body: "b".repeat(1_199) })}`,
          `${calls[1]}\n${encodeSubject({ title: `${"t".repeat(298)}🚀`, body: `${"b".repeat(1_198)}🚀` })}`,
        ].join("\n\n"),
      );
    }),
);

it.effect("keeps lookup and driver failures out of generation and skips unlinked messages", () =>
  Effect.gen(function* () {
    expect(yield* resolveThreadTitleLinks({ cwd: "/tmp", message: "Fix pairing" })).toBeUndefined();
    expect(
      yield* resolveThreadTitleLinks({ cwd: "/tmp", message: "https://broken.test/change/1" }),
    ).toBeUndefined();
    const slow = yield* resolveThreadTitleLinks({
      cwd: "/tmp",
      message: "https://slow.test/change/1",
    }).pipe(Effect.forkChild);
    yield* TestClock.adjust("3 seconds");
    expect(yield* Fiber.join(slow)).toBeUndefined();
    expect(
      yield* resolveThreadTitleLinks({ cwd: "/tmp", message: "https://forge.test/change/1" }),
    ).toContain("unavailable");
    expect(
      yield* resolveThreadTitleLinks({ cwd: "/tmp", message: "https://forge。test/change/1" }),
    ).toBe("https://forge.test/change/1: unavailable");
    expect(
      yield* resolveThreadTitleLinks({ cwd: "/tmp", message: "https://forge。test\\change\\1" }),
    ).toBe("https://forge.test/change/1: unavailable");
    expect(
      yield* resolveThreadTitleLinks({
        cwd: "/tmp",
        message: "看看 https://forge。test/change/1。 （https://forge。test\\change\\1）",
      }),
    ).toBe("https://forge.test/change/1: unavailable");
    expect(
      yield* resolveThreadTitleLinks({
        cwd: "/tmp",
        message: "|https://forge.test/change/1|Open|",
      }),
    ).toBe("https://forge.test/change/1: unavailable");
  }).pipe(
    Effect.provide(
      layerRegistry({
        resolveLink: ({ url }) =>
          url.host === "broken.test"
            ? Effect.die(new Error("driver failed to load"))
            : url.host === "slow.test"
              ? Effect.never
              : Effect.succeed(
                  Effect.fail(
                    new SourceControlProviderError({
                      provider: SourceControlProviderKind.make("unknown"),
                      operation: "resolveLink",
                      cwd: "/tmp",
                      detail: "Unavailable",
                    }),
                  ),
                ),
      }),
    ),
  ),
);
