import { expect, it } from "vite-plus/test";

import { markdownExcerpt } from "./pullRequestLinkSubject.ts";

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
