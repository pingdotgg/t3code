import { describe, expect, it } from "vite-plus/test";

import {
  decodeComposerContextFragment,
  encodeComposerContextFragment,
  encodeComposerContextClipboardHtml,
  decodeComposerContextClipboardHtml,
} from "./composerContextClipboard.ts";

describe("composerContextClipboard", () => {
  it("preserves rich HTML while carrying context metadata", () => {
    const fragment = encodeComposerContextFragment({
      version: 1,
      source: { environmentId: "env" as never },
      records: [],
    })!;
    const rich = '<p><strong>Important</strong> <a href="https://example.com">link</a></p>';
    const html = encodeComposerContextClipboardHtml("Important link", fragment, rich);
    expect(html).toContain(rich);
    expect(decodeComposerContextClipboardHtml(html)).toEqual(JSON.parse(fragment));
  });
  it("round-trips native/browser HTML without interpreting captured content as markup", () => {
    const raw = JSON.stringify({
      version: 1,
      source: { environmentId: "env-1" },
      records: [
        {
          version: 1,
          kind: "terminal",
          contextId: "terminal",
          label: 'Build "failure"',
          terminalId: "main",
          terminalLabel: "Main",
          lineStart: 1,
          lineEnd: 1,
          text: "<script> & café",
        },
      ],
    });
    const html = encodeComposerContextClipboardHtml("<script> & café", raw);
    expect(html).toContain("&lt;script&gt; &amp; café");
    expect(html).not.toContain("<script>");
    expect(decodeComposerContextClipboardHtml(html)).toEqual(JSON.parse(raw));
    expect(
      decodeComposerContextClipboardHtml('<pre data-t2-context-fragment="%ZZ">bad</pre>'),
    ).toBeNull();
    expect(decodeComposerContextClipboardHtml("<p>Ordinary clipboard</p>")).toBeNull();
  });
  it("round-trips context whose text contains an apostrophe", () => {
    const raw = JSON.stringify({
      version: 1,
      source: { environmentId: "env-1" },
      records: [
        {
          version: 1,
          kind: "terminal",
          contextId: "terminal",
          label: "Build",
          terminalId: "main",
          terminalLabel: "Main",
          lineStart: 1,
          lineEnd: 1,
          text: "error: can't find module",
        },
      ],
    });
    const html = encodeComposerContextClipboardHtml("error: can't find module", raw);
    expect(decodeComposerContextClipboardHtml(html)).toEqual(JSON.parse(raw));
    expect(
      decodeComposerContextClipboardHtml(
        `<pre data-t2-context-fragment='${encodeURIComponent(raw).replaceAll("'", "%27")}'>x</pre>`,
      ),
    ).toEqual(JSON.parse(raw));
  });

  it("round-trips a fragment and drops records it cannot decode", () => {
    const encoded = encodeComposerContextFragment({
      version: 1,
      source: { environmentId: "env-1" as never, threadId: "thread-1" as never },
      records: [
        { version: 1, contextId: "ctx-1" as never, kind: "skill", label: "$x", name: "x" },
        { version: 1, contextId: "ctx-2" as never, kind: "image", label: "bad" } as never,
      ],
    });
    const decoded = decodeComposerContextFragment(encoded);
    expect(decoded?.source.threadId).toBe("thread-1");
    expect(decoded?.records.map((record) => record.contextId)).toEqual(["ctx-1"]);
  });
});

it("round-trips draft selectors separately from copied completed snapshots", () => {
  const selector = {
    version: 1,
    selection: "current",
    kind: "page",
    contextId: "page",
    label: "Page",
    environmentId: "env",
    pageId: "p",
    includeChildPages: false,
  };
  const record = {
    version: 1,
    kind: "block",
    contextId: "block",
    label: "Block",
    environmentId: "env",
    spaceId: "s",
    pageId: "p",
    blockId: "requested",
    resolvedBlockId: "survivor",
    title: "Page",
    snapshot: {
      version: 1,
      includeChildPages: false,
      truncated: false,
      text: "Copied snapshot",
      contentHash: `sha256:${"a".repeat(64)}`,
      sources: [
        { environmentId: "env", spaceId: "s", pageId: "p", revision: 1, blockIds: ["survivor"] },
      ],
    },
  };
  const raw = JSON.stringify({
    version: 1,
    source: { environmentId: "env" },
    selectors: [selector],
    records: [record],
  });
  const decoded = decodeComposerContextFragment(raw);
  expect(decoded).toEqual(JSON.parse(raw));
  expect(
    decodeComposerContextFragment(JSON.stringify({ ...JSON.parse(raw), records: [selector] }))
      ?.records,
  ).toEqual([]);
});
