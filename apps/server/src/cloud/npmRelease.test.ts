import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as NpmRelease from "./npmRelease.ts";

it.effect.each(["latest", "nightly", "0.1.5"])("never offers T3 Code's npm release: %s", (spec) =>
  Effect.gen(function* () {
    const releases = yield* NpmRelease.NpmRelease;
    expect(yield* releases.get({ spec })).toBeNull();
  }).pipe(Effect.provide(NpmRelease.layer)),
);
