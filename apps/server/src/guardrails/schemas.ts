import * as Schema from "effect/Schema";

export const categories = [
  "code_police_test",
  "fail_closed_trap",
  "unasked_friction",
  "blind_logging",
  "silent_suppression",
] as const;
export const rules = [
  "no-guard-test-files",
  "no-source-scraping-tests",
  "no-exact-api-key-pins",
  "no-banned-imports",
] as const;
export const Category = Schema.Literals(categories);
export const Rule = Schema.Literals(rules);
const value = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(512),
  Schema.isPattern(/\S/u),
);
const list = Schema.Array(value).check(Schema.isMaxLength(64));
export const AuditConfig = Schema.Struct({
  bannedImports: Schema.optionalKey(list),
  protectedPaths: Schema.optionalKey(list),
  ignorePaths: Schema.optionalKey(list),
  extraPatterns: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: value,
        category: Category,
        pattern: value,
        title: value,
        reason: value,
      }),
    ).check(Schema.isMaxLength(32)),
  ),
});
export type AuditConfig = typeof AuditConfig.Type;

const common = {
  repoPath: Schema.optionalKey(
    value.annotate({
      description:
        "Absolute Git directory on this host, e.g. /work/app. Defaults to the calling thread's worktree or project.",
    }),
  ),
  detail: Schema.optionalKey(
    Schema.Literals(["concise", "full"]).annotate({
      description:
        "Output budget, e.g. full for longer evidence or larger rule files. Defaults to concise.",
    }),
  ),
};
const ref = Schema.optionalKey(
  value.annotate({
    description: "Local Git revision, e.g. HEAD~1 or a commit SHA. Omit for the working tree.",
  }),
);
const threadIds = Schema.optionalKey(
  Schema.Array(value).check(Schema.isMaxLength(12)).annotate({
    description:
      'Up to 12 local Hub thread IDs, e.g. ["mcp:abc123"]. Missing threads produce warnings.',
  }),
);
export const ScanInput = Schema.Struct({
  ...common,
  threadIds,
  baseRef: Schema.optionalKey(
    value.annotate({
      description:
        "Base Git revision, e.g. origin/main. Omit both refs for staged and unstaged changes.",
    }),
  ),
  headRef: Schema.optionalKey(
    value.annotate({
      description: "Tip Git revision, e.g. feature/signup. Defaults to HEAD with baseRef.",
    }),
  ),
  mergeBase: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "Compare from the common ancestor, e.g. true for a PR. Defaults to false for base..head.",
    }),
  ),
  paths: Schema.optionalKey(
    list.annotate({
      description: 'Repository-relative path prefixes, e.g. ["src/api"]. Omit for all paths.',
    }),
  ),
  maxFindings: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 })).annotate({
      description: "Maximum candidates, 1 to 200, e.g. 25. Defaults to 50.",
    }),
  ),
});
export const TraceInput = Schema.Struct({
  ...common,
  ref,
  threadIds,
  categories: Schema.optionalKey(
    Schema.Array(Category).check(Schema.isMaxLength(5)).annotate({
      description: 'Focus on scan categories, e.g. ["blind_logging"]. Defaults to all.',
    }),
  ),
  keywords: Schema.optionalKey(
    list.annotate({
      description: 'Additional literal terms from a change, e.g. ["viewAs", "reason"].',
    }),
  ),
  samplePaths: Schema.optionalKey(
    list.annotate({
      description:
        'Changed repository-relative files, e.g. ["app/src/main.ts"], for ancestor instructions.',
    }),
  ),
  skillPaths: Schema.optionalKey(
    list.annotate({
      description:
        'Extra skill files, e.g. ["review/SKILL.md"]. Relative paths use ref, absolute paths read local Markdown.',
    }),
  ),
  findingRefs: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        path: value.annotate({ description: "Repository-relative finding path, e.g. src/api.ts." }),
        line: Schema.Int.check(Schema.isGreaterThan(0)).annotate({
          description: "One-based starting line, e.g. 42.",
        }),
        id: value.annotate({ description: "Detector identifier, e.g. partial-read." }),
        excerpt: Schema.optionalKey(
          Schema.String.check(Schema.isMaxLength(1024)).annotate({
            description: "Short matching code, e.g. if (roster.truncated).",
          }),
        ),
      }),
    )
      .check(Schema.isMaxLength(50))
      .annotate({
        description:
          "Up to 50 scan findings projected to path, line, id and optional excerpt, e.g. a partial-read hit. Extracts related terms.",
      }),
  ),
  maxCauses: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })).annotate({
      description: "Maximum evidence rows, 1 to 100, e.g. 20. Defaults to 30.",
    }),
  ),
});
export const ExportInput = Schema.Struct({
  ...common,
  ref,
  scopePath: Schema.optionalKey(
    value.annotate({
      description:
        "Directory relative to the repository root, e.g. apps/site. Defaults to the root.",
    }),
  ),
  stack: Schema.optionalKey(
    Schema.Literals(["auto", "eslint", "hygiene-sh"]).annotate({
      description:
        "Rule format, e.g. eslint. Default auto looks for a flat ESLint config in scope, otherwise uses shell with Node.",
    }),
  ),
  rules: Schema.optionalKey(
    Schema.Array(Rule).check(Schema.isMinLength(1), Schema.isMaxLength(4)).annotate({
      description:
        'Mechanical rules, e.g. ["no-guard-test-files"]. Defaults to applicable rules except guard filenames, which are opt-in.',
    }),
  ),
  bannedImports: Schema.optionalKey(
    list.annotate({
      description: 'Module specifiers, e.g. ["@/legacy"], merged with .t3/guardrails.json.',
    }),
  ),
  grandfatherExisting: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: "Allow existing files per rule, e.g. false for a clean slate. Defaults to true.",
    }),
  ),
});

