import { expect, it } from "vite-plus/test";

import { renderWordsHtml } from "../wordsMarkdown.ts";
import { assignHeadingIds, listenForFragmentLinks } from "./fragments.ts";
import { drawMath } from "./math.ts";

const draw = (markdown: string) => {
  const root = document.body.appendChild(document.createElement("div"));
  root.innerHTML = renderWordsHtml(markdown);
  assignHeadingIds(root);
  listenForFragmentLinks(root);
  return root;
};

it("gives headings apps/web's ids, keeping an id raw HTML wrote", () => {
  const root = draw(
    '# Intro\n\n## Intro\n\nPlan for today\nthen tomorrow\n===\n\n<h2 id="custom">Raw</h2>\n',
  );
  expect([...root.querySelectorAll("h1, h2")].map((heading) => heading.id)).toEqual([
    "user-content-intro",
    "user-content-intro-1",
    "user-content-plan-for-todaythen-tomorrow",
    "custom",
  ]);
  root.remove();
});

it("slugs a heading's math from its TeX, so links GitHub would write reach it, as apps/web (#57855)", () => {
  const root = document.body.appendChild(document.createElement("div"));
  root.innerHTML = renderWordsHtml("## Energy $E=mc^2$");
  drawMath(root);
  assignHeadingIds(root);
  expect(root.querySelector("h2")?.id).toBe("user-content-energy-emc2");
  root.remove();
});

it("a plain click on a #heading link scrolls to the heading and leaves the URL alone", () => {
  const root = draw(
    `[Jump](#user-content-target) [Other](#target)\n\n${"filler\n\n".repeat(200)}# Target\n`,
  );
  const hash = location.hash;
  const target = root.querySelector("h1");
  let scrolled = 0;
  if (target) target.scrollIntoView = () => void scrolled++;
  for (const link of root.querySelectorAll("a")) {
    const click = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
    link.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
  }
  expect(scrolled).toBe(2);
  expect(location.hash).toBe(hash);
  root.remove();
});

it("an #id link reaches the raw anchor of that id before a heading of the same slug, as apps/web", () => {
  const root = draw(`[Jump](#foo)\n\n# Foo\n\n${"filler\n\n".repeat(50)}<a id="foo">raw</a>\n`);
  expect(root.querySelector("h1")?.id).toBe("user-content-foo-1");
  const raw = root.querySelector<HTMLElement>("a#foo");
  const heading = root.querySelector("h1");
  let reached: Element | null = null;
  if (raw) raw.scrollIntoView = () => void (reached = raw);
  if (heading) heading.scrollIntoView = () => void (reached = heading);
  root
    .querySelector('a[href="#foo"]')
    ?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  expect(reached).toBe(raw);
  root.remove();
});
