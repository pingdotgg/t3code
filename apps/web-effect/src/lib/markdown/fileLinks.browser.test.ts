import { expect, it } from "vite-plus/test";

import { markdownFindText, markdownMathRanges, renderWordsHtml } from "../wordsMarkdown.ts";
import { fileChipLabels, fileMarkdownBaseDir, findFileChips } from "./fileLinks.ts";

const rendered = (markdown: string) => {
  const template = document.createElement("template");
  template.innerHTML = renderWordsHtml(markdown, false, true);
  return template.content;
};

it.each([
  "file:///C:/work/[id]/page.tsx",
  String.raw`file:///C:\work\app\page.tsx`,
  "file:///home/me/[id]/page.tsx",
  String.raw`file:///C:\work\a]b\page.tsx`,
])("copies a file link's label as shown, as apps/web (#50660): %s", (url) => {
  const [found] = findFileChips(rendered(`See <${url}> here`), undefined);
  expect(found?.element.textContent).toBe(url);
  expect(rendered(found?.copy ?? "").querySelector("a")?.textContent).toBe(url);
});

it.each([
  "[`./a/shared.ts`](https://x.dev) `./b/shared.ts`",
  "![[`./a/shared.ts`](y) `./c.ts`](i.png) `./b/shared.ts`",
])(
  "code in a link or image label is no chip and leaves other labels alone, as apps/web (#50882): %s",
  (markdown) => {
    const found = findFileChips(rendered(markdown), "/repo");
    expect(found.map(({ chip }) => chip.filePath)).toEqual(["/repo/b/shared.ts"]);
    expect(fileChipLabels(found.map(({ chip }) => chip))).toEqual(["shared.ts"]);
  },
);

it("copies a destination with an unmatched parenthesis that parses back to the file, as apps/web (#52908)", () => {
  const url = "file:///home/me/a(b/page.tsx";
  const [found] = findFileChips(rendered(`See <${url}> here`), undefined);
  expect(
    rendered(found?.copy ?? "")
      .querySelector("a")
      ?.getAttribute("href"),
  ).toBe(url);
});

it("keeps a drive path in code as code on a host that cannot open drive paths, as apps/web (#55930)", () => {
  const markdown = "Open `C:\\work\\app.ts` and `./src/app.ts`";
  const paths = (windowsDrivePaths?: boolean) =>
    findFileChips(rendered(markdown), "/repo", { windowsDrivePaths }).map(
      ({ chip }) => chip.filePath,
    );
  expect(paths(false)).toEqual(["/repo/src/app.ts"]);
  expect(paths(undefined)).toHaveLength(2);
});

it("opens a ~/ link under the host's home folder, as apps/web (#56165)", () => {
  const [found] = findFileChips(rendered("See `~/notes/todo.md`"), "/srv/app", {
    homeDirectory: "/var/lib/agent",
  });
  expect(found?.chip.filePath).toBe("/var/lib/agent/notes/todo.md");
});

it.each([
  ["Edit [routes/$id.tsx](/repo/routes/$id.tsx) and [a/$b.ts](/repo/a/$b.ts) then $z$.", 2],
  [
    "Pay $10 to edit [\\_app.$id.tsx](/repo/_app.$id.tsx) and [&#91;$slug&#93;.tsx](/repo/%5B$slug%5D.tsx) or $z$.",
    2,
  ],
] as const)(
  "file links with dollar signs stay links when math is on, as apps/web (#55988, #56342): %s",
  (markdown, links) => {
    const template = document.createElement("template");
    template.innerHTML = renderWordsHtml(markdown);
    expect(template.content.querySelectorAll("a")).toHaveLength(links);
    const formula = markdown.lastIndexOf("$z$");
    expect(markdownMathRanges(markdown)).toEqual([{ start: formula, end: formula + 3 }]);
    const svg = template.content.querySelector("svg");
    expect(svg?.getAttribute("data-math-start")).toBe(String(formula));
    expect(svg?.getAttribute("data-math-end")).toBe(String(formula + 3));
  },
);

const linkHtml = (markdown: string, math: boolean) => {
  const template = document.createElement("template");
  template.innerHTML = renderWordsHtml(markdown, false, false, math);
  return [...template.content.querySelectorAll("a")].map((link) => link.outerHTML);
};

it.each([
  "Edit [$verify-pr](/skills/verify-pr/SKILL.md:6) and [$fixup-external](/skills/fixup-external/SKILL.md:6).",
  "Pay $5 for [page.ts](src/(app)/$id/page.ts).",
  "Pay $5 for [\\_app.$id.tsx](/repo/_app.%24id.tsx).",
  "Open [route.$org.{-$tab}.tsx](/repo/route.$org.{-$tab}.tsx).",
  "Open [$org-$repo.ts](/repo/%24org-%24repo.ts:6).",
  "| Skill | Route |\n| --- | --- |\n| [$deploy](/deploy/SKILL.md) | [page.ts](/r/$id/page.ts) |",
  "Pay $5 for [routes/$id/[slug].tsx](/r/routes/$id/[slug].tsx).",
])(
  "skill and file links read the same with math on or off, as apps/web (#58778): %s",
  (markdown) => {
    const plain = linkHtml(markdown, false);
    expect(plain.length).toBeGreaterThan(0);
    expect(linkHtml(markdown, true)).toEqual(plain);
    expect(markdownMathRanges(markdown)).toEqual([]);
  },
);

