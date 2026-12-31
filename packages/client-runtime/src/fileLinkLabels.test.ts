import { expect, it } from "vite-plus/test";

import { markdownLinkTargetUrls, sameNameFileLinkLabels } from "./fileLinkLabels.ts";

it("labels only the links whose file shares its name with a different file", () => {
  const urls = markdownLinkTargetUrls(
    [
      "Check /Users/me/web/index.ts and /Users/me/server/index.ts:4.",
      "Also `src/app.ts`, [the same file](/repo/src/app.ts) and `lib/util.ts`.",
    ].join("\n\n"),
  );
  expect([...sameNameFileLinkLabels(urls, { cwd: "/repo", windowsDrivePaths: false })]).toEqual([
    ["/Users/me/web/index.ts", "index.ts · me/web"],
    ["/Users/me/server/index.ts:4", "index.ts · me/server · L4"],
  ]);
});
