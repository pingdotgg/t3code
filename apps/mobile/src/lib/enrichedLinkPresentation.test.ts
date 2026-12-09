import { describe, expect, it } from "vite-plus/test";
import type { ComposerContextId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import {
  enrichedInlineCodeSkillLinkRegex,
  enrichedSkillReference,
  ENRICHED_INLINE_FILE_LINK_REGEX,
  threadChipTargets,
} from "./enrichedLinkPresentation";
import { markdownForNativeRendering } from "./markdownDocument";
import { parseEnrichedMarkdown } from "./parseEnrichedMarkdown.test-support";

describe("Enriched link presentation", () => {
  it("recognizes file-shaped code without turning commands or URLs into links", () => {
    for (const path of [
      "src/app.tsx",
      "./README.md",
      "/tmp/report.md",
      "C:\\repo\\app.tsx",
      "app.tsx:12:3",
      "src/http.ts:42-64",
      "http.ts:42-64",
      "src/a.ts#L10-L20",
      "a.ts#L10-L20",
      "app/(auth)/login/page.tsx",
      "src/routes/[id]/+page.svelte",
      "app/routes/posts.$id.tsx",
      "node_modules/@scope/pkg/index.js",
      "+page.svelte:42",
      "[id].tsx:10:2",
      "posts.$id.tsx:18-24",
      "(auth).tsx:5",
    ]) {
      expect(ENRICHED_INLINE_FILE_LINK_REGEX.test(path), path).toBe(true);
    }
    for (const text of [
      "npm run dev",
      "port:3000",
      "port:3000-3010",
      "TODO:12",
      "example.com",
      "https://example.com/app.tsx",
      "x + y",
      "README.md",
      "Dockerfile",
      "docker/Dockerfiles",
      "/app/settings",
      "src/a.ts#section",
      "src/a.ts#L10-L20-extra",
      "me@example.com:80",
      "+page.svelte",
    ]) {
      expect(ENRICHED_INLINE_FILE_LINK_REGEX.test(text), text).toBe(false);
    }
  });

  it("recognizes exact whole-span inline-code skills without rewriting native Markdown", async () => {
    const skills = [
      { name: "battle-plan", displayName: "Battle Plan" },
      { name: "pdf:pdf" },
      { name: "pdf:_foo_" },
      { name: "20k" },
    ];
    const regex = enrichedInlineCodeSkillLinkRegex(skills);
    expect(regex).not.toBeNull();
    for (const token of ["$battle-plan", "€battle-plan", "$pdf:pdf", "$pdf:_foo_"]) {
      expect(regex?.test(token), token).toBe(true);
      expect(enrichedSkillReference(token, skills)).toBeDefined();
    }
    for (const nonSkill of [
      "echo $battle-plan",
      "$battle-plan --dry",
      "$HOME",
      "battle-plan",
      "/battle-plan",
      "$20k",
      "",
    ]) {
      expect(regex?.test(nonSkill), nonSkill).toBe(false);
    }
    expect(enrichedInlineCodeSkillLinkRegex([])).toBeNull();
    expect(enrichedInlineCodeSkillLinkRegex([{ name: "20k" }])).toBeNull();
    expect(enrichedInlineCodeSkillLinkRegex(skills, true)).toBeNull();

    // Native linkRecognition.inlineCode leaves source untouched: `!` before backticks never
    // turns into an image, and LaTeX math stays untouched.
    const source = [
      "Run !`$battle-plan` and `$pdf:_foo_`.",
      "",
      "Math $x + `$battle-plan`$ stays math.",
      "",
      "$$",
      "`$battle-plan`",
      "$$",
      "",
      "Link [`$battle-plan`](https://example.com) and fence:",
      "",
      "```bash",
      "$battle-plan",
      "```",
    ].join("\n");
    const prepared = markdownForNativeRendering(source, ENRICHED_INLINE_FILE_LINK_REGEX);
    expect(prepared).toBe(source);

    const ast = await parseEnrichedMarkdown(prepared, { latexMath: true });
    expect(ast.children?.[0]?.children).toEqual([
      { type: "Text", content: "Run !" },
      { type: "Code", children: [{ type: "Text", content: "$battle-plan" }] },
      { type: "Text", content: " and " },
      { type: "Code", children: [{ type: "Text", content: "$pdf:_foo_" }] },
      { type: "Text", content: "." },
    ]);
    expect(ast.children?.[1]?.children?.some((node) => node.type === "LatexMathInline")).toBe(true);
    expect(ast.children?.[2]?.type).toBe("LatexMathDisplay");
    expect(ast.children?.[3]?.children?.find((node) => node.type === "Link")?.attributes?.url).toBe(
      "https://example.com",
    );
    expect(ast.children?.[4]?.type).toBe("CodeBlock");
  });

  it("finds each linked thread once and resolves thread records to their own environment", () => {
    const here = "env-here" as EnvironmentId;
    const there = "env-there" as EnvironmentId;
    expect(
      threadChipTargets(
        here,
        "See [A](t3-thread://v1/thread_a), [A again](t3-thread://v1/thread_a), [B](t3-thread://v1/thread_b) and [D](t3-thread://v2/env-there/thread_d).",
        [
          {
            version: 1,
            contextId: "thr1" as ComposerContextId,
            kind: "thread",
            label: "C",
            environmentId: there,
            threadId: "thread_c" as ThreadId,
            title: "C",
          },
        ],
      ),
    ).toEqual([
      { href: "t3-thread://v1/thread_a", environmentId: here, threadId: "thread_a", link: true },
      { href: "t3-thread://v1/thread_b", environmentId: here, threadId: "thread_b", link: true },
      {
        href: "t3-thread://v2/env-there/thread_d",
        environmentId: there,
        threadId: "thread_d",
        link: true,
      },
      {
        href: "t3-context://v1/thread/thr1",
        environmentId: there,
        threadId: "thread_c",
        link: false,
      },
    ]);
    expect(threadChipTargets(here, "No links here.")).toEqual([]);
  });
});
