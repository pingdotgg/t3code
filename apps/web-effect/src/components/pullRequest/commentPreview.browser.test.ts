import { expect, it } from "vite-plus/test";

import { pullRequestCommentPreview } from "./commentPreview.ts";

it.each([
  ["<!-- hidden -->\n> [!WARNING]\n**Guard** [this](https://example.com).", "Guard this."],
  [
    '<a href="https://example.com"><img src="badge.svg" /></a>\n<strong>Tasks keep the wrong computer</strong>',
    "Tasks keep the wrong computer",
  ],
  ["Guard the null case[^1].\n\n[^1]: Seen in production logs.", "Guard the null case."],
  ["Ship it :tada: but keep `:tada:`", "Ship it 🎉 but keep :tada:"],
  ['Linux<img src="linux.svg">Windows', "Linux Windows"],
  ['Fixed.<img alt="Screenshot" src="a.png">Done', "Fixed. Screenshot Done"],
  ["- [x] Ran the tests\n- [ ] Update the docs", "[x] Ran the tests [ ] Update the docs"],
])("previews %s as one line of readable text", (body, expected) => {
  expect(pullRequestCommentPreview(body, "github")).toBe(expected);
});

it("expands emoji shortcodes from GitLab comments too, as apps/web (#62541)", () => {
  expect(
    pullRequestCommentPreview(
      ":bulb: *Suggestion:* keep `:bulb:` and :custom_team_icon:",
      "gitlab",
    ),
  ).toBe("💡 Suggestion: keep :bulb: and :custom_team_icon:");
});
