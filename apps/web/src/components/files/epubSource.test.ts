import { expect, it } from "vite-plus/test";
import { epubSource } from "./epubSource";

it("leaves a book's dark mode rules out of its white page", () => {
  const logo = "img{filter:invert(100%)}";
  const dark = `@media (prefers-color-scheme: dark){${logo}}`;
  const never = `@media (max-width: -1px){${logo}}`;
  const quoted = [
    `p::before{content:"(prefers-color-scheme: dark)"}`,
    String.raw`p::before{content:'it\'s "color-scheme: light dark"'}`,
    String.raw`p::before{content:"\"prefers-color-scheme: light\\"}`,
    String.raw`.don\'t{color:#111}`,
    "/* don't */",
    `p::before{content:"unclosed\n}`,
  ];
  const source = epubSource(
    {
      html: "<p>Title</p>",
      styles: [
        { css: ":root{color-scheme:light dark}", media: "" },
        { css: `@media all and (prefers-color-scheme: dark){${logo}}`, media: "" },
        { css: logo, media: "screen and (prefers-color-scheme:dark)" },
        { css: "@media (prefers-color-scheme: light){p{color:#111}}", media: "" },
        { css: `@import "a.css" (prefers-color-scheme: dark);`, media: "" },
        ...quoted.map((css) => ({ css: css + dark, media: "" })),
      ],
    },
    false,
  );
  expect(source).toContain(`<style media="">:root{color-scheme: light}</style>`);
  expect(source).toContain(`@media all and (max-width: -1px){${logo}}`);
  expect(source).toContain(`<style media="screen and (max-width: -1px)">${logo}</style>`);
  expect(source).toContain("@media (min-width: 0px){p{color:#111}}");
  expect(source).toContain(`@import "a.css" (max-width: -1px);`);
  for (const css of quoted) expect(source).toContain(`<style media="">${css}${never}</style>`);
});
