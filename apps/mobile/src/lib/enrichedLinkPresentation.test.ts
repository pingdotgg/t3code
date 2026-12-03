import { describe, expect, it } from "vite-plus/test";
import type { ComposerContextId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import {
  enrichedLinkVariantPattern,
  buildEnrichedModelReferences,
  enrichedInlineCodeSkillLinkRegex,
  enrichedModelLinkRegex,
  enrichedModelReference,
  enrichedTextLinkRegex,
  enrichedSkillLinkRegex,
  enrichedSkillReference,
  enrichedThreadLinkPresentation,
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

  it("only recognizes complete known skill names and escapes their punctuation", () => {
    const regex = enrichedSkillLinkRegex([{ name: "check" }, { name: "check.mobile" }]);
    expect(regex?.exec("Try $check.mobile next")?.[0]).toBe("$check.mobile");
    expect(regex?.exec("Try $check-mobile next")).toBeNull();
    expect(regex?.exec("Try $checkXmobile next")).toBeNull();
    expect(regex?.exec("prefix$check next")).toBeNull();
    expect(enrichedSkillLinkRegex([])).toBeNull();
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

  it("recognizes only complete known models in prose and resolves their display names", () => {
    const models = buildEnrichedModelReferences([
      {
        instanceId: "codex",
        driver: "codex",
        models: [
          { slug: "gpt-6.1", name: "OpenAI GPT-6.1", subProvider: "OpenAI" },
          { slug: "gpt-6.1-sol[1m]", name: "GPT-6.1 Sol" },
        ],
      },
    ]);
    const regex = enrichedModelLinkRegex(models);
    for (const text of [
      "Try model:codex/gpt-6.1 next",
      "Try (model:codex/gpt-6.1).",
      "Try [model:codex/gpt-6.1] next",
      '"model:codex/gpt-6.1"',
      "‏model:codex/gpt-6.1 هذا شرح",
    ]) {
      const source = regex?.exec(text)?.[0];
      expect(source, text).toBe("model:codex/gpt-6.1");
      expect(enrichedModelReference(source!, models)?.label).toBe("GPT-6.1");
    }
    expect(regex?.exec("Try model:codex/gpt-6.1-sol[1m].")?.[0]).toBe(
      "model:codex/gpt-6.1-sol[1m]",
    );
    for (const text of [
      "model:openai/gpt-4o",
      "model:codex/gpt-6.1-extra",
      "model:codex/gpt-6.1.2",
      "model:codex/gpt-6X1",
      "premodel:codex/gpt-6.1",
    ]) {
      expect(regex?.exec(text), text).toBeNull();
    }
    expect(enrichedModelReference("model:openai/gpt-4o", models)).toBeUndefined();
    expect(enrichedModelLinkRegex([])).toBeNull();
    expect(enrichedTextLinkRegex([], [])).toBeNull();
    const combined = enrichedTextLinkRegex([{ name: "review" }], models);
    expect(
      "Use $review with (model:codex/gpt-6.1).".match(new RegExp(combined!.source, "gu")),
    ).toEqual(["$review", "model:codex/gpt-6.1"]);
  });

  it("matches only the complete URL, including literal regex metacharacters", () => {
    const url = "file:///workspace/app[1].tsx?line=3+4";
    const pattern = new RegExp(enrichedLinkVariantPattern(url));
    expect(pattern.test(url)).toBe(true);
    expect(pattern.test(`${url}/child`)).toBe(false);
    expect(pattern.test("file:///workspace/app1Xtsx?line=34")).toBe(false);
  });

  it("presents thread links as thread chips and leaves other links alone", () => {
    for (const href of ["t3-thread://v1/thread%3Aproject%3A1", "t3-thread://v2/env/thread_1"]) {
      expect(enrichedThreadLinkPresentation(href), href).toEqual({
        accent: "#009c96",
        icon: { kind: "chip", name: "messages-square" },
      });
    }
    for (const href of [
      "https://github.com/example/repo/pull/7",
      "https://example.com",
      "t3-context://v1/thread/thread_1",
    ]) {
      expect(enrichedThreadLinkPresentation(href), href).toBeUndefined();
    }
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

  it("finds thread links with angle-bracketed destinations", () => {
    const here = "env-here" as EnvironmentId;
    expect(threadChipTargets(here, "See [A](<t3-thread://v2/env-here/thread_a>).")).toEqual([
      {
        href: "t3-thread://v2/env-here/thread_a",
        environmentId: here,
        threadId: "thread_a",
        link: true,
      },
    ]);
  });
});
