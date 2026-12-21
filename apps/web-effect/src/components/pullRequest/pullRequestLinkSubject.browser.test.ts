import type { PullRequestComment } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { markdownExcerpt, pullRequestLinkSubject } from "./pullRequestLinkSubject.ts";

it("expands GitHub emoji shortcodes in a linked comment's excerpt, as the comment shows them", () => {
  const url = "https://github.com/acme/app/pull/7#issuecomment-5";
  const comment: PullRequestComment = {
    id: "c5",
    kind: "issue-comment",
    author: null,
    body: "Looks good :tada: but keep `:tada:` in code.",
    createdAt: "2026-12-01T00:00:00Z",
    url,
    path: null,
    reviewState: null,
  };
  expect(
    pullRequestLinkSubject(url, { comments: [comment], reviewThreads: [], commits: [] }),
  ).toMatchObject({ kind: "comment", excerpt: "Looks good 🎉 but keep :tada: in code." });
});

it.each([
  ["> [!WARNING]\n> **Guard** <b>this</b>.", "Guard this."],
  ["Guard the null case[^1].\n\n[^1]: Seen in production logs.", "Guard the null case."],
  ["Run it:\n\n```sh\nrm -rf /\n```\n\nthen ![chart](a.png) read.", "Run it: then read."],
  ["Patch looks fine.<br>Needs a rebase.", "Patch looks fine. Needs a rebase."],
  ['Linux<img src="https://example.com/linux.svg">Windows', "Linux Windows"],
  ["<details><summary>Logs</summary>Build failed</details>", "Logs Build failed"],
  [`${"<div>".repeat(10_000)}deep`, "deep"],
  ["- [x] Ran the tests\n- [ ] Update the docs", "[x] Ran the tests [ ] Update the docs"],
  [
    "Scale 10<sup>6</sup> rows of H<sub>2</sub>O, decay 10<sup>-3</sup>",
    "Scale 10⁶ rows of H₂O, decay 10⁻³",
  ],
])("excerpts %s without markup, HTML, code blocks or images", (body, expected) => {
  expect(markdownExcerpt(body, false).excerpt).toBe(expected);
});

it("reads a linked comment's direction from its prose, not its inline code, as apps/web", () => {
  const url = "https://github.com/acme/app/pull/7#issuecomment-5";
  const comment = (body: string): PullRequestComment => ({
    id: "c5",
    kind: "issue-comment",
    author: null,
    body,
    createdAt: "2026-12-01T00:00:00Z",
    url,
    path: null,
    reviewState: null,
  });
  const subject = (body: string) =>
    pullRequestLinkSubject(url, { comments: [comment(body)], reviewThreads: [], commits: [] });
  expect(subject("استخدم `const user = await fetchUser(id)` هنا")).toMatchObject({
    kind: "comment",
    direction: "rtl",
  });
  expect(
    subject(
      `${"يرجى مراجعة التغييرات قبل الدمج. ".repeat(10)}\n\n${"Please check the build before publishing. ".repeat(15)}`,
    ),
  ).toMatchObject({ direction: "rtl" });
});

it.each(["🇺🇸", "👩‍💻", "e\u0301"])(
  "cuts a long linked comment's excerpt without splitting %s, as apps/web (#56264)",
  (grapheme) => {
    for (let pad = 270; pad < 282; pad++) {
      const excerpt = markdownExcerpt(`${"a".repeat(pad)}${grapheme.repeat(8)}`, false).excerpt;
      const kept = excerpt?.slice(0, -1) ?? "";
      expect(kept.replace(/^a*/u, "").length % grapheme.length).toBe(0);
    }
  },
);

it("does not let a task list tick decide a linked comment's direction, as apps/web (#61313)", () => {
  expect(markdownExcerpt("- [x] مراجعة", false)).toEqual({
    excerpt: "[x] مراجعة",
    direction: "rtl",
  });
});
