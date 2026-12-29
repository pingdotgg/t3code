import { describe, expect, it } from "vite-plus/test";

import { normalizeDesktopUpdateReleaseNotes } from "./releaseNotes.ts";

describe("normalizeDesktopUpdateReleaseNotes", () => {
  it("preserves version and threshold comparisons mixed with HTML", () => {
    const result = normalizeDesktopUpdateReleaseNotes(
      "- Warn on Node < 24\n- Allow files > 1 MB\n- <b>Fix</b> flags",
      "1.2.3",
      "latest",
    );
    expect(result.releaseNotes).toEqual([
      {
        version: "1.2.3",
        items: ["Fix flags", "Allow files > 1 MB", "Warn on Node < 24"],
        totalItems: 3,
      },
    ]);
  });

  it("shows the newest changes and counts all real changes", () => {
    const result = normalizeDesktopUpdateReleaseNotes(
      [
        "- feat: first change",
        "- fix: second change",
        "- fix: third change",
        "- fix: fourth change",
        "- fix: fifth change",
        "- fix: sixth change",
        "- fix: seventh change",
        "- fix: eighth change",
        "- fix(web): keep long task drawers usable on small screens by @human in #8313",
        "- fix(opencode): handle child approvals, stops, and model catalogs by @human in #8480",
        "## New Contributors",
        "- @human made their first contribution in #8435",
        "**Full Changelog**: https://github.com/pingdotgg/t3code/compare/old...new",
      ].join("\n"),
      "0.0.36-nightly.20260828.1213",
      "nightly",
    );

    expect(result).toEqual({
      releaseNotes: [
        {
          version: "0.0.36-nightly.20260828.1213",
          releasedAt: "2026-08-28",
          items: [
            "fix(opencode): handle child approvals, stops, and model catalogs by @human in #8480",
            "fix(web): keep long task drawers usable on small screens by @human in #8313",
            "fix: eighth change",
            "fix: seventh change",
            "fix: sixth change",
            "fix: fifth change",
            "fix: fourth change",
            "fix: third change",
          ],
          totalItems: 10,
        },
      ],
      omittedReleaseCount: 0,
    });
  });

  it("excludes a GitHub HTML contributor section", () => {
    const result = normalizeDesktopUpdateReleaseNotes(
      "<h2>What's Changed</h2><ul><li>Older fix</li><li>Newer fix</li></ul>" +
        "<h2>New Contributors</h2><ul><li>@human made their first contribution</li></ul>" +
        "<h2>Full Changelog</h2>",
      "1.2.3",
      "latest",
    );

    expect(result).toEqual({
      releaseNotes: [{ version: "1.2.3", items: ["Newer fix", "Older fix"], totalItems: 2 }],
      omittedReleaseCount: 0,
    });
  });

  it("reads a generated summary as a note and skips the folded full list", () => {
    const fixes = Array.from({ length: 9 }, (_, index) => `- Fix ${index + 1} (#${index + 1})`);
    const result = normalizeDesktopUpdateReleaseNotes(
      [
        "**v1.2.4** · 12 changes from 3 contributors",
        "## Highlights",
        "Link machines (beta).",
        "## Fixes",
        ...fixes,
        "<details>",
        "<summary>Full changelog</summary>",
        "* fix: raw entry by @human in https://github.com/pingdotgg/t3code/pull/1",
        "</details>",
      ].join("\n"),
      "1.2.4",
      "latest",
      "2026-10-29T10:00:00.000Z",
    );

    expect(result.releaseNotes).toEqual([
      {
        version: "1.2.4",
        releasedAt: "2026-10-29T10:00:00.000Z",
        stats: "12 changes from 3 contributors",
        intro: "Link machines (beta).",
        items: fixes.map((_, index) => `Fix ${index + 1}`),
        totalItems: 10,
      },
    ]);
  });

  it("decodes uppercase hex and common GitHub entities while leaving NUL and surrogates literal", () => {
    const result = normalizeDesktopUpdateReleaseNotes(
      "- Fast &#X2014; zero lag &mdash; smooth &ndash; UI &hellip; &lsquo;ok&rsquo; &ldquo;hi&rdquo; v1 &middot; v2 &#0; &#xD800; &#xDFFF;",
      "1.2.3",
      "latest",
    );

    expect(result.releaseNotes).toEqual([
      {
        version: "1.2.3",
        items: [
          "Fast \u2014 zero lag \u2014 smooth \u2013 UI \u2026 \u2018ok\u2019 \u201chi\u201d v1 \u00b7 v2 &#0; &#xD800; &#xDFFF;",
        ],
        totalItems: 1,
      },
    ]);
  });

  it("preserves angle-bracketed generics inside backticks and strips balanced-paren links", () => {
    const result = normalizeDesktopUpdateReleaseNotes(
      [
        "- Return `Promise<void>` and `Record<string, unknown>` from <b>API</b>",
        "- **Use `Map<string, number>`** ([Function_(mathematics)](https://en.wikipedia.org/wiki/Function_(mathematics)))",
      ].join("\n"),
      "1.2.3",
      "latest",
    );

    expect(result.releaseNotes).toEqual([
      {
        version: "1.2.3",
        items: [
          "Use `Map<string, number>` (Function_(mathematics))",
          "Return `Promise<void>` and `Record<string, unknown>` from API",
        ],
        totalItems: 2,
      },
    ]);
  });

  it("splits attributed GitHub details blocks and truncates long summary bullets", () => {
    const longDetail = "a".repeat(260);
    const longBoldHeading = "b".repeat(240);
    const result = normalizeDesktopUpdateReleaseNotes(
      [
        "<p><strong>v1.2.4</strong> &middot; 12 changes from 3 contributors</p>",
        `<ul><li><strong>Fast mode.</strong> ${longDetail}</li><li><strong>${longBoldHeading}</strong> tail</li></ul>`,
        '<details dir="auto"><summary dir="auto">Full changelog</summary>',
        "<ul><li>fix: hidden raw commit</li></ul>",
        "</details>",
      ].join("\n"),
      "1.2.4",
      "latest",
    );

    expect(result.releaseNotes).toEqual([
      {
        version: "1.2.4",
        stats: "12 changes from 3 contributors",
        items: [`**Fast mode.** ${"a".repeat(202)}...`, `${"b".repeat(217)}...`],
        totalItems: 2,
      },
    ]);
  });
});
