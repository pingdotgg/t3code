import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";

import { hostFileImageDimensionsKey } from "./imageDimensionsCacheKey.ts";

const environmentId = EnvironmentId.make("env-1");

describe("hostFileImageDimensionsKey", () => {
  it("keeps the same path in different threads and draft folders apart", () => {
    const keys = [
      hostFileImageDimensionsKey(environmentId, {
        _tag: "media-file",
        threadId: ThreadId.make("thread-1"),
        path: "docs/a.png",
      }),
      hostFileImageDimensionsKey(environmentId, {
        _tag: "media-file",
        threadId: ThreadId.make("thread-2"),
        path: "docs/a.png",
      }),
      hostFileImageDimensionsKey(environmentId, {
        _tag: "draft-workspace-file",
        cwd: "/repo-a",
        path: "docs/a.png",
      }),
      hostFileImageDimensionsKey(environmentId, {
        _tag: "draft-workspace-file",
        cwd: "/repo-b",
        path: "docs/a.png",
      }),
    ];
    expect(new Set(keys).size).toBe(keys.length);
  });
});
