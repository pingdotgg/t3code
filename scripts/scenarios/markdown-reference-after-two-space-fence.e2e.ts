import { expect } from "e2e";

import { test, WEB } from "./t2.ts";

test(
  "A long Markdown preview resolves a reference after an indented fence",
  WEB,
  async ({ t2, app, screen }) => {
    const markdown =
      "[Release notes][release]\n\n" +
      "Background for this release. ".repeat(180) +
      "\n\n## Appendix\n\n  ```text\n  example\n  ```\n[release]: https://example.com/releases\n";
    const project = await t2.project("documentation", { "release.md": markdown });
    const thread = await t2.thread({
      project,
      title: "Release",
      messages: ['See :codex-file-citation{path="release.md"}'],
    });
    await t2.open(thread);

    await screen.getByRole("button", /^Agent See/).tap();
    await screen.getByRole("link", /^release\.md/).tap();
    await screen.getByRole("button", "Show rendered markdown").tap();
    await screen.getByText("Background for this release.", { exact: false }).waitFor();
    await app.screenshot("indented-fence-reference");
    await expect(screen.getByRole("link", "Release notes")).toBeVisible();
  },
);
