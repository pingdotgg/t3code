import { expect, it } from "@effect/vitest";

import { makeModelResolver } from "./modelNames.ts";

it("names DeepSeek on OpenCode Go and no other model OpenCode alone lists", () => {
  const resolve = makeModelResolver(new Map([["my-flash", "opencode-go/deepseek-v4-flash"]]), []);

  expect(resolve("opencode-go/deepseek-v4.1-flash", "opencode")).toEqual({
    slug: "opencode-go/deepseek-v4.1-flash",
    name: "DeepSeek V4.1 Flash",
  });
  expect(resolve("opencode-go/deepseek-v4.1-flash-fast")?.name).toBe("DeepSeek V4.1 Flash");
  expect(resolve("my-flash")?.name).toBe("DeepSeek V4 Flash");
  expect(resolve("opencode-go/acme-internal", "opencode")).toBeNull();
});
