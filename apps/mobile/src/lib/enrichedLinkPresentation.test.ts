import { describe, expect, it } from "vite-plus/test";
import type { ComposerContextId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { formatAssistantCitationHref } from "@t3tools/shared/assistantCitations";
import {
  enrichedContextLinkPresentation,
  enrichedSkillLinkRegex,
  enrichedSkillReference,
  ENRICHED_INLINE_FILE_LINK_REGEX,
  threadChipTargets,
} from "./enrichedLinkPresentation";

describe("Enriched link presentation", () => {
  it("keeps sent citations as readable source links without requiring a context record", () => {
    const href = formatAssistantCitationHref({
      version: 1,
      environmentId: "environment-1" as never,
      threadId: "thread-1" as never,
      messageId: "message-1" as never,
      text: "中文引用 😀",
      start: 0,
      end: 7,
      prefix: "",
      suffix: "",
    });
    expect(enrichedContextLinkPresentation(href, [])).toMatchObject({
      label: "中文引用 😀",
      icon: { kind: "chip", name: "message-circle" },
    });
  });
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

  it("matches leading /skill only when leadingSlash is enabled", () => {
    const skills = [{ name: "ponytail-review", path: "/skills/ponytail-review/SKILL.md" }];
    const defaultRegex = enrichedSkillLinkRegex(skills)!;
    const userRegex = enrichedSkillLinkRegex(skills, { leadingSlash: true })!;

    expect(defaultRegex.exec("/ponytail-review")).toBeNull();
    expect(userRegex.exec("/ponytail-review")?.[0]).toBe("/ponytail-review");
    expect(userRegex.exec("/ponytail-review/SKILL.md")).toBeNull();
    expect(userRegex.exec("see /ponytail-review")).toBeNull();

    expect(enrichedSkillReference("/ponytail-review", skills)).toBeUndefined();
    expect(enrichedSkillReference("/ponytail-review", skills, { leadingSlash: true })).toBe(
      skills[0],
    );
    expect(
      enrichedSkillReference("/ponytail-review/SKILL.md", skills, { leadingSlash: true }),
    ).toBe(undefined);
  });
});
