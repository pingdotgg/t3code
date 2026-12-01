import { describe, expect, it } from "vite-plus/test";

import { classifyChangedFile } from "./changedFileKind.ts";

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
    ["Package.resolved", "generated"],
    ["ios/App.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved", "generated"],
    [".terraform.lock.hcl", "generated"],
    ["go.work.sum", "generated"],
    ["Cartfile.resolved", "generated"],
    ["src/package.resolved.ts", "code"],
    ["convex/_generated/api.d.ts", "generated"],
    ["src/Client.Generated.cs", "generated"],
    ["dist/app.MIN.JS", "generated"],
    ["src/agent.eval.ts", "tests"],
    ["src/Button.cy.tsx", "tests"],
    ["config/locales/devise.cy.yml", "code"],
    ["src/format.test-d.ts", "tests"],
    ["src/format.spec-d.ts", "tests"],
    ["src/format.d.ts", "code"],
    ["docs/api.spec-d.md", "docs"],
    ["evals/title-generation.ts", "tests"],
    ["src/Button.stories.tsx", "tests"],
    ["src/Button.stories.ts", "tests"],
    ["src/Button.stories.js", "tests"],
    ["src/Button.stories.jsx", "tests"],
    ["src/Button.stories.mjs", "tests"],
    ["src/Button.stories.svelte", "tests"],
    ["src/Button.stories.mdx", "tests"],
    ["src\\Button.STORIES.TSX", "tests"],
    ["test\\widget.ts", "code"],
    ["test/widget.ts", "tests"],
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
