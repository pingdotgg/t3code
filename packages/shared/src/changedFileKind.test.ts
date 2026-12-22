import { describe, expect, it } from "vite-plus/test";

import { classifyChangedFile } from "./changedFileKind.ts";

describe("classifyChangedFile", () => {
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
    ["codex-rs/core/src/session/tests.rs", "tests"],
    ["clang/unittests/Format/FormatTestComments.cpp", "tests"],
    ["src/host/ut_host/SearchTests.cpp", "tests"],
    ["fml/memory/weak_ptr_unittest.cc", "tests"],
    ["lldb/source/Utility/FileSpec.cpp", "code"],
    ["test/fixtures/pr.json", "mocks"],
    ["src/MockTransport.ts", "mocks"],
    ["pnpm-lock.yaml", "generated"],
    ["convex/_generated/api.d.ts", "generated"],
    ["src/agent.eval.ts", "tests"],
    ["packages/parser/test.js", "tests"],
    ["src/Spec.TSX", "tests"],
    ["scripts/test.json", "code"],
    ["src/latest.ts", "code"],
    ["__mocks__/Button.stories.tsx", "mocks"],
    ["README.md", "docs"],
    ["README", "docs"],
    ["packages/example/CHANGELOG", "docs"],
    ["LICENCE", "docs"],
    ["__fixtures__/README", "mocks"],
    ["src/License.ts", "code"],
    ["bin/readme-tool", "code"],
  ] as const)("%s is %s", (path, kind) => {
    expect(classifyChangedFile(path)).toBe(kind);
  });
});
