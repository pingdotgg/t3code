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
    ["test/fixtures/pr.json", "mocks"],
    ["src/MockTransport.ts", "mocks"],
    ["src/__snapshots__/view.test.ts.snap", "mocks"],
    ["src/api.mock.ts", "mocks"],
    ["packages/riptech/stripe/testing/stripe.fixtures.ts", "mocks"],
    ["packages/riptech/data-table/src/components/data-table.fixtures.tsx", "mocks"],
    ["packages/artelo/open-api/testing/zod-issues.fixtures.ts", "mocks"],
    ["packages/riptech/test-utils/src/wait-until.fixtures.test.ts", "tests"],
    ["src/fixture.ts", "mocks"],
    ["src/fixture-user.ts", "mocks"],
    ["src/fixtures/user.json", "mocks"],
    ["src/__fixtures__/user.json", "mocks"],
    ["src/mock-procedures.ts", "mocks"],
    ["src/request.stub.ts", "mocks"],
    ["src/fakes/clock.ts", "mocks"],
    ["src/mockServer.ts", "mocks"],
    ["pkg/testdata/input.txt", "mocks"],
    ["pnpm-lock.yaml", "generated"],
    ["convex/_generated/api.d.ts", "generated"],
    ["src/agent.eval.ts", "tests"],
    ["__mocks__/Button.stories.tsx", "mocks"],
    ["README.md", "docs"],
  ] as const)("%s is %s", (path, kind) => {
    expect(classifyChangedFile(path)).toBe(kind);
  });
});
