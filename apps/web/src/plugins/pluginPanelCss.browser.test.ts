import { expect, it } from "vite-plus/test";

import { sanitizePanelCss } from "./pluginPanelCss";

it("keeps safe rules and prevents fetching or breaking out of the panel stylesheet", () => {
  const sanitized = sanitizePanelCss(String.raw`
    @import "https://example.com/theme.css";
    p { color: red; background-image: u\72l(https://example.com/image); }
    p::before { content: "</StYlE><script>throw 1</script>"; }
  `);
  expect(sanitized).toContain("color: red");
  expect(sanitized).not.toContain("example.com");
  const doc = new DOMParser().parseFromString(`<style>${sanitized}</style>`, "text/html");
  expect(doc.querySelector("script")).toBeNull();
  expect(doc.querySelector("style")?.textContent).toContain("throw 1");
});
