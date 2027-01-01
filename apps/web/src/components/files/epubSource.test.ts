import { expect, it } from "vite-plus/test";
import { epubSource } from "./epubSource";

it("leaves a book's dark mode rules out of its white page", () => {
  const logo = "img{filter:invert(100%)}";
  const source = epubSource(
    {
      html: "<p>Title</p>",
      styles: [
        { css: ":root{color-scheme:light dark}", media: "" },
        { css: `@media all and (prefers-color-scheme: dark){${logo}}`, media: "" },
        { css: logo, media: "screen and (prefers-color-scheme:dark)" },
        { css: "@media (prefers-color-scheme: light){p{color:#111}}", media: "" },
      ],
    },
    false,
  );
  expect(source).toContain(`<style media="">:root{color-scheme: light}</style>`);
  expect(source).toContain(`@media all and (max-width: -1px){${logo}}`);
  expect(source).toContain(`<style media="screen and (max-width: -1px)">${logo}</style>`);
  expect(source).toContain("@media (min-width: 0px){p{color:#111}}");
});
