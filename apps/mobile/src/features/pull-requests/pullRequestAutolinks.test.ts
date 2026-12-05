import { splitPullRequestBody } from "@t3tools/client-runtime/pull-request-markdown";
import { changeRequestReferenceAutolinker } from "@t3tools/client-runtime/pull-request-references";
import { setMarkdownTaskChecked } from "@t3tools/shared/markdownTaskEdits";
import { markdownTaskMarkerOffset } from "@t3tools/shared/markdownTaskList";
import { describe, expect, it } from "vite-plus/test";

import { markdownReferenceDefinitions } from "../../lib/markdownDocument";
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

  it("ignores quoted HTML attributes that look like closing code tags", () => {
    const text = 'See <code title="> </code>">#41</code> and #42.';
    expect(nativePullRequestMarkdown(text, github, false).markdown).toBe(
      'See <code title="> </code>">#41</code> and [#42](https://github.com/team/repo/issues/42).',
    );
  });

  it("ignores quoted HTML attributes that look like opening code tags", () => {
    const text = 'See <span title="<code>">example</span>, then #42.';
    expect(nativePullRequestMarkdown(text, github, false).markdown).toBe(
      'See <span title="<code>">example</span>, then [#42](https://github.com/team/repo/issues/42).',
    );
  });

  it("does not carry HTML block protection into the next paragraph", () => {
    const text = '<pre title="> <code>">#41</pre>\n\nSee #42.';
    expect(nativePullRequestMarkdown(text, github, false).markdown).toBe(
      '<pre title="> <code>">#41</pre>\n\nSee [#42](https://github.com/team/repo/issues/42).',
    );
  });

  it("leaves markdown unchanged for a host that links nothing", () => {
    const forgejo = changeRequestReferenceAutolinker({
      provider: "forgejo",
      url: "https://codeberg.org/acme/web/pulls/7",
    });
    expect(nativePullRequestMarkdown("Closes #123", forgejo, false).markdown).toBe("Closes #123");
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

  it("expands GitHub emoji in a full reference link's label but not its identifier", () => {
    const [segment] = splitPullRequestBody(
      "[:rocket:][:tada:] [:+1:] [:+1:][]\n\n[:tada:]: https://example.org\n[:+1:]: https://x.dev",
      markdownReferenceDefinitions,
    );
    expect(segment?.kind).toBe("markdown");
    const text = segment?.kind === "markdown" ? segment.text : "";
    expect(nativePullRequestMarkdown(text, github, true).markdown).toBe(
      "[🚀][:tada:] [:+1:] [:+1:][]\n\n[:tada:]: https://example.org\n[:+1:]: https://x.dev",
    );
  });

  it("keeps rewrites and task offsets aligned after a leading BOM", () => {
    const text = "\uFEFF[:+1: see](https://x.test) Fixes #12 :tada:\n- [ ] next";
    const native = nativePullRequestMarkdown(text, github, true);
    expect(native.markdown).toBe(
      "[👍 see](https://x.test) Fixes [#12](https://github.com/team/repo/issues/12) 🎉\n- [ ] next",
    );
    const marker = native.markdown.lastIndexOf("[ ]");
    expect(native.sourceOffset(marker)).toBe(text.lastIndexOf("[ ]"));
  });

  it("hands the native renderer a BOM-prefixed task list it parses as tasks", () => {
    const body = "\uFEFF- [ ] a\n- [ ] b\n";
    for (const autolinks of [github, null]) {
      const native = nativePullRequestMarkdown(body, autolinks, false);
      expect(native.markdown).toBe("- [ ] a\n- [ ] b\n");
      const offset = markdownTaskMarkerOffset(native.markdown, 1, "b", true);
      expect(setMarkdownTaskChecked(body, native.sourceOffset(offset ?? -1), true)).toBe(
        "\uFEFF- [ ] a\n- [x] b\n",
      );
    }
  });
});
