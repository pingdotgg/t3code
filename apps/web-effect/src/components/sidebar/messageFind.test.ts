import { expect, it } from "vite-plus/test";

import { findForMessageMatch } from "./messageFind.ts";

it("opens on a word when the snippet joins paragraphs find searches apart, as apps/web (#52366)", () => {
  const parted = { snippet: "The alpha bravo update", quality: 1.1 };
  expect(findForMessageMatch(parted, "alpha bravo").query).toBe("alpha");
  expect(findForMessageMatch({ ...parted, quality: 1.25 }, "alpha bravo").query).toBe(
    "alpha bravo",
  );
});

it("opens on the longest word the snippet shows when it ends before the longest, as apps/web (#53011)", () => {
  const cut = "Please fix the sidebar…";
  expect(findForMessageMatch({ snippet: cut }, "fix configuracion").query).toBe("fix");
  expect(findForMessageMatch({ snippet: cut }, "fix sidebar").query).toBe("sidebar");
});
