import { describe, expect, it } from "vite-plus/test";

import { classifyChangedFile, summarizeChangedFiles } from "./changedFileKind.ts";

describe("classifyChangedFile", () => {
  it("keeps extensionless repository prose out of code totals in the change breakdown", () => {
    const paths = [
      "README",
      "packages/example/CHANGELOG",
      "LICENSE",
      "NOTICE",
      "AUTHORS",
      "CONTRIBUTING",
      "__fixtures__/README",
      "src/License.ts",
      "bin/readme-tool",
    ];
    const totals = summarizeChangedFiles(
      paths.map((path, index) => ({ path, additions: 1, deletions: index })),
    );
    expect(totals.docs).toEqual({ additions: 6, deletions: 15 });
    expect(totals.mocks).toEqual({ additions: 1, deletions: 6 });
    expect(totals.code).toEqual({ additions: 2, deletions: 15 });
  });
  it.each([
    ["App.xcworkspace/xcshareddata/swiftpm/Package.resolved", "generated"],
    ["go.work.sum", "generated"],
    ["MODULE.bazel.lock", "generated"],
    ["pixi.lock", "generated"],
    ["gen/user_pb.d.ts", "generated"],
    ["proto/user_pb2_grpc.pyi", "generated"],
    ["lib/models/user.freezed.dart", "generated"],
    ["Sources/Proto/user.pb.swift", "generated"],
    ["Sources/Proto/user.grpc.swift", "generated"],
    ["lib/src/user.pbgrpc.dart", "generated"],
    ["api/user.pb.gw.go", "generated"],
    ["api/v1/zz_generated.deepcopy.go", "generated"],
    ["Forms/MainForm.Designer.cs", "generated"],
    ["Models/User.g.cs", "generated"],
    ["obj/MainWindow.g.i.cs", "generated"],
    ["Program.cs", "code"],
    ["Sources/App/GrpcClient.swift", "code"],
    ["src/types.pyi", "code"],
    ["src/contest.py", "code"],
    ["polls/Tests.py", "tests"],
    ["polls/contests.py", "code"],
    ["test/fixtures/pr.json", "mocks"],
    ["src/MockTransport.ts", "mocks"],
    ["pnpm-lock.yaml", "generated"],
    ["convex/_generated/api.d.ts", "generated"],
    ["src/agent.eval.ts", "tests"],
    ["__mocks__/Button.stories.tsx", "mocks"],
    ["README.md", "docs"],
  ] as const)("%s is %s", (path, kind) => {
    expect(classifyChangedFile(path)).toBe(kind);
  });
});
