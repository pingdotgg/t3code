import type { FileDiffMetadata } from "@pierre/diffs";
import { describe, expect, it } from "vite-plus/test";

import {
  assessFile,
  assessFiles,
  flaggedPaths,
  signalKey,
  type FileRiskAssessment,
  type RiskSignalId,
} from "./riskSignals";

function file(
  name: string,
  additions: ReadonlyArray<string> = [],
  deletions: ReadonlyArray<string> = [],
  overrides: { contextLines?: ReadonlyArray<string> } = {},
): FileDiffMetadata {
  const additionLines = [...additions, ...(overrides.contextLines ?? [])].map((line) => `${line}\n`);
  const deletionLines = deletions.map((line) => `${line}\n`);
  const contextCount = overrides.contextLines?.length ?? 0;
  const hunkContent = [
    ...(deletions.length > 0
      ? [
          {
            type: "change",
            deletions: deletions.length,
            deletionLineIndex: 0,
            additions: 0,
            additionLineIndex: 0,
          },
        ]
      : []),
    ...(additions.length > 0
      ? [
          {
            type: "change",
            deletions: 0,
            deletionLineIndex: 0,
            additions: additions.length,
            additionLineIndex: 0,
          },
        ]
      : []),
    ...(contextCount > 0
      ? [
          {
            type: "context",
            lines: contextCount,
            additionLineIndex: additions.length,
            deletionLineIndex: deletions.length,
          },
        ]
      : []),
  ];
  return {
    name,
    type: "change",
    isPartial: false,
    hunks: [
      {
        collapsedBefore: 0,
        additionStart: 1,
        additionCount: additions.length + contextCount,
        additionLines: additions.length,
        additionLineIndex: 0,
        deletionStart: 1,
        deletionCount: deletions.length + contextCount,
        deletionLines: deletions.length,
        deletionLineIndex: 0,
        hunkContent,
        splitLineStart: 0,
        splitLineCount: 0,
        unifiedLineStart: 0,
        unifiedLineCount: 0,
      },
    ],
    additionLines,
    deletionLines,
    additionCharacterCount: additionLines.reduce((total, line) => total + line.length, 0),
    deletionCharacterCount: deletionLines.reduce((total, line) => total + line.length, 0),
    splitLineCount: 0,
    unifiedLineCount: 0,
  } as FileDiffMetadata;
}

function ids(assessment: FileRiskAssessment): ReadonlyArray<RiskSignalId> {
  return assessment.signals.map((signal) => signal.id);
}

describe("assessFile", () => {
  it("does not flag a harmless file", () => {
    const assessment = assessFile(file("src/lib/math.ts", ["const sum = a + b;"]));
    expect(assessment.level).toBe("none");
    expect(assessment.signals).toEqual([]);
    expect(assessment.path).toBe("src/lib/math.ts");
  });

  it("flags a lockfile change with an explainable reason", () => {
    const assessment = assessFile(file("pnpm-lock.yaml", ["  /lodash@4.17.21:"]));
    expect(assessment.level).not.toBe("none");
    expect(ids(assessment)).toContain("lockfile");
    expect(assessment.signals.every((signal) => signal.reason.length > 0)).toBe(true);
  });

  it("flags a dependency manifest change", () => {
    const assessment = assessFile(file("package.json", ['    "left-pad": "^1.3.0"']));
    expect(assessment.level).toBe("high");
    expect(ids(assessment)).toContain("dependency-manifest");
  });

  it("flags auth, secret, and permission changes", () => {
    const assessment = assessFile(file("src/config.ts", ["const apiKey = process.env.API_KEY;"]));
    expect(ids(assessment)).toContain("auth-crypto-permission");
    expect(assessment.level).toBe("high");
  });

  it("flags shell execution and network calls", () => {
    const assessment = assessFile(
      file("scripts/setup.ts", ['execSync("git status")', 'await fetch("https://example.com")']),
    );
    expect(ids(assessment)).toContain("shell-exec");
    expect(ids(assessment)).toContain("network");
    expect(assessment.level).toBe("high");
  });

  it("flags a broad regex but not ordinary multiplication", () => {
    expect(ids(assessFile(file("src/utils.ts", ["const m = text.match(/.*/);"])))).toContain(
      "broad-regex",
    );
    const harmless = assessFile(file("src/geometry.ts", ["const area = width * height;"]));
    expect(ids(harmless)).not.toContain("broad-regex");
    expect(harmless.level).toBe("none");
  });

  it("flags generated and vendored paths", () => {
    const assessment = assessFile(file("dist/bundle.js", ["var a = 1;"]));
    expect(ids(assessment)).toContain("generated-file");
    expect(assessment.level).toBe("low");
  });

  it("flags an unusually large diff but not a modest one", () => {
    const large = assessFile(file("src/big.ts", Array.from({ length: 500 }, (_, i) => `line ${i}`)));
    expect(ids(large)).toContain("large-diff");

    const modest = assessFile(file("src/big.ts", Array.from({ length: 40 }, (_, i) => `line ${i}`)));
    expect(ids(modest)).not.toContain("large-diff");
    expect(modest.level).toBe("none");
  });

  it("does not flag removed code as newly introduced risk", () => {
    const assessment = assessFile(file("src/config.ts", [], ["const password = 'hunter2';"]));
    expect(ids(assessment)).not.toContain("auth-crypto-permission");
    expect(assessment.level).toBe("none");
  });

  it("does not treat unchanged context lines as new risk", () => {
    const assessment = assessFile(
      file("src/app.ts", ["const x = 1;"], [], { contextLines: ['execSync("context only")'] }),
    );
    expect(ids(assessment)).not.toContain("shell-exec");
    expect(assessment.level).toBe("none");
  });

  it("stops flagging a dismissed signal", () => {
    const original = assessFile(file("pnpm-lock.yaml", ["  /lodash@4.17.21:"]));
    const key = original.signals[0]!.key;
    expect(key).toBe(signalKey("pnpm-lock.yaml", "lockfile"));

    const dismissed = assessFile(file("pnpm-lock.yaml", ["  /lodash@4.17.21:"]), {
      dismissed: new Set([key]),
    });
    expect(dismissed.level).toBe("none");
    expect(dismissed.signals).toEqual([]);
  });
});

describe("assessFiles", () => {
  it("orders files by descending risk and excludes clear files from the walkthrough", () => {
    const assessments = assessFiles([
      file("src/lib/math.ts", ["const sum = a + b;"]),
      file("pnpm-lock.yaml", ["  /lodash@4.17.21:"]),
      file("src/app.ts", ['execSync("git status")']),
      file("package.json", ['    "left-pad": "^1.3.0"']),
    ]);

    const levels = assessments.map((assessment) => assessment.level);
    const rank = { none: 0, low: 1, medium: 2, high: 3 };
    expect(levels).toEqual([...levels].toSorted((a, b) => rank[b] - rank[a]));
    expect(levels[0]).toBe("high");
    expect(levels.at(-1)).toBe("none");
    expect(flaggedPaths(assessments)).toEqual(["package.json", "src/app.ts", "pnpm-lock.yaml"]);
  });

  it("gives every signal a stable key and a non-empty reason", () => {
    const assessment = assessFile(
      file("src/app.ts", [
        'execSync("git status")',
        'await fetch("https://example.com")',
        "const m = s.match(/.*/);",
      ]),
    );
    const keys = assessment.signals.map((signal) => signal.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(assessment.signals.every((signal) => signal.reason.trim().length > 0)).toBe(true);
  });
});