it("a linked formula after a price and a dollar file link stays math, as apps/web (#58778)", () => {
  const markdown =
    "Pay $5 for [$org-$repo.ts](/r/$org-$repo.ts), then see [$[0,1)$](/r/$id.ts) and $[a,b](x)$.";
  expect(markdownMathRanges(markdown).map(({ start, end }) => markdown.slice(start, end))).toEqual([
    "$[0,1)$",
    "$[a,b](x)$",
  ]);
  const template = document.createElement("template");
  template.innerHTML = renderWordsHtml(markdown);
  expect(template.content.querySelector("a")?.textContent).toBe("$org-$repo.ts");
  expect(template.content.querySelectorAll("svg")).toHaveLength(2);
});

it("an editable task after a dollar file link keeps its place in the message", () => {
  const markdown = "- [ ] [$id.ts](/r/$id.ts) then $y$\n- [ ] next";
  const template = document.createElement("template");
  template.innerHTML = renderWordsHtml(markdown, true);
  const items = [...template.content.querySelectorAll("li")];
  expect(items.map((item) => item.getAttribute("data-sourcepos")?.split("-")[0])).toEqual([
    "0",
    String(markdown.indexOf("- [ ] next")),
  ]);
  expect(template.content.querySelector("a")?.getAttribute("href")).toBe("/r/$id.ts");
});

const INLINE_DRIVES = "See `C:\\ci\\src\\app.ts`, `c:\\x\\app.ts` and `src/app.ts`.";
const PROSE_DRIVES = "See C:\\ci\\src\\app.ts, c:\\x\\app.ts and `src/app.ts`.";
it.each([
  {
    markdown: INLINE_DRIVES,
    windowsDrivePaths: false,
    shown: ["C:\\ci\\src\\app.ts", "c:\\x\\app.ts"],
  },
  { markdown: INLINE_DRIVES, windowsDrivePaths: true, shown: ["app.ts · ci/src", "app.ts · c:/x"] },
  // Prose drive paths follow the host too, while an explicit link stays a chip.
  {
    markdown: PROSE_DRIVES,
    windowsDrivePaths: false,
    shown: ["C:\\ci\\src\\app.ts", "c:\\x\\app.ts"],
  },
  { markdown: PROSE_DRIVES, windowsDrivePaths: true, shown: ["app.ts · ci/src", "app.ts · c:/x"] },
  {
    markdown: "See [C:\\ci\\src\\app.ts](file:///C:/ci/src/app.ts) and `src/app.ts`.",
    windowsDrivePaths: false,
    shown: ["app.ts · ci/src"],
  },
])(
  "find in a long Markdown preview keeps drive paths as text where the host can't open them, as apps/web (#56323): $markdown $windowsDrivePaths",
  ({ markdown, windowsDrivePaths, shown }) => {
    const text = markdownFindText(renderWordsHtml(markdown), markdown, "/repo", windowsDrivePaths);
    for (const label of shown) expect(text).toContain(label);
  },
);

it("opens a name.ext:line or dotfile link the sanitizer read as a URL scheme, as apps/web (#56901)", () => {
  const found = findFileChips(
    rendered(
      "[.gitignore](.gitignore:3) and [README.md](README.md:3) and [report](file:2026/report.md)",
    ),
    "/repo",
  );
  expect(found.map(({ chip }) => [chip.filePath, chip.line])).toEqual([
    ["/repo/.gitignore", 3],
    ["/repo/README.md", 3],
    ["/2026/report.md", undefined],
  ]);
});

it("resolves a Markdown file's links from its folder, a POSIX backslash staying in the name, as apps/web (#56486)", () => {
  expect(fileMarkdownBaseDir("/repo", "docs/guide.md")).toBe("/repo/docs/");
  expect(fileMarkdownBaseDir("/repo", "docs/a\\b.md")).toBe("/repo/docs/");
  expect(fileMarkdownBaseDir("/repo", "a\\b.md")).toBe("/repo");
  expect(fileMarkdownBaseDir("C:\\repo", "docs\\guide.md")).toBe("C:\\repo\\docs\\");
  expect(fileMarkdownBaseDir("\\\\server\\share", "docs/guide.md")).toBe(
    "\\\\server\\share\\docs\\",
  );
  // A relative link in that file names a file beside it.
  const [chip] = findFileChips(rendered("[Setup](setup.md)"), "/repo", {
    baseDir: fileMarkdownBaseDir("/repo", "docs/guide.md"),
  });
  expect(chip?.chip.filePath).toBe("/repo/docs/setup.md");
});
