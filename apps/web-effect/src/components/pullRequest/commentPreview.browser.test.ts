import { expect, it } from "vite-plus/test";

import { pullRequestCommentPreview } from "./commentPreview.ts";

it("expands emoji shortcodes from GitLab comments too, as apps/web (#62541)", () => {
  expect(
    pullRequestCommentPreview(
      ":bulb: *Suggestion:* keep `:bulb:` and :custom_team_icon:",
      "gitlab",
    ),
  ).toBe("💡 Suggestion: keep :bulb: and :custom_team_icon:");
});
