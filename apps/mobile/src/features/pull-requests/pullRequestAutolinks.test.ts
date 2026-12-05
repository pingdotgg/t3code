import { changeRequestReferenceAutolinker } from "@t3tools/client-runtime/pull-request-references";
import { describe, expect, it } from "vite-plus/test";

import { nativePullRequestMarkdown } from "./pullRequestAutolinks";

const github = changeRequestReferenceAutolinker({
  provider: "github",
  url: "https://github.com/team/repo/pull/8",
});

describe("nativePullRequestMarkdown", () => {
  it("links the host's references in prose", () => {
    expect(nativePullRequestMarkdown("Closes #123, see @julius", github, false).markdown).toBe(
      "Closes [#123](https://github.com/team/repo/issues/123), see [@julius](https://github.com/julius)",
    );
  });

  it("leaves code, links, images, escapes and definitions alone", () => {
    const text =
      "`#123 @person abc1234`\n\n```\n#123\n```\n\n[#123](https://example.com) ![#123](image.png) https://example.com/#123 user@example.com \\#123 1234567\n\n[ref]: https://example.com/#123";
    expect(nativePullRequestMarkdown(text, github, false).markdown).toBe(text);
  });

  it("does not nest links inside HTML anchors or code", () => {
    const text = 'See <a href="https://example.com">#12</a> and <code>#13</code>, then #14.';
    expect(nativePullRequestMarkdown(text, github, false).markdown).toBe(
      'See <a href="https://example.com">#12</a> and <code>#13</code>, then [#14](https://github.com/team/repo/issues/14).',
    );
  });

  it("expands GitHub emoji aliases in prose and link labels, mapping offsets back", () => {
    const text =
      "- [ ] Ship :tada: #1 `:tada:`\n- [ ] [:+1: docs](https://x.dev/:tada:) https://x.dev/:tada: :asterisk:";
    const native = nativePullRequestMarkdown(text, github, true);
    expect(native.markdown).toBe(
      "- [ ] Ship 🎉 [#1](https://github.com/team/repo/issues/1) `:tada:`\n- [ ] [👍 docs](https://x.dev/:tada:) https://x.dev/:tada: \\*️⃣",
    );
    const marker = native.markdown.lastIndexOf("[ ]");
    expect(native.sourceOffset(marker)).toBe(text.lastIndexOf("[ ]"));
  });

  it("links the host's references in prose for issue URLs too", () => {
    const githubIssue = changeRequestReferenceAutolinker({
      provider: "github",
      url: "https://github.com/team/repo/issues/8",
    });
    expect(nativePullRequestMarkdown("Fix opened in #38661.", githubIssue, false).markdown).toBe(
      "Fix opened in [#38661](https://github.com/team/repo/issues/38661).",
    );
    const gitlabIssue = changeRequestReferenceAutolinker({
      provider: "gitlab",
      url: "https://gitlab.com/group/project/-/issues/8",
    });
    expect(nativePullRequestMarkdown("See !15 and #16.", gitlabIssue, false).markdown).toBe(
      "See [!15](https://gitlab.com/group/project/-/merge_requests/15) and [#16](https://gitlab.com/group/project/-/issues/16).",
    );
  });
});
