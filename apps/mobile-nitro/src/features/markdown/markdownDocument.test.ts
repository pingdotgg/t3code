import { describe, expect, it } from "vite-plus/test";

import { markdownLinksJson, markdownParts } from "./markdownDocument.ts";

describe("markdownParts", () => {
  it("splits out images alone on a line, but not ones in code or lists", () => {
    const markdown = [
      "Before",
      "![shot](./shot.png)",
      "```",
      "![code](./code.png)",
      "```",
      "- ![listed](./listed.png)",
    ].join("\n");
    expect(markdownParts(markdown)).toEqual([
      { kind: "markdown", line: 0, text: "Before" },
      { kind: "image", line: 1, image: { alt: "shot", url: "./shot.png" } },
      {
        kind: "markdown",
        line: 2,
        text: "```\n![code](./code.png)\n```\n- ![listed](./listed.png)",
      },
    ]);
  });
});

describe("markdownLinksJson", () => {
  it("turns file links and file path code spans into pills, leaving web links alone", () => {
    const entries = JSON.parse(
      markdownLinksJson(
        "See [the view](apps/web/src/View.tsx:12), `packages/shared/src/path.ts` and [docs](https://example.com).",
        "#0096af",
      ),
    );
    expect(
      entries.map((entry: { url: string; pill: { label: string } }) => entry.pill.label),
    ).toEqual(["View.tsx · L12", "path.ts"]);
    expect(entries[0].icon).toBe("file-icons/pierre_react.png");
  });

  it("uses the default file icon for filenames matching Object.prototype keys", () => {
    const entries = JSON.parse(
      markdownLinksJson(
        "See [proto](src/foo.constructor) and [toString](src/toString).",
        "#0096af",
      ),
    );
    expect(entries.map((entry: { icon: string }) => entry.icon)).toEqual([
      "file-icons/pierre_default.png",
      "file-icons/pierre_default.png",
    ]);
  });
});
