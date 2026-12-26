import { expect, it } from "vite-plus/test";

import { renderWordsHtml } from "../wordsMarkdown.ts";
import { assignHeadingIds } from "./fragments.ts";
import { drawMath } from "./math.ts";

it("slugs a heading's math from its TeX, so links GitHub would write reach it, as apps/web (#57855)", () => {
  const root = document.body.appendChild(document.createElement("div"));
  root.innerHTML = renderWordsHtml("## Energy $E=mc^2$");
  drawMath(root);
  assignHeadingIds(root);
  expect(root.querySelector("h2")?.id).toBe("user-content-energy-emc2");
  root.remove();
});
