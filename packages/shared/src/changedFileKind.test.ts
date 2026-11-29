import { describe, expect, it } from "vite-plus/test";

import { classifyChangedFile, summarizeChangedFiles } from "./changedFileKind.ts";

describe("classifyChangedFile", () => {
  it.each([
    ["src/contest.py", "code"],
    ["test/fixtures/pr.json", "mocks"],
    ["src/MockTransport.ts", "mocks"],
    ["src/FakeClock.ts", "mocks"],
    ["src/Foo.Mock.ts", "mocks"],
    ["src/Mockup.ts", "code"],
    ["src/Stubborn.ts", "code"],
    ["pnpm-lock.yaml", "generated"],
    ["convex/_generated/api.d.ts", "generated"],
    ["src/Client.Generated.cs", "generated"],
    ["dist/app.MIN.JS", "generated"],
    ["src/agent.eval.ts", "tests"],
    ["evals/title-generation.ts", "tests"],
    ["src/Button.stories.tsx", "tests"],
    ["src/Button.stories.ts", "tests"],
    ["src/Button.stories.js", "tests"],
    ["src/Button.stories.jsx", "tests"],
    ["src/Button.stories.mjs", "tests"],
    ["src/Button.stories.svelte", "tests"],
    ["src/Button.stories.mdx", "tests"],
    ["src\\Button.STORIES.TSX", "tests"],
    ["src\\__tests__\\app.ts", "tests"],
    ["src/Button.stories.generated.ts", "generated"],
    ["__mocks__/Button.stories.tsx", "mocks"],
    ["src/stories.ts", "code"],
    ["src/stories/Button.tsx", "code"],
    [".storybook/main.ts", "code"],
    ["src/transport_tests.rs", "tests"],
    ["src/latest_tests_helper.rs", "code"],
    ["README.md", "docs"],
    ["tests/README.md", "tests"],
  ] as const)("%s is %s", (path, kind) => {
    expect(classifyChangedFile(path)).toBe(kind);
  });
});

describe("Git path separators", () => {
  it("treats a literal backslash in a Git filename as part of the name", () => {
    expect(classifyChangedFile("test\\widget.ts", true)).toBe("code");
    expect(classifyChangedFile("test/widget.ts", true)).toBe("tests");
    expect(
      summarizeChangedFiles([{ path: "test\\widget.ts", additions: 2, deletions: 1 }], true),
    ).toMatchObject({
      code: { additions: 2, deletions: 1 },
      tests: { additions: 0, deletions: 0 },
    });
  });
});
