import { describe, expect, it } from "vite-plus/test";

import { classifyChangedFile, summarizeChangedFiles } from "./changedFileKind.ts";

describe("classifyChangedFile", () => {
  it.each([
    ["App.xcworkspace/xcshareddata/swiftpm/Package.resolved", "generated"],
    ["go.work.sum", "generated"],
    ["MODULE.bazel.lock", "generated"],
    ["pixi.lock", "generated"],
    ["gen/user_pb.d.ts", "generated"],
    ["auto-imports.d.ts", "generated"],
    ["lib/router.gr.dart", "generated"],
    ["lib/l10n/app_localizations_zh.dart", "generated"],
    ["lib/l10n/app_localizations_fil.dart", "generated"],
    ["lib/google/cloud/speech/v1/cloud_speech_pb.rb", "generated"],
    ["proto/user_pb2_grpc.pyi", "generated"],
    ["lib/models/user.freezed.dart", "generated"],
    ["Sources/Proto/user.pb.swift", "generated"],
    ["Sources/Proto/user.grpc.swift", "generated"],
    ["lib/src/user.pbgrpc.dart", "generated"],
    ["api/user.pb.gw.go", "generated"],
    ["api/v1/zz_generated.deepcopy.go", "generated"],
    ["Forms/MainForm.Designer.cs", "generated"],
    ["Forms/MainForm.Designer.vb", "generated"],
    ["Models/User.g.cs", "generated"],
    ["obj/MainWindow.g.i.cs", "generated"],
    ["Program.cs", "code"],
    ["Sources/App/GrpcClient.swift", "code"],
    ["src/types.pyi", "code"],
    ["lib/l10n/app_localizations.dart", "code"],
    ["lib/l10n/app_localizations_api.dart", "code"],
    ["lib/l10n/app_localizations_io.dart", "code"],
    ["src/contest.py", "code"],
    ["polls/Tests.py", "tests"],
    ["polls/contests.py", "code"],
    ["codex-rs/core/src/session/tests.rs", "tests"],
    ["src/host/ut_host/SearchTests.cpp", "tests"],
    ["Source/WebCore/svg/SVGTests.cpp", "code"],
    ["lldb/source/Utility/FileSpec.cpp", "code"],
    ["operator-api/src/main/java/org/apache/flink/api/spec/JobSpec.java", "code"],
    ["persistence-tck/src/main/scala/akka/persistence/journal/JournalSpec.scala", "tests"],
    ["clang/unittests/Format/FormatTestComments.cpp", "tests"],
    ["exercises/practice/bob/BobTests.vb", "tests"],
    ["src/Latest.vb", "code"],
    ["exercises/practice/bob/BobTests.fs", "tests"],
    ["unittests/README.md", "docs"],
    ["docs/python_unittest.md", "docs"],
    ["docs/payments.spec.md", "docs"],
    ["design/api.spec.rst", "docs"],
    ["src/payments.spec.ts", "tests"],
    [".kiro/specs/login/requirements.md", "docs"],
    ["spec/models/user_spec_helper.rb", "tests"],
    ["spec/openapi.yaml", "code"],
    ["spec/dummy/spec/openapi.yaml", "tests"],
    ["spec/swagger.json", "code"],
    ["test/fixtures/pr.json", "mocks"],
    ["src/MockTransport.ts", "mocks"],
    ["pnpm-lock.yaml", "generated"],
    ["convex/_generated/api.d.ts", "generated"],
    ["db/schema.rb", "generated"],
    ["db/queue_structure.sql", "generated"],
    ["app/models/schema.rb", "code"],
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
    ["crates/bevy_ecs/LICENSE-APACHE", "docs"],
    ["bin/license-check", "code"],
    ["__fixtures__/README", "mocks"],
    ["src/License.ts", "code"],
    ["bin/readme-tool", "code"],
  ] as const)("%s is %s", (path, kind) => {
    expect(classifyChangedFile(path)).toBe(kind);
  });
});

describe("summarizeChangedFiles", () => {
  it("counts app_localizations.dart as generated only beside a changed language file", () => {
    const breakdown = summarizeChangedFiles(
      [
        "lib/l10n/app_localizations.dart",
        "lib/l10n/app_localizations_en.dart",
        "lib/l10n/z.dart",
        "lib/i18n/app_localizations.dart",
        "lib/i18n/app_localizations_api.dart",
      ].map((path) => ({ path, additions: 1, deletions: 0 })),
    );
    expect(breakdown.generated.additions).toBe(2);
    expect(breakdown.code.additions).toBe(3);
  });
});
