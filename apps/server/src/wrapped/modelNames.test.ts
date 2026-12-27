import { WRAPPED_OPENCODE_GO_NAMES } from "@t3tools/shared/wrappedReport";
import { expect, it } from "@effect/vitest";

import { makeModelResolver } from "./modelNames.ts";

it("names the models OpenCode publishes for Go and no other model OpenCode alone lists", () => {
  const resolve = makeModelResolver(new Map([["my-flash", "opencode-go/deepseek-v4-flash"]]), []);

  expect(resolve("opencode-go/deepseek-v4.1-flash", "opencode")).toEqual({
    slug: "opencode-go/deepseek-v4.1-flash",
    name: "DeepSeek V4.1 Flash",
  });
  expect(resolve("opencode-go/deepseek-v4.1-flash-fast")?.name).toBe("DeepSeek V4.1 Flash");
  expect(resolve("opencode-go/kimi-k3")?.name).toBe("Kimi K3");
  expect(resolve("my-flash")?.name).toBe("DeepSeek V4 Flash");
  expect(resolve("opencode-go/acme-internal", "opencode")).toBeNull();
});

it("has one name for a Go model whether the manifest or the Go list names it", () => {
  const resolve = makeModelResolver(new Map(), []);

  for (const [id, name] of Object.entries(WRAPPED_OPENCODE_GO_NAMES)) {
    expect(resolve(`opencode-go/${id}`)?.name, id).toBe(name);
  }
});
