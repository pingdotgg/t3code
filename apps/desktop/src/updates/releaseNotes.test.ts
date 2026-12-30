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

  it("keeps tag-like text inside Markdown code spans", () => {
    const result = normalizeDesktopUpdateReleaseNotes(
      [
        "- fix(web): keep `<style>` blocks out of previews",
        "- fix: type `Promise<void>` and ``Record<string, unknown>`` results",
        "- <b>Fix</b> the `<b>` shortcut",
        "- fix: show `<br>` and `` `<li>` `` in source",
      ].join("\n"),
      "1.2.3",
      "latest",
    );
    expect(result.releaseNotes[0]?.items).toEqual([
      "fix: show `<br>` and `` `<li>` `` in source",
      "Fix the `<b>` shortcut",
      "fix: type `Promise<void>` and ``Record<string, unknown>`` results",
      "fix(web): keep `<style>` blocks out of previews",
    ]);
  });

  it("keeps code spans in a list below a line of inline HTML", () => {
    const result = normalizeDesktopUpdateReleaseNotes(
      "<b>Fixes</b>\n\n- Keep `<style>` and `Promise<void>`",
      "1.2.3",
      "latest",
    );
    expect(result.releaseNotes[0]?.items).toEqual(["Keep `<style>` and `Promise<void>`", "Fixes"]);
  });

  it("reads backticks in a rendered generated summary as text", () => {
    const result = normalizeDesktopUpdateReleaseNotes(
      [
        "<p><strong>v1.2.4</strong> · 2 changes from 1 contributor</p>",
        "<ul>",
        '<li><strong>Terminal shortcut.</strong> Press <code class="notranslate">`</code> to open the terminal and <code class="notranslate">`</code> again to close it.</li>',
        "</ul>",
        "<details>",
        "<summary>Full changelog</summary>",
        "</details>",
      ].join("\n"),
      "1.2.4",
      "latest",
    );
    expect(result.releaseNotes[0]?.items).toEqual([
      "**Terminal shortcut.** Press ` to open the terminal and ` again to close it.",
    ]);
  });

  it.each([
    ["Press ` to open.<br>Press ` to close.", ["Press ` to close.", "Press ` to open."]],
    ["Press ` to <b>open</b> and ` to close.", ["Press ` to open and ` to close."]],
  ])("reads backticks in an HTML note as text: %s", (note, items) => {
    const result = normalizeDesktopUpdateReleaseNotes(note, "1.2.3", "latest");
    expect(result.releaseNotes[0]?.items).toEqual(items);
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
        "- **Preview.** Keep `<style>` and `Promise<void>`",
        "- **Editor.** Show ``<br>`` in source",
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
        items: [
          ...fixes.map((_, index) => `Fix ${index + 1}`),
          "**Preview.** Keep `<style>` and `Promise<void>`",
          "**Editor.** Show ``<br>`` in source",
        ],
        totalItems: 12,
      },
    ]);
  });
});
