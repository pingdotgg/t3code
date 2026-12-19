import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { loadDiffs } from "./pierreDiff.ts";

it.effect("CUDA and upper-case file names get their language's colours, as apps/web (#51146)", () =>
  Effect.gen(function* () {
    const diffs = yield* loadDiffs;
    expect(diffs.getFiletypeFromFileName("kernel.cu")).toBe("cuda");
    expect(diffs.getFiletypeFromFileName("kernel.cuh")).toBe("cuda");
    expect(diffs.getFiletypeFromFileName("MAIN.PY")).toBe("python");
  }),
);