const result = { repoPath: Schema.String, truncated: Schema.Boolean, nextStep: Schema.String };
const strings = Schema.Array(Schema.String);
const evidence = { path: Schema.String, line: Schema.Int, excerpt: Schema.String };
export const ScanResult = Schema.Struct({
  ...result,
  diffSpec: Schema.String,
  ignoredFiles: Schema.Int,
  filesScanned: Schema.Int,
  addedLines: Schema.Int,
  defensiveLineRatio: Schema.Number,
  summaryByCategory: Schema.Record(Schema.String, Schema.Int),
  findings: Schema.Array(
    Schema.Struct({
      ...evidence,
      endLine: Schema.Int,
      occurrences: Schema.Int,
      confidence: Schema.Literals(["high", "low"]),
      category: Category,
      id: Schema.String,
      title: Schema.String,
      reason: Schema.String,
    }),
  ),
  protectedHits: Schema.Array(
    Schema.Struct({
      ...evidence,
      change: Schema.Literals(["added", "removed"]),
      disposition: Schema.Literal("keep_verify"),
      reason: Schema.String,
    }),
  ),
  threadContext: Schema.Array(
    Schema.Struct({
      threadId: Schema.String,
      provider: Schema.String,
      model: Schema.String,
      userPrompts: strings,
      pullRequests: Schema.Array(Schema.Struct({ repository: Schema.String, number: Schema.Int })),
    }),
  ),
  warnings: strings,
});

const Surface = Schema.Literals([
  "instructions",
  "review_skill",
  "thread_history",
  "repo_precedent",
]);
export const TraceResult = Schema.Struct({
  ...result,
  ref: Schema.String,
  surfacesNotScanned: strings,
  surfacesScanned: Schema.Array(Surface),
  causes: Schema.Array(
    Schema.Struct({
      ...evidence,
      surface: Surface,
      matchedTerms: strings,
      score: Schema.Int,
      reason: Schema.String,
      provenance: Schema.optionalKey(
        Schema.Literals([
          "author_invented",
          "reviewer_demanded",
          "instruction_triggered",
          "precedent_copied",
        ]),
      ),
      threadId: Schema.optionalKey(Schema.String),
    }),
  ),
  summaryBySurface: Schema.Record(Schema.String, Schema.Int),
  recommendedFixLayers: strings,
  warnings: strings,
});
export const ExportResult = Schema.Struct({
  ...result,
  detectedStack: Schema.Literals(["eslint", "hygiene-sh"]),
  grandfatheredFilesByRule: Schema.Record(Schema.String, strings),
  filesToCreate: Schema.Array(Schema.Struct({ path: Schema.String, content: Schema.String })),
  configSnippet: Schema.String,
  testSnippet: Schema.String,
});
