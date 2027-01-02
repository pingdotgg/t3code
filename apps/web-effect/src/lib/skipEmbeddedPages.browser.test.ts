import { afterEach, expect, it } from "vite-plus/test";

import { skipEmbeddedPages } from "./skipEmbeddedPages.ts";

const poll = <A>(read: () => A) => expect.poll(read, { timeout: 5_000 });
let restore = () => {};
afterEach(() => {
  restore();
  document.body.replaceChildren();
});

it("Back skips the pages an embedded HTML file visited, as apps/web (#67140)", async () => {
  restore = skipEmbeddedPages(window.history);
  history.pushState(null, "", "#app-page-1");
  history.pushState(null, "", "#app-page-2");
  const frame = document.createElement("iframe");
  frame.srcdoc = "<p>page</p>";
  const loaded = new Promise((resolve) => frame.addEventListener("load", resolve, { once: true }));
  document.body.append(frame);
  await loaded;
  // A page the file moved to adds a session history entry of its own.
  const entries = history.length;
  frame.contentWindow!.history.pushState(null, "", "");
  expect(history.length).toBe(entries + 1);

  history.go(-1);

  await poll(() => location.hash).toBe("#app-page-1");
});
