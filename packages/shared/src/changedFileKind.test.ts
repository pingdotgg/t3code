import { describe, expect, it } from "vite-plus/test";

import { classifyChangedFile } from "./changedFileKind.ts";

describe("classifyChangedFile", () => {
  it.each([
    ["src/contest.py", "code"],
    ["test/fixtures/pr.json", "mocks"],
    ["src/MockTransport.ts", "mocks"],
    ["pnpm-lock.yaml", "generated"],
    ["convex/_generated/api.d.ts", "generated"],
    ["src/agent.eval.ts", "tests"],
    ["__mocks__/Button.stories.tsx", "mocks"],
    ["requests/health.bru", "tests"],
    ["requests/health.BRU", "tests"],
    ["requests/health.bru.json", "code"],
    ["bruno/opencollection.yml", "tests"],
    ["api/.bruno/collection/environments/local.yaml", "tests"],
    ["api/BRUNO/collection/setup.js", "tests"],
    ["api\\BRUNO\\collection\\setup.js", "code"],
    ["bruno/bruno.json", "tests"],
    ["api/bruno/collection/package.json", "tests"],
    [".bruno/README.md", "tests"],
    ["api/bruno-backup/request.yml", "code"],
    ["api/.bruno-backup/lib/setup.js", "code"],
    ["api/opencollection.yml", "code"],
    [".bruno/collection/fixtures/payload.yaml", "mocks"],
    ["bruno/fixtures/request.bru", "mocks"],
    ["bruno/fixtures/pnpm-lock.yaml", "generated"],
    ["bruno/lib/client.generated.js", "generated"],
    ["README.md", "docs"],
  ] as const)("%s is %s", (path, kind) => {
    expect(classifyChangedFile(path)).toBe(kind);
  });
});
