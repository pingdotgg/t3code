import { EnvironmentId, ThreadId } from "@t2code/contracts/baseSchemas";
import { DEFAULT_READ_ALOUD_SETTINGS } from "@t2code/contracts/readAloud";
import { splitMarkdown } from "@t2code/shared/markdownChunks";
import { readAloudText } from "@t2code/shared/read-aloud";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { type ReactElement } from "react";
import { createPortal } from "react-dom";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import "../index.css";

import { filesystemEnvironment } from "../state/filesystem";
import { hostRightPanel, useRightPanelStore, selectActiveRightPanelSurface } from "../rightPanelStore";
import type { MarkdownExtensions } from "../markdown/wordsHast";
import { setMarkdownTaskChecked } from "@t2code/shared/markdownTaskEdits";
import { HostImageUrlContext } from "./chat/hostImageUrl";
import { getSyntaxHighlighterPromise } from "~/lib/syntaxHighlighting";

const { workspaceSearch, filesystemMetadata } = vi.hoisted(() => ({
  workspaceSearch: vi.fn(),
  filesystemMetadata: vi.fn(),
}));
const parsedSources = vi.hoisted(() => [] as string[]);
const resolvedFaviconUrls = vi.hoisted(() => new Set<string>());
const nativeFileDrag = vi.hoisted(() => ({ enabled: false }));
vi.mock(import("@t2code/shared/favicon"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    faviconUrlForOrigin: (...args: Parameters<typeof actual.faviconUrlForOrigin>) => {
      const resolved = actual.faviconUrlForOrigin(...args);
      if (resolved === null) return null;
      resolvedFaviconUrls.add(resolved);
      // Avoid live favicon fetches (and empty-404 onError races) in browser tests.
      return "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
    },
  };
});
vi.mock(import("../useNativeFileDrag"), async (original) => {
  const actual = await original();
  return {
    useNativeFileDrag: (...args: Parameters<typeof actual.useNativeFileDrag>) => {
      const drag = actual.useNativeFileDrag(...args);
      return nativeFileDrag.enabled ? { ...drag, draggable: true } : drag;
    },
  };
});
vi.mock(import("../markdown/wordsHast"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    wordsHast: (source, options) => {
      parsedSources.push(source);
      return actual.wordsHast(source, options);
    },
  };
});

const modelMentionScans = vi.hoisted(() => ({ count: 0 }));
vi.mock(import("@t2code/client-runtime/composer-model-mentions"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    collectComposerModelMentions: (text) => {
      modelMentionScans.count += 1;
      return actual.collectComposerModelMentions(text);
    },
  };
});

vi.mock(import("../state/use-atom-query-runner"), async (original) => ({
  ...(await original()),
  useAtomQueryRunner: ((family: unknown) =>
    family === filesystemEnvironment.getMetadata ? filesystemMetadata : workspaceSearch) as never,
}));

// Atoms derived from the server config run in the real registry over a missing config.
vi.mock(import("../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const noConfig = Atom.make(null);
  const modelsConfig = Atom.make({
    environment: { platform: { os: "darwin" }, capabilities: {} },
    availableEditors: [],
    settings: { providerInstances: {} },
    providers: [
      {
        instanceId: "codex",
        driver: "codex",
        displayName: "Codex",
        models: [{ slug: "gpt-6.1", name: "GPT-6.1", isCustom: false, capabilities: {} }],
      },
    ],
  });
  const hostConfig = (os: string, windowsDrivePaths: boolean) =>
    Atom.make({
      environment: { platform: { os }, capabilities: { windowsDrivePaths } },
      availableEditors: [],
      settings: { providerInstances: {} },
      providers: [],
    });
  const hostConfigs: Record<string, ReturnType<typeof hostConfig>> = {
    "host-linux": hostConfig("linux", false),
    "host-windows": hostConfig("windows", true),
  };
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: ((environmentId: string) =>
        environmentId === "models"
          ? modelsConfig
          : (hostConfigs[environmentId] ?? noConfig)) as never,
    },
  };
});
vi.mock(import("../state/session"), async (original) => {
  const { AuthStandardClientScopes } = await import("@t2code/contracts/auth");
  const granted = new Set<string>(AuthStandardClientScopes);
  const hasScope = (environmentId: unknown, scope: string) =>
    environmentId !== null && granted.has(scope);
  return {
    ...(await original()),
    useEnvironmentScope: hasScope as never,
    readEnvironmentScope: hasScope as never,
    readPreparedConnection: ((environmentId: unknown) =>
      environmentId === "media" ? { httpBaseUrl: "http://media.test" } : null) as never,
  };
});
const deniedEnvironmentId = vi.hoisted(() => "denied-environment");
vi.mock(import("../state/filesystem"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useFilesystemReadAccess: ((environmentId: EnvironmentId | null) =>
      environmentId === deniedEnvironmentId
        ? { canReadFiles: false, isPending: false, error: null }
        : actual.useFilesystemReadAccess(environmentId)) as never,
  };
});
const contextMenuChoice = vi.hoisted(() => ({ value: null as string | null }));
vi.mock(import("../localApi"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    readLocalApi: (() =>
      contextMenuChoice.value === null
        ? actual.readLocalApi()
        : { contextMenu: { show: async () => contextMenuChoice.value } }) as never,
  };
});
const threadWorktrees = vi.hoisted(() => new Map<string, string>());
vi.mock(import("../state/entities"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    readThreadShell: ((ref: { threadId: string }) => {
      const worktreePath = threadWorktrees.get(ref.threadId);
      return worktreePath === undefined ? actual.readThreadShell(ref as never) : { worktreePath };
    }) as never,
  };
});
vi.mock(import("../remoteOpen"), async (original) => ({
  ...(await original()),
  useRemoteOpenResolution: () => ({ state: { mode: "local-exec" }, isResolved: true }) as never,
}));
const { renderDiagram } = vi.hoisted(() => ({
  renderDiagram: vi.fn<(source: string) => Promise<string> | undefined>(),
}));
// Control rendering latency without running Mermaid layout.
vi.mock(import("./chat/MermaidDiagram"), async (original) => {
  const { use } = await import("react");
  return {
    ...(await original()),
    MermaidDiagram: ({ source }: { source: string }) => {
      const pending = renderDiagram(source);
      return <svg role="img" aria-label={pending ? use(pending) : "Diagram"} />;
    },
  };
});

const appearance = vi.hoisted(() => ({
  value: "light" as "light" | "dark",
  listeners: new Set<() => void>(),
}));
vi.mock(import("../hooks/useTheme"), async (original) => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (listener: () => void) => {
    appearance.listeners.add(listener);
    return () => appearance.listeners.delete(listener);
  };
  return {
    ...(await original()),
    useRenderedAppearance: () => useSyncExternalStore(subscribe, () => appearance.value),
  };
});

const settingsOverrides = vi.hoisted(() => ({ mathRenderingEnabled: false }));
vi.mock(import("../hooks/useSettings"), async (original) => {
  const actual = await original();
  type Settings = ReturnType<typeof actual.getClientSettings>;
  function useClientSettings<T = Settings>(select?: (settings: Settings) => T): T {
    const settings = { ...actual.getClientSettings(), ...settingsOverrides };
    return select ? select(settings) : (settings as T);
  }
  return { ...actual, useClientSettings };
});

import ChatMarkdown from "./ChatMarkdown";
import { ChunkedMarkdown } from "./files/ChunkedMarkdown";
import { chatMarkdownClipboardPayload, serializeRenderedMarkdownFragment, serializeTableElementForChat, serializeTableElementToCsv, serializeTableElementToHtml } from "@t2code/shared/markdownClipboard";
import { AudioPreview } from "./files/AudioPreview";

it("paints the block and the repeated word being read aloud, and clears them on stop", async () => {
  const markdown =
    "Status amber complete.\n\nStatus cedar complete.\n\n- The cat saw the **cat** nap.\n  - nested cat\n\nThen:\n\n1. The server starts.\n\n   The server stops.\n\n- Check the logs.\n  > Check the docs.\n\nSources:\n\n- See https://github.com/pingdotgg/t3code\n  - Nested child one\n  - More on GitHub\n- > Quoted alpha words.";
  const reply = (isStreaming: boolean) => (
    <div ref={readAloudHighlightRoot("reply")}>
      <ChatMarkdown
        cwd={undefined}
        text={markdown}
        streamingId="reply"
        isStreaming={isStreaming}
        speechOffsets
      />
    </div>
  );
  await using screen = await render(reply(true));
  await screen.rerender(reply(false));
  const reading = readAloudController.start("reply", markdown, {
    ...DEFAULT_READ_ALOUD_SETTINGS,
    provider: "system",
  });
  // A failed expectation must not leave the reply reading for the next test.
  onTestFinished(() => readAloudController.stop());
  await vi.waitFor(() => expect(readAloudController.getSnapshot().status).toBe("playing"));
  // The read-aloud ::highlight rules match only under this marker, set before the first word.
  const marked = () => document.documentElement.hasAttribute("data-read-aloud-highlights");
  expect(marked()).toBe(true);
  const spoken = readAloudText(markdown, true);
  const painted = (name: string) => [...(CSS.highlights.get(name) ?? [])].map(String);
  for (const word of ["amber", "cedar"]) {
    const start = spoken.indexOf(word);
    await act(() => readAloudWords.emit({ start, end: start + word.length }));
    expect(painted("t2-read-aloud-block")).toEqual([`Status ${word} complete.`]);
    expect(painted("t2-read-aloud-word")).toEqual([word]);
  }
  const second = spoken.indexOf("cat nap");
  await act(() => readAloudWords.emit({ start: second, end: second + 3 }));
  expect(painted("t2-read-aloud-word")).toEqual(["cat"]);
  expect(
    [...(CSS.highlights.get("t2-read-aloud-word") ?? [])][0]?.startContainer.parentElement?.tagName,
  ).toBe("STRONG");
  expect(painted("t2-read-aloud-block")).toEqual(["The cat saw the cat nap."]);
  // Only the list item has a range; its second paragraph must not light the first.
  const stops = spoken.indexOf("The server stops");
  await act(() => readAloudWords.emit({ start: stops, end: stops + 3 }));
  expect(painted("t2-read-aloud-block")).toEqual(["The server stops."]);
  expect([...(CSS.highlights.get("t2-read-aloud-word") ?? [])][0]?.startContainer.textContent).toBe(
    "The server stops.",
  );
  // A tight item shows its words bare, so a quote under it must not take them.
  const logs = spoken.indexOf("Check the logs");
  await act(() => readAloudWords.emit({ start: logs, end: logs + 5 }));
  expect(painted("t2-read-aloud-block")).toEqual(["Check the logs."]);
  // The quote under it is its own block, though only the item has a range.
  const docs = spoken.indexOf("Check the docs");
  await act(() => readAloudWords.emit({ start: docs, end: docs + 5 }));
  expect(painted("t2-read-aloud-block")).toEqual(["Check the docs."]);
  expect([...(CSS.highlights.get("t2-read-aloud-word") ?? [])][0]?.startContainer.textContent).toBe(
    "Check the docs.",
  );
  // A link spoken by name shows no "on" or "GitHub"; the sublist under it must not take them.
  const on = spoken.indexOf("on GitHub");
  await act(() => readAloudWords.emit({ start: on, end: on + 2 }));
  expect(painted("t2-read-aloud-block").map((block) => block.trim())).toEqual([
    "See https://github.com/pingdotgg/t3code",
  ]);
  expect(painted("t2-read-aloud-word")).toEqual([]);
  // An item that starts with a quote shows no words of its own; the quote's are found.
  const alpha = spoken.indexOf("alpha");
  await act(() => readAloudWords.emit({ start: alpha, end: alpha + 5 }));
  expect(painted("t2-read-aloud-block")).toEqual(["Quoted alpha words."]);
  expect(painted("t2-read-aloud-word")).toEqual(["alpha"]);
  readAloudController.stop();
  await reading;
  expect(marked()).toBe(false);
  expect(painted("t2-read-aloud-word")).toEqual([]);
  expect(painted("t2-read-aloud-block")).toEqual([]);
});

it("reads from a clicked block or a selected point only while that reply is read", async () => {
  const markdown =
    "Intro.\n\nSecond **part** here.\n\n- First item\n- Second item\n\n```sh\nls\n```\n\n| Step | Result |\n| --- | --- |\n| Read | 1 file |\n| Edit | 12 passed |";
  await using screen = await render(
    <div
      ref={readAloudHighlightRoot("reply")}
      onClick={(event) => void jumpReadAloudOnClick("reply", markdown, event.nativeEvent)}
    >
      <ChatMarkdown cwd={undefined} text={markdown} speechOffsets />
    </div>,
  );
  const settings = { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "system" as const };
  const blockRead = async () => {
    await act(() => readAloudWords.emit({ start: 0, end: 1 }));
    return readAloudController.getHighlight()?.block.start;
  };
  const paragraph = screen.getByText("here.", { exact: false });
  await paragraph.click();
  expect(readAloudController.isReading("reply")).toBe(false);

  const reading = readAloudController.start("reply", markdown, settings);
  await vi.waitFor(() => expect(readAloudController.getSnapshot().status).toBe("playing"));
  // Words gives paragraphs no source range, so their words find the block.
  await paragraph.click();
  await vi.waitFor(async () => expect(await blockRead()).toBe(markdown.indexOf("Second")));
  await screen.getByText("Second item").click();
  await vi.waitFor(async () => expect(await blockRead()).toBe(markdown.indexOf("Second item")));
  // Code blocks keep their clicks.
  await screen.getByText("ls").click();
  expect(await blockRead()).toBe(markdown.indexOf("Second item"));

  const part = screen.getByText("part").element().firstChild;
  expect(part && readAloudSourceAt("reply", markdown, part, 2)).toBe(markdown.indexOf("part"));
  // A list item's source range must not pull a later word back to the item's start.
  const item = screen.getByText("Second item").element().firstChild;
  expect(item && readAloudSourceAt("reply", markdown, item, 7)).toBe(markdown.lastIndexOf("item"));
  // Cells hold no whitespace between them; a cell's word must not run into its neighbors.
  const cell = screen.getByText("Edit", { exact: true }).element().firstChild;
  expect(cell && readAloudSourceAt("reply", markdown, cell, 0)).toBe(markdown.indexOf("Edit"));
  expect(readAloudSourceAt("other", markdown, document.body, 0)).toBeNull();
  readAloudController.stop();
  await reading;
});

it("highlights the words of a block whose last word renders as a chip or with a footnote mark", async () => {
  const markdown =
    "Run the tests and open `apps/server/src/speech/SpeechAligner.ts:120`\n\nThis is cited[^1]\n\nSeen[^1] in 1 place, per the docs[^2] and guide[^2].\n\n[^1]: Spec.\n\n[^2]: https://Example.COM/docs explains details.";
  await using screen = await render(
    <div ref={readAloudHighlightRoot("reply")}>
      <ChatMarkdown cwd="/tmp/project" text={markdown} speechOffsets />
    </div>,
  );
  const reading = readAloudController.start("reply", markdown, {
    ...DEFAULT_READ_ALOUD_SETTINGS,
    provider: "system",
  });
  await vi.waitFor(() => expect(readAloudController.getSnapshot().status).toBe("playing"));
  const spoken = readAloudText(markdown, true);
  const painted = async (word: string, at = spoken.indexOf(word)) => {
    await act(() => readAloudWords.emit({ start: at, end: at + word.length }));
    return [...(CSS.highlights.get("t2-read-aloud-word") ?? [])].map(
      (range) =>
        `${range.startContainer.parentElement?.closest("sup") ? "mark " : ""}${String(range)}`,
    );
  };
  expect(await painted("tests")).toEqual(["tests"]);
  expect(await painted("This")).toEqual(["This"]);
  // The mark is not said, so the spoken "1" is the reply's own.
  expect(await painted("1", spoken.indexOf(" 1 ") + 1)).toEqual(["1"]);
  expect(await painted("explains")).toEqual(["explains"]);
  const spec = screen.getByText("Spec.", { exact: false }).element().firstChild;
  expect(spec && readAloudSourceAt("reply", markdown, spec, 0)).toBe(markdown.indexOf("Spec."));
  readAloudController.stop();
  await reading;
});

it("highlights and seeks words on either side of raw <br> tags", async () => {
  const markdown = "| Step | Result |\n| --- | --- |\n| Run tests<br>Fix lint | Done |";
  await using screen = await render(
    <div
      ref={readAloudHighlightRoot("reply")}
      onClick={(event) => void jumpReadAloudOnClick("reply", markdown, event.nativeEvent)}
    >
      <ChatMarkdown cwd={undefined} text={markdown} speechOffsets />
    </div>,
  );
  const reading = readAloudController.start("reply", markdown, {
    ...DEFAULT_READ_ALOUD_SETTINGS,
    provider: "system",
  });
  await vi.waitFor(() => expect(readAloudController.getSnapshot().status).toBe("playing"));
  const spoken = readAloudText(markdown, true);
  const fixAt = spoken.indexOf("Fix");
  expect(fixAt).toBeGreaterThan(-1);
  await act(() => readAloudWords.emit({ start: fixAt, end: fixAt + 3 }));
  expect([...(CSS.highlights.get("t3-read-aloud-word") ?? [])].map(String)).toEqual(["Fix"]);
  const cell = screen.getByText("Fix lint", { exact: false }).element();
  const fixNode = [...cell.childNodes].find((node) => node.textContent?.includes("Fix"));
  expect(fixNode && readAloudSourceAt("reply", markdown, fixNode, 0)).toBe(markdown.indexOf("Fix"));
  readAloudController.stop();
  await reading;
});

it.each([
  ["a file chip", "/tmp/project"],
  ["inline code", undefined],
])("highlights the words a reply repeats after a path shown as %s", async (_shown, cwd) => {
  const markdown = "Open `src/app.ts:12` then L, the next line of app.ts in src";
  await using _screen = await render(
    <div ref={readAloudHighlightRoot("reply")}>
      <ChatMarkdown cwd={cwd} text={markdown} speechOffsets />
    </div>,
  );
  const reading = readAloudController.start("reply", markdown, {
    ...DEFAULT_READ_ALOUD_SETTINGS,
    provider: "system",
  });
  await vi.waitFor(() => expect(readAloudController.getSnapshot().status).toBe("playing"));
  const spoken = readAloudText(markdown, true);
  expect(spoken).toBe("Open app.ts line 12 then L, the next line of app.ts in src.");
  const painted = async (at: number, word: string) => {
    await act(() => readAloudWords.emit({ start: at, end: at + word.length }));
    return [...(CSS.highlights.get("t2-read-aloud-word") ?? [])].map(
      (range) =>
        `${range.startContainer.parentElement?.closest("code, .chat-markdown-file-link") ? "path" : "prose"}: ${String(range)}`,
    );
  };
  expect(await painted(spoken.indexOf("app.ts"), "app.ts")).toEqual(["path: app.ts"]);
  // "line" is said for the path but shown nowhere in it, so the reply's own "line" stays unlit.
  expect(await painted(spoken.indexOf("line"), "line")).toEqual([]);
  expect(await painted(spoken.indexOf("12"), "12")).toEqual(["path: 12"]);
  // The chip's "L12" and the path's folder are not words the reply says.
  expect(await painted(spoken.indexOf("L,"), "L")).toEqual(["prose: L"]);
  expect(await painted(spoken.lastIndexOf("line"), "line")).toEqual(["prose: line"]);
  expect(await painted(spoken.lastIndexOf("app.ts"), "app.ts")).toEqual(["prose: app.ts"]);
  expect(await painted(spoken.lastIndexOf("src"), "src")).toEqual(["prose: src"]);
  readAloudController.stop();
  await reading;
});

it("highlights an inline-code path inside a link label as written", async () => {
  const markdown = "See [`/tmp/a.ts`](https://example.com) then `/tmp/a.ts`";
  await using _screen = await render(
    <div ref={readAloudHighlightRoot("reply")}>
      <ChatMarkdown cwd="/tmp/project" text={markdown} speechOffsets />
    </div>,
  );
  const reading = readAloudController.start("reply", markdown, {
    ...DEFAULT_READ_ALOUD_SETTINGS,
    provider: "system",
  });
  await vi.waitFor(() => expect(readAloudController.getSnapshot().status).toBe("playing"));
  const spoken = readAloudText(markdown, true);
  expect(spoken).toBe("See /tmp/a.ts then a.ts.");
  const pathAt = spoken.indexOf("/tmp/a.ts");
  await act(() => readAloudWords.emit({ start: pathAt, end: pathAt + "/tmp/a.ts".length }));
  expect([...(CSS.highlights.get("t3-read-aloud-word") ?? [])].map(String)).toEqual(["/tmp/a.ts"]);
  const fileAt = spoken.lastIndexOf("a.ts");
  await act(() => readAloudWords.emit({ start: fileAt, end: fileAt + "a.ts".length }));
  expect([...(CSS.highlights.get("t3-read-aloud-word") ?? [])].map(String)).toEqual(["a.ts"]);
  readAloudController.stop();
  await reading;
});

it("finds a paragraph whose last word is a rendered formula, not an earlier heading that starts alike", async () => {
  settingsOverrides.mathRenderingEnabled = true;
  const spokenMath: Record<string, string> = {
    "L = \\sum_{i=1}^{n} (y_i - \\hat{y}_i)^2":
      "L equals the sum from i equals 1 to n of open paren y sub i minus y hat sub i close paren squared",
    n: "n",
    "\\hat{y}_i": "y hat sub i",
    i: "i",
  };
  readAloudMath.words = (tex) => spokenMath[tex];
  const markdown =
    "## The math behind the alignment\n\nThe aligner minimizes the squared error $L = \\sum_{i=1}^{n} (y_i - \\hat{y}_i)^2$ over $n$ samples, where $\\hat{y}_i$ is the predicted start of word $i$.";
  await using _screen = await render(
    <div ref={readAloudHighlightRoot("reply")}>
      <ChatMarkdown cwd={undefined} text={markdown} speechOffsets />
    </div>,
  );
  const reading = readAloudController.start("reply", markdown, {
    ...DEFAULT_READ_ALOUD_SETTINGS,
    provider: "system",
  });
  await vi.waitFor(() => expect(readAloudController.getSnapshot().status).toBe("playing"));
  const spoken = readAloudText(markdown, true, { math: readAloudMath.words });
  const at = spoken.indexOf("The aligner");
  await act(() => readAloudWords.emit({ start: at, end: at + 3 }));
  const word = [...(CSS.highlights.get("t2-read-aloud-word") ?? [])][0];
  expect(String(word)).toBe("The");
  expect(word?.startContainer.parentElement?.tagName).toBe("P");

  // A formula's words tint it whole; no text highlight runs through math, whose glyphs it covers.
  const hat = spoken.lastIndexOf("y hat sub i");
  await act(() => readAloudWords.emit({ start: hat, end: hat + 1 }));
  const tinted = (level: string) =>
    [...document.querySelectorAll(`[data-read-aloud="${level}"]`)].map((element) =>
      element.querySelector("svg")?.getAttribute("aria-label"),
    );
  expect(tinted("word")).toEqual(["\\hat{y}_i"]);
  expect(tinted("block")).toHaveLength(3);
  expect([...(CSS.highlights.get("t2-read-aloud-word") ?? [])]).toEqual([]);
  const svgs = [...document.querySelectorAll("svg")];
  for (const painted of CSS.highlights.get("t2-read-aloud-block") ?? [])
    expect(svgs.some((svg) => (painted as Range).intersectsNode(svg))).toBe(false);
  readAloudController.stop();
  await reading;
  expect(document.querySelector("[data-read-aloud]")).toBeNull();
  readAloudMath.words = undefined;
});

it("tints a block formula while its words are spoken", async () => {
  settingsOverrides.mathRenderingEnabled = true;
  readAloudMath.words = (tex) =>
    tex.includes("\\pi") ? "e to the i pi plus one equals zero" : undefined;
  const markdown = "Euler wrote:\n\n$$\ne^{i\\pi} + 1 = 0\n$$\n\nAnd that was that.";
  await using _screen = await render(
    <div ref={readAloudHighlightRoot("reply")}>
      <ChatMarkdown cwd={undefined} text={markdown} speechOffsets />
    </div>,
  );
  const reading = readAloudController.start("reply", markdown, {
    ...DEFAULT_READ_ALOUD_SETTINGS,
    provider: "system",
  });
  await vi.waitFor(() => expect(readAloudController.getSnapshot().status).toBe("playing"));
  const spoken = readAloudText(markdown, true, { math: readAloudMath.words });
  const plus = spoken.indexOf("plus");
  await act(() => readAloudWords.emit({ start: plus, end: plus + 4 }));
  const tinted = document.querySelector<HTMLElement>('[data-read-aloud="word"]');
  expect(tinted?.dataset.markdownMath).toBe("display");
  // The next paragraph is read as text again.
  const after = spoken.indexOf("that.");
  await act(() => readAloudWords.emit({ start: after, end: after + 4 }));
  expect(document.querySelector('[data-read-aloud="word"]')).toBeNull();
  expect([...(CSS.highlights.get("t2-read-aloud-word") ?? [])].map(String)).toEqual(["that"]);
  readAloudController.stop();
  await reading;
  readAloudMath.words = undefined;
});

function setup() {
  appearance.value = "light";
  parsedSources.length = 0;
  resolvedFaviconUrls.clear();
  settingsOverrides.mathRenderingEnabled = false;
  nativeFileDrag.enabled = false;
  renderDiagram.mockReset();
  threadWorktrees.clear();
  contextMenuChoice.value = null;
  workspaceSearch.mockReset().mockResolvedValue(AsyncResult.success({ entries: [] }));
  filesystemMetadata.mockReset().mockResolvedValue(AsyncResult.success({ entries: [null] }));
}

function renderText(text: string, props: Partial<Parameters<typeof ChatMarkdown>[0]> = {}) {
  return render(<ChatMarkdown cwd="/tmp/project" text={text} {...props} />);
}

function buttonsLabelled(container: HTMLElement, label: string) {
  return [...container.querySelectorAll<HTMLButtonElement>("button")].filter(
    (button) => button.getAttribute("aria-label") === label,
  );
}

const USER_MESSAGE = { userMessage: true };

it("keeps decimal markers in nested user lists while documents keep their counter styles", async () => {
  setup();
  const text = "1. Outer\n   1. Nested\n   7. Skipped\n      1. Deeper\n      4. Fourth";
  await using screen = await render(
    <div className="grid grid-cols-2 gap-8 p-8">
      <section>
        <h2>User message</h2>
        <ChatMarkdown
          cwd={undefined}
          text={text}
          className="user-message-markdown"
          extensions={USER_MESSAGE}
        />
      </section>
      <section>
        <h2>Markdown preview</h2>
        <ChatMarkdown cwd={undefined} text={text} />
      </section>
    </div>,
  );
  await expect.element(screen.getByText("User message", { exact: true })).toBeVisible();
  const [message, preview] = screen.container.querySelectorAll(".chat-markdown");
  expect(
    [...message!.querySelectorAll("ol")].map((list) => getComputedStyle(list).listStyleType),
  ).toEqual(["decimal", "decimal", "decimal"]);
  expect(
    [...preview!.querySelectorAll("ol")].map((list) => getComputedStyle(list).listStyleType),
  ).toEqual(["decimal", "lower-alpha", "lower-roman"]);
});

it("shows unavailable audio when a workspace embed has no thread", async () => {
  setup();
  await using screen = await renderText("![recording](clip.wav)");
  expect(screen.container.textContent).toContain("Audio unavailable");
  expect(screen.container.textContent).not.toContain("Loading audio");
  expect(screen.container.querySelector("audio")).toBeNull();
});

it("loads a host image through the page's own route when there is no environment", async () => {
  setup();
  const pixel =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
  const hostImageUrl = vi.fn((_path: string) => pixel);
  await using screen = await render(
    <HostImageUrlContext value={hostImageUrl}>
      <ChatMarkdown cwd={undefined} text="![Shot](</work/my shot.png>)" />
    </HostImageUrlContext>,
  );
  await expect.element(screen.getByAltText("Shot")).toHaveAttribute("src", pixel);
  expect(new Set(hostImageUrl.mock.calls.map(([path]) => path))).toEqual(
    new Set(["/work/my shot.png"]),
  );
});

it("treats a thread link on the app's own origin as a thread, not a web page", async () => {
  setup();
  const origin = window.location.origin;
  const otherPort = new URL(origin);
  otherPort.port = String(Number(otherPort.port || 80) + 1);
  await using screen = await render(
    <ChatMarkdown
      cwd={undefined}
      text={[
        "- [Hosted](https://app.t2.codes/threads/env-1/thread-1)",
        `- [Short](${origin}/env-1/thread-1)`,
        `- [Canonical](${origin}/threads/env-1/thread-1)`,
        `- [Elsewhere](${otherPort.origin}/threads/env-1/thread-1)`,
      ].join("\n")}
    />,
  );
  await expect.element(screen.getByText("Elsewhere")).toBeVisible();
  const webLinks = [...screen.container.querySelectorAll("a[target=_blank]")].map(
    (anchor) => anchor.textContent,
  );
  expect(webLinks).toEqual(["Elsewhere"]);
});

it("keeps a relative workflow run link in the app instead of opening a new window", async () => {
  setup();
  await using screen = await render(
    <ChatMarkdown cwd={undefined} text="[Open workflow run](/workflows?env=env-1&run=run-1)" />,
  );
  await expect.element(screen.getByText("Open workflow run")).toBeVisible();
  expect(screen.container.querySelectorAll("a[target=_blank]")).toHaveLength(0);
  await userEvent.click(screen.getByRole("link", { name: "Open workflow run" }));
  await vi.waitFor(() => {
    expect(screen.router?.state.location.pathname).toBe("/workflows");
    expect(screen.router?.state.location.search).toMatchObject({ env: "env-1", run: "run-1" });
  });
});

it("reuses the parse of a remounted message that has stable extensions", async () => {
  setup();
  const extensions = { userMessage: true };
  const message = <ChatMarkdown cwd="/tmp/project" text="Cached text" extensions={extensions} />;
  {
    await using first = await render(
      <ChatMarkdown cwd="/tmp/project" text="Cached text" extensions={extensions} isStreaming />,
    );
    await first.rerender(message);
  }
  await using screen = await render(message);
  await expect.element(screen.getByText("Cached text")).toBeVisible();
  const parses = () => parsedSources.filter((source) => source === "Cached text").length;
  expect(parses()).toBe(1);
  await screen.rerender(
    <ChatMarkdown cwd="/tmp/project" text="Cached text" extensions={{ userMessage: true }} />,
  );
  expect(parses()).toBe(2);
});

it("highlights a code block's own source when an earlier block of the same length was cached", async () => {
  setup();
  const highlightedText = (container: HTMLElement) =>
    container.querySelector(".chat-markdown-shiki")?.textContent?.trim();
  // These two lines share a 32-bit FNV-1a hash and a length.
  const first = 'const commitSha = "f36a6d8fe0aa";';
  const second = 'const commitSha = "cb06f8d135b3";';
  // The block suspends until the shared highlighter loads, which can outlast vi.waitFor on a busy runner.
  await getSyntaxHighlighterPromise("ts");
  {
    await using screen = await renderText(`\`\`\`ts\n${first}\n\`\`\``);
    await vi.waitFor(() => expect(highlightedText(screen.container)).toBe(first));
  }
  await using screen = await renderText(`\`\`\`ts\n${second}\n\`\`\``);
  await vi.waitFor(() => expect(highlightedText(screen.container)).toBe(second));
});

describe("Markdown fence previews", () => {
  it.each(["markdown", "md"])(
    "switches a %s fence between source and rendered Markdown",
    async (language) => {
      setup();
      const source = "# Release notes\n\nThis is **ready**.";
      const text = [`\`\`\`${language}`, source, "```"].join("\n");
      const message = (isStreaming: boolean) => (
        <ChatMarkdown
          cwd="/tmp/project"
          text={text}
          isStreaming={isStreaming}
          previewMarkdownFences
        />
      );

      await using screen = await render(message(true));
      const showPreview = screen.getByRole("button", { name: "Show rendered markdown" });
      const heading = screen.getByRole("heading", { name: "Release notes" });
      await expect.element(showPreview).not.toBeInTheDocument();

      await screen.rerender(message(false));
      await expect.element(heading).not.toBeInTheDocument();
      await showPreview.click();
      await expect.element(heading).toBeVisible();
      expect(screen.container.querySelector("strong")?.textContent).toBe("ready");

      using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
      await screen.getByRole("button", { name: "Copy code" }).click();
      expect(write).toHaveBeenCalledWith(source);

      await screen.getByRole("button", { name: "Show markdown source" }).click();
      await expect.element(heading).not.toBeInTheDocument();
      await expect.element(showPreview).toBeVisible();
    },
  );

  it("only offers previews for Markdown fences in enabled messages", async () => {
    setup();
    const text = "```md\n# Example\n```\n\n```text\n# Plain text\n```";
    await using screen = await renderText(text);
    expect(buttonsLabelled(screen.container, "Show rendered markdown")).toHaveLength(0);
    await screen.rerender(<ChatMarkdown cwd="/tmp/project" text={text} previewMarkdownFences />);
    expect(buttonsLabelled(screen.container, "Show rendered markdown")).toHaveLength(1);
  });
});

describe("ChatMarkdown code block language", () => {
  it("labels a gitignore fence as gitignore while it highlights as ini", async () => {
    setup();
    await using screen = await render(
      <ChatMarkdown cwd="/tmp/project" text={"```gitignore\n# deps\nnode_modules/\n```"} />,
    );

    await expect.element(screen.getByText("gitignore", { exact: true })).toBeVisible();
    expect(screen.container.querySelector("[aria-label='Language: ini']")).toBeNull();
    expect(screen.container.querySelector("[data-language]")?.getAttribute("data-language")).toBe(
      "gitignore",
    );
    // Plain-text fallback paints every token one colour; ini colours the comment apart.
    await expect
      .poll(
        () =>
          new Set(
            Array.from(
              screen.container.querySelectorAll<HTMLElement>(".chat-markdown-shiki span[style]"),
              (span) => span.style.color,
            ).filter(Boolean),
          ).size,
      )
      .toBeGreaterThan(1);
  });
});

describe("ChatMarkdown raw HTML code block", () => {
  it("keeps the lines of a raw HTML code block split by <br>", async () => {
    setup();
    await using screen = await render(
      <ChatMarkdown cwd="/tmp/project" text={"<pre><code>npm install<br>npm test</code></pre>"} />,
    );

    await vi.waitFor(() =>
      expect(screen.container.querySelector(".chat-markdown-shiki")?.textContent).toBe(
        "npm install\nnpm test",
      ),
    );
    using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    await screen.getByRole("button", { name: "Copy code" }).click();
    expect(write).toHaveBeenCalledWith("npm install\nnpm test");
  });
});

describe("ChatMarkdown favicon privacy", () => {
  it("suppresses private link images while preserving public links across updates", async () => {
    setup();
    const markdown = (url: string) => <ChatMarkdown cwd="/tmp/project" text={`[Link](${url})`} />;
    await using screen = await render(markdown("https://example.com"));
    const { container, rerender } = screen;
    const expectedExampleFaviconUrl =
      "https://t2.gstatic.com/faviconV2?client=SOCIAL&type=FAVICON&fallback_opts=TYPE,SIZE,URL&nfrp=2&url=http%3A%2F%2Fexample.com&size=32";
    expect([...resolvedFaviconUrls]).toEqual([expectedExampleFaviconUrl]);
    expect(container.querySelectorAll("img")).toHaveLength(1);
    for (const url of ["http://192.168.1.10:8080", "http://localhost:3000", "http://home.arpa"]) {
      await rerender(markdown(url));
      expect(container.querySelectorAll("img")).toHaveLength(0);
    }
    expect([...resolvedFaviconUrls]).toEqual([expectedExampleFaviconUrl]);
    await rerender(markdown("https://example.com"));
    expect(container.querySelectorAll("img")).toHaveLength(1);
    await rerender(markdown("https://github.com/ashutoshpw/t2code/pull/1"));
    expect(container.querySelectorAll("img")).toHaveLength(0);
    expect(container.querySelector("a svg")).not.toBeNull();
  });
});

describe("ChatMarkdown external link labels", () => {
  it("keeps a leading emoji whole", async () => {
    setup();
    await using screen = await render(
      <ChatMarkdown cwd="/tmp/project" text="[😀 Read the documentation](https://example.com)" />,
    );
    await vi.waitFor(() => {
      const link = screen.container.querySelector("a");
      expect(link?.textContent).toContain("😀 Read");
      const walker = document.createTreeWalker(link!, NodeFilter.SHOW_TEXT);
      const textNodes: string[] = [];
      while (walker.nextNode()) textNodes.push(walker.currentNode.nodeValue ?? "");
      expect(textNodes.filter((node) => /\p{Surrogate}/u.test(node))).toEqual([]);
    });
  });
});

describe("ChatMarkdown link tooltips", () => {
  it("shows each link's address on one shared tooltip as the pointer moves between links", async () => {
    setup();
    await using screen = await render(
      <ChatMarkdown
        cwd="/tmp/project"
        text="[First](https://example.com/a) and [Second](https://example.org/b)"
      />,
    );
    await userEvent.hover(screen.getByRole("link", { name: /First/ }));
    await expect.element(page.getByText("https://example.com/a")).toBeVisible();
    await userEvent.hover(screen.getByRole("link", { name: /Second/ }));
    await expect.element(page.getByText("https://example.org/b")).toBeVisible();
    expect(document.querySelectorAll('[data-slot="tooltip-popup"]')).toHaveLength(1);
  });
});

describe("ChatMarkdown details", () => {
  it("opens collapsed details by click, and by keyboard without losing focus", async () => {
    setup();
    await using screen = await render(
      <ChatMarkdown
        cwd="/tmp/project"
        text={
          "<details><summary>First</summary>\n\nHidden one\n\n</details>\n\n<details><summary>Second</summary>\n\nHidden two\n\n</details>"
        }
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "First" }));
    await expect.element(screen.getByText("Hidden one")).toBeVisible();
    await userEvent.tab();
    const second = screen.getByRole("button", { name: "Second" });
    await expect.element(second).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByText("Hidden two")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Second" })).toHaveFocus();
  });
});

describe("ChatMarkdown streaming", () => {
  it("runs only a complete single-line shell block after a click", async () => {
    setup();
    const onRunShellCommand = vi.fn();
    const message = (text: string, isStreaming = false) => (
      <ChatMarkdown
        cwd="/tmp/project"
        text={text}
        isStreaming={isStreaming}
        onRunShellCommand={onRunShellCommand}
      />
    );
    await using screen = await render(message("```bash\necho hello\n```", true));
    const { container, rerender } = screen;
    const runButtons = () => buttonsLabelled(container, "Run in terminal");
    expect(runButtons()).toHaveLength(0);

    await rerender(message("```bash\necho hello\n```"));
    await act(async () => runButtons()[0]!.click());
    expect(onRunShellCommand).toHaveBeenCalledExactlyOnceWith("echo hello");

    for (const text of [
      "~~~bash\necho tilde\n~~~",
      "> ```bash\n> echo quote\n> ```",
      "````bash\necho four\n````",
      "- Command\n\n  ```bash\n  echo list\n  ```",
      "```bash\r\necho crlf\r\n```\r",
    ]) {
      await rerender(message(text));
      expect(runButtons()).toHaveLength(1);
    }

    for (const text of [
      "```bash\necho one\necho two\n```",
      "```typescript\necho hello\n```",
      "```bash\n\n```",
      "```bash\necho hello\n\n```",
      "```bash\necho hello\\\n```",
      "```bash\necho safe \u202e#\n```",
      "```bash\necho incomplete",
      "~~~bash\necho incomplete",
      "````bash\necho incomplete\n```",
      '<pre><code class="language-bash">echo html</code></pre>',
    ]) {
      await rerender(message(text));
      expect(runButtons()).toHaveLength(0);
    }
  });

  it("edits the current task text and marker after reusing a renderer", async () => {
    setup();
    let editedText: string | undefined;
    let rerender: (next: ReactElement) => Promise<void> = async () => {};
    const message = (text: string): ReactElement => (
      <ChatMarkdown
        cwd="/tmp/project"
        text={text}
        onTaskListChange={({ markerOffset, checked }) => {
          editedText = setMarkdownTaskChecked(text, markerOffset, checked);
          void rerender(message(editedText));
        }}
      />
    );
    await using rendered = await render(message("- [ ] First\n- [ ] Second"));
    rerender = rendered.rerender;
    const { container } = rendered;
    const checkboxes = () => container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    const original = checkboxes()[1]!;
    await rerender(message("- [ ] A longer first task\n- [ ] Second"));
    expect(checkboxes()[1]).toBe(original);

    await act(async () => original.click());
    expect(editedText).toBe("- [ ] A longer first task\n- [x] Second");
    await vi.waitFor(() => expect(checkboxes()[1]!.checked).toBe(true));
    await rerender(message("- [ ] A longer first task\n- [ ] Second"));
    expect(checkboxes()[1]).toBe(original);
    expect(checkboxes()[1]!.checked).toBe(false);
  });

  it.each([
    ["read-only", undefined],
    ["editable", () => {}],
  ])(
    "unchecks the remaining %s task when the checked row above it is removed",
    async (_, onTaskListChange) => {
      setup();
      const message = (text: string) => (
        <ChatMarkdown cwd="/tmp/project" text={text} onTaskListChange={onTaskListChange} />
      );
      await using screen = await render(message("- [x] Completed item\n- [ ] Pending item"));
      await screen.rerender(message("- [ ] Pending item"));
      const checkboxes =
        screen.container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
      expect(checkboxes).toHaveLength(1);
      expect(checkboxes[0]!.checked).toBe(false);
    },
  );
});

describe("ChatMarkdown workspace file opens", () => {
  const threadRef = {
    environmentId: EnvironmentId.make("workspace"),
    threadId: ThreadId.make("thread"),
  };

  it("keeps a newer absolute file open when an earlier repo-relative lookup finishes", async () => {
    setup();
    const result = AsyncResult.success({
      entries: [{ path: "notes/a.md", kind: "file" }],
      truncated: false,
    });
    let resolvePending!: (value: typeof result) => void;
    const pending = new Promise<typeof result>((resolve) => {
      resolvePending = resolve;
    });
    workspaceSearch.mockReturnValueOnce(pending);
    using openFile = vi.spyOn(useRightPanelStore.getState(), "openFile");
    await using screen = await renderText(
      "[Notes](physics/notes/a.md) and [Other](/elsewhere/b.md:9)",
      {
        cwd: "/school/physics",
        threadRef,
      },
    );
    const { container } = screen;
    const [notes, other] = container.querySelectorAll("a");
    await act(async () => notes!.click());
    expect(workspaceSearch).toHaveBeenCalledOnce();
    expect(openFile).not.toHaveBeenCalled();

    await act(async () => other!.click());
    await act(async () => resolvePending(result));

    expect(openFile).toHaveBeenCalledExactlyOnceWith(threadRef, "/elsewhere/b.md", 9);
    expect(workspaceSearch).toHaveBeenCalledOnce();
  });

  it("opens a path from markdown rendered in another checkout under that checkout", async () => {
    setup();
    const scratchThread = { ...threadRef, threadId: ThreadId.make("scratch-thread") };
    threadWorktrees.set(scratchThread.threadId, "/scratch/thread");
    filesystemMetadata.mockResolvedValue(AsyncResult.success({ entries: [{ kind: "file" }] }));
    using openFile = vi.spyOn(useRightPanelStore.getState(), "openFile");
    await using screen = await renderText("[State](packages/state/filesystem.ts)", {
      cwd: "/repo-a",
      threadRef: scratchThread,
    });
    // A text label is the link itself, with no file chip after it.
    expect([...screen.container.querySelectorAll("a")].map((a) => a.textContent)).toEqual([
      "State",
    ]);
    await act(async () => screen.container.querySelector("a")!.click());

    await vi.waitFor(() =>
      expect(openFile).toHaveBeenCalledExactlyOnceWith(
        scratchThread,
        "/repo-a/packages/state/filesystem.ts",
        undefined,
      ),
    );
  });

  // regression: #59716, a side chat's panel is its parent's, which reads relative paths elsewhere
  it("opens a side chat's own file under the side chat's folder in the parent's panel", async () => {
    setup();
    const parentThread = { ...threadRef, threadId: ThreadId.make("parent-thread") };
    const sideThread = { ...threadRef, threadId: ThreadId.make("side-thread") };
    threadWorktrees.set(parentThread.threadId, "/scratch/side");
    threadWorktrees.set(sideThread.threadId, "/scratch/side");
    using _hosted = { [Symbol.dispose]: hostRightPanel(sideThread, parentThread) };
    await using screen = await renderText(
      "[example](/scratch/side/example.txt:10)\n\n![shot](shot.png)",
      {
        cwd: "/scratch/side",
        threadRef: sideThread,
      },
    );
    // Move the parent after mounting so memoized media rows must resolve the host root on click.
    threadWorktrees.set(parentThread.threadId, "/repo-parent");
    using openFile = vi.spyOn(useRightPanelStore.getState(), "openFile");
    await act(async () => screen.container.querySelector("a")!.click());

    await vi.waitFor(() => expect(openFile).toHaveBeenCalledOnce());
    expect(openFile.mock.lastCall?.slice(1)).toEqual(["/scratch/side/example.txt", 10]);

    contextMenuChoice.value = "open-file";
    await act(async () =>
      screen.container
        .querySelector('[data-markdown-copy="![shot](shot.png)"]')!
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })),
    );

    await vi.waitFor(() => expect(openFile).toHaveBeenCalledTimes(2));
    expect(openFile.mock.lastCall?.slice(1)).toEqual(["/scratch/side/shot.png"]);
  });

  // regression: a reply cites a file its delegate wrote with a leading `./`
  it("opens a ./ path from the agent's folders without searching for it", async () => {
    setup();
    filesystemMetadata.mockImplementation(async ({ input }: { input: { paths: string[] } }) =>
      AsyncResult.success({
        entries: input.paths.map((path) => (path.startsWith("/child/") ? { kind: "file" } : null)),
      }),
    );
    using openFile = vi.spyOn(useRightPanelStore.getState(), "openFile");
    await using screen = await renderText("`./src/newFile.ts:12` and `././src/newFile.ts`", {
      cwd: "/repo",
      threadRef,
      agentDirectories: () => ({ worked: [() => ["/child"]] }),
    });
    const opened = [];
    for (const link of screen.container.querySelectorAll("a")) {
      await act(async () => link.click());
      await vi.waitFor(() => expect(openFile).toHaveBeenCalledTimes(opened.length + 1));
      opened.push(openFile.mock.lastCall?.slice(1));
    }

    expect(opened).toEqual([
      ["/child/src/newFile.ts", 12],
      ["/child/src/newFile.ts", undefined],
    ]);
    expect(workspaceSearch).not.toHaveBeenCalled();
  });
  // regression: #63956 a Windows host finds a file under any case, in a folder `git -C` named too
  it("opens the workspace's file under another case before one where git -C ran", async () => {
    setup();
    filesystemMetadata.mockImplementation(async ({ input }: { input: { paths: string[] } }) =>
      AsyncResult.success({
        entries: input.paths.map((path) =>
          path.startsWith("C:\\other") ? { kind: "file" } : null,
        ),
      }),
    );
    workspaceSearch.mockResolvedValue(
      AsyncResult.success({ entries: [{ path: "packages/app/SRC/utils.ts", kind: "file" }] }),
    );
    using openFile = vi.spyOn(useRightPanelStore.getState(), "openFile");
    await using screen = await renderText("`src/utils.ts`", {
      cwd: "C:\\chat",
      threadRef,
      agentDirectories: () => ({ worked: [], git: () => ["C:\\other"] }),
    });
    await act(async () => screen.container.querySelector("a")!.click());

    await vi.waitFor(() => expect(openFile).toHaveBeenCalledOnce());
    expect(openFile.mock.lastCall?.slice(1)).toEqual(["packages/app/SRC/utils.ts", undefined]);
  });
});

describe("ChatMarkdown media previews", () => {
  it("previews a media link from the agent's working directory it names", async () => {
    setup();
    const threadRef = { environmentId: EnvironmentId.make("media"), threadId: ThreadId.make("t") };
    filesystemMetadata.mockImplementation(async ({ input }: { input: { paths: string[] } }) =>
      AsyncResult.success({
        entries: input.paths.map((path) => (path === "/agent/shot.png" ? { kind: "file" } : null)),
      }),
    );
    await using screen = await renderText("[Shot](shot.png)", {
      cwd: "/repo",
      threadRef,
      agentDirectories: () => ({ worked: [() => ["/agent"]] }),
    });
    contextMenuChoice.value = "preview-media";
    await act(async () =>
      screen.container
        .querySelector("a")!
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })),
    );

    await vi.waitFor(() =>
      expect(workspaceSearch).toHaveBeenCalledWith({
        environmentId: threadRef.environmentId,
        input: { resource: expect.objectContaining({ path: "/agent/shot.png" }) },
      }),
    );
  });

  it("names a linked audio file by its decoded filename and plays the escaped URL", async () => {
    setup();
    // These URLs don't serve audio; a load error would swap each player for its failed chip.
    const stopLoadError = (event: Event) => event.stopPropagation();
    document.addEventListener("error", stopLoadError, true);
    onTestFinished(() => document.removeEventListener("error", stopLoadError, true));
    await using screen = await renderText(
      "![](https://example.com/My%20Song.mp3?v=1)\n\n![](https://example.com/bad%E0%A4%A.mp3)",
    );

    await vi.waitFor(() => {
      const audio = [...screen.container.querySelectorAll("audio")];
      expect(audio.map((element) => element.getAttribute("aria-label"))).toEqual([
        "My Song.mp3",
        "bad%E0%A4%A.mp3",
      ]);
      expect(audio[0]!.getAttribute("src")).toBe("https://example.com/My%20Song.mp3?v=1");
    });
  });
});

describe("ChatMarkdown skill chips", () => {
  it("shows the skill's details and opens its instructions, closing the details", async () => {
    setup();
    const threadRef = {
      environmentId: EnvironmentId.make("workspace"),
      threadId: ThreadId.make("thread"),
    };
    await using screen = await renderText("Run $review now", {
      threadRef,
      skills: [
        {
          name: "review",
          displayName: "Review",
          description: "Reviews the current branch.",
          path: "/skills/review/SKILL.md",
          enabled: true,
        },
      ],
    });
    using openFile = vi
      .spyOn(useRightPanelStore.getState(), "openFile")
      .mockImplementation(() => {});

    await userEvent.click(screen.getByRole("button", { name: "Skill Review. Show details" }));
    await expect.element(page.getByText("Reviews the current branch.")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "View instructions" }));

    expect(openFile).toHaveBeenCalledExactlyOnceWith(threadRef, "/skills/review/SKILL.md");
    await expect.element(page.getByText("Reviews the current branch.")).not.toBeInTheDocument();
  });

  it("names a mentioned model as its provider does, without a thread", async () => {
    setup();
    await using screen = await renderText("Ask (model:codex/gpt-6.1), not model:openai/gpt-4o.", {
      environmentId: EnvironmentId.make("models"),
    });

    await expect
      .element(screen.getByRole("button", { name: "Model GPT-6.1. Show details" }))
      .toBeVisible();
    expect(buttonsLabelled(screen.container, "Model gpt-4o. Show details")).toEqual([]);
    expect(screen.container.textContent).toBe("Ask (GPT-6.1), not model:openai/gpt-4o.");
  });
});

describe("ChatMarkdown headings", () => {
  it("keeps user-content in authored fragments distinct from the sanitizer prefix", async () => {
    setup();
    await using screen = await renderText(
      "[Open deployment](#deployment)\n\n" +
        "[Open user content deployment](#user-content-deployment)\n\n" +
        "## Deployment\n\n## User Content Deployment",
    );
    const [deployment, userContentDeployment] = screen.container.querySelectorAll("h2");
    using scrollDeployment = vi.spyOn(deployment!, "scrollIntoView");
    using scrollUserContentDeployment = vi.spyOn(userContentDeployment!, "scrollIntoView");

    await userEvent.click(screen.getByRole("link", { name: "Open deployment" }));
    await userEvent.click(screen.getByRole("link", { name: "Open user content deployment" }));

    expect(scrollDeployment).toHaveBeenCalledExactlyOnceWith({ block: "start" });
    expect(scrollUserContentDeployment).toHaveBeenCalledExactlyOnceWith({ block: "start" });
  });

  it("keeps insight streaming, reference links, and heading anchors in one message", async () => {
    setup();
    const rule = "─".repeat(20);
    const text = `## Setup\n\nBefore [source][src].\n\n★ Insight ${rule}\nA **streaming** note.`;
    const message = (text: string, isStreaming: boolean) => (
      <ChatMarkdown
        cwd={undefined}
        text={text}
        renderInsights
        lineBreaks
        isStreaming={isStreaming}
      />
    );
    await using screen = await render(message(text, true));
    await expect.element(screen.getByRole("note")).toHaveTextContent("Insight A streaming note.");
    await screen.rerender(
      message(
        `${text}\n${rule}\n\n## Setup\n\nAfter [source][src].\n\n[src]:\n  https://example.com`,
        false,
      ),
    );
    await expect.element(screen.getByRole("note")).toHaveTextContent("Insight A streaming note.");
    expect([...screen.container.querySelectorAll("h2")].map((heading) => heading.id)).toEqual([
      "user-content-setup",
      "user-content-setup-1",
    ]);
    expect(
      [...screen.container.querySelectorAll("a")].filter(
        (link) => link.href === "https://example.com/",
      ),
    ).toHaveLength(2);
    await expect.element(screen.getByRole("note")).not.toHaveTextContent("After");
  });

  it("never gives two headings the same id, even when a suffix matches another heading", async () => {
    setup();
    await using screen = await renderText(
      '## Setup\n\n## Setup\n\n## Setup-1\n\n<h2 id="install-1">Pinned</h2>\n\n## Install\n\n## Install',
      { parseRawHtml: true },
    );
    const { container } = screen;
    expect([...container.querySelectorAll("h2")].map((heading) => heading.id)).toEqual([
      "user-content-setup",
      "user-content-setup-1",
      "user-content-setup-1-1",
      "user-content-install-1",
      "user-content-install",
      "user-content-install-2",
    ]);
  });

  it("reclassifies chips only when the skills change, not on every renderer update", async () => {
    setup();
    const text = "Plain words.\n\n- Use $design here.\n  - Nested item.";
    const noSkills: ReadonlyArray<{ name: string; displayName: string }> = [];
    const message = (skills = noSkills) => (
      <ChatMarkdown cwd="/tmp/project" text={text} skills={skills} onRunShellCommand={() => {}} />
    );
    await using screen = await render(message());
    const item = () => screen.container.querySelector("li")!;
    expect(item().textContent).toContain("$design");

    modelMentionScans.count = 0;
    await screen.rerender(message());
    expect(modelMentionScans.count).toBe(0);

    const skills = [{ name: "design", displayName: "Design" }];
    await screen.rerender(message(skills));
    expect(item().textContent).not.toContain("$design");
    expect(item().textContent).toContain("Design");
    await screen.rerender(message());
    expect(item().textContent).toContain("$design");
  });
});

describe("ChatMarkdown inline code selection", () => {
  it("selects only a word on double-click in inline and fenced code", async () => {
    setup();
    await using screen = await renderText(
      "Run `migration-gate --dry-run` first.\n\n```txt\nfenced-block word\n```",
    );
    await userEvent.dblClick(screen.getByText("migration-gate --dry-run"), {
      position: { x: 12, y: 8 },
    });
    expect(window.getSelection()?.toString()).toBe("migration");

    window.getSelection()?.removeAllRanges();
    const fenced = screen.container.querySelector("pre code")!;
    await userEvent.dblClick(fenced, { position: { x: 4, y: 4 } });
    expect(window.getSelection()?.toString()).toBe("fenced");
  });

  it("selects the whole line on triple-click beside a favicon link or a file chip", async () => {
    setup();
    await using screen = await renderText(
      "Before [docs](https://example.com/docs) after words\n\nBefore [App.tsx](/tmp/project/src/App.tsx) after words",
    );
    const tripleClickWord = async (paragraph: HTMLElement, word: string) => {
      const text = [...paragraph.childNodes].find((node) => node.textContent?.includes(word))!;
      const range = document.createRange();
      range.setStart(text, text.textContent!.indexOf(word));
      range.setEnd(text, text.textContent!.indexOf(word) + word.length);
      const wordBox = range.getBoundingClientRect();
      const paragraphBox = paragraph.getBoundingClientRect();
      window.getSelection()?.removeAllRanges();
      await userEvent.tripleClick(paragraph, {
        position: {
          x: wordBox.left - paragraphBox.left + wordBox.width / 2,
          y: wordBox.top - paragraphBox.top + wordBox.height / 2,
        },
      });
      return window.getSelection()?.toString().trim();
    };

    const paragraphs = screen.container.querySelectorAll("p");
    expect(paragraphs).toHaveLength(2);
    const selections = [];
    const lines = [];
    for (const paragraph of paragraphs) {
      lines.push(paragraph.textContent?.trim(), paragraph.textContent?.trim());
      selections.push(
        await tripleClickWord(paragraph, "Before"),
        await tripleClickWord(paragraph, "after"),
      );
    }
    expect(selections).toEqual(lines);
  });

  it("selects the whole line on triple-click beside a desktop-draggable inline-code file chip", async () => {
    setup();
    // Desktop on macOS and Windows makes local file chips draggable for native file drags.
    nativeFileDrag.enabled = true;
    filesystemMetadata.mockResolvedValue(AsyncResult.success({ entries: [{ kind: "file" }] }));
    await using screen = await renderText(
      "The template (`config/app.yaml.example`) and two docs still say 5 fps.",
      {
        threadRef: {
          environmentId: EnvironmentId.make("workspace"),
          threadId: ThreadId.make("thread"),
        },
      },
    );
    await vi.waitFor(() =>
      expect(
        screen.container.querySelector("a.chat-markdown-file-link")?.getAttribute("draggable"),
      ).toBe("true"),
    );
    const paragraph = screen.container.querySelector("p")!;
    const text = [...paragraph.childNodes].find((node) =>
      node.textContent?.includes("and two docs"),
    )!;
    const range = document.createRange();
    range.setStart(text, text.textContent!.indexOf("and"));
    range.setEnd(text, text.textContent!.indexOf("and") + 3);
    const wordBox = range.getBoundingClientRect();
    const paragraphBox = paragraph.getBoundingClientRect();
    await userEvent.tripleClick(paragraph, {
      position: {
        x: wordBox.left - paragraphBox.left + wordBox.width / 2,
        y: wordBox.top - paragraphBox.top + wordBox.height / 2,
      },
    });
    expect(window.getSelection()?.toString().trim()).toBe(paragraph.textContent?.trim());
  });
});

describe("ChatMarkdown copy", () => {
  it("round-trips footnote references and rich definitions", async () => {
    setup();
    const source = [
      "# Title[^a]",
      "",
      "1. [More](https://example.com/)[^a]",
      "",
      "| Item |",
      "| --- |",
      "| Cell[^my-note] |",
      "",
      "[^a]: First paragraph.",
      "",
      "    Second paragraph.",
      "",
      "    - List item.",
      "",
      "    > Quote.",
      "",
      "    ```text",
      "    sample()",
      "    ```",
      "",
      "[^my-note]: Other note.",
    ].join("\n");
    await using screen = await renderText(source);
    const footnotes = screen.container.querySelector("section[data-footnotes]")!;
    await vi.waitFor(() =>
      expect(footnotes.querySelector("pre:not([aria-hidden])")?.textContent).toContain("sample()"),
    );
    const range = document.createRange();
    range.selectNodeContents(screen.container);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    const copied = chatMarkdownClipboardPayload(selection)?.text;
    expect(copied).toBe(source.replaceAll("[^a]", "[^1]").replaceAll("[^my-note]", "[^2]"));
    await using pasted = await renderText(copied!);
    await vi.waitFor(() =>
      expect(
        pasted.container.querySelector("section pre:not([aria-hidden])")?.textContent,
      ).toContain("sample()"),
    );
    expect(pasted.container.querySelector("section[data-footnotes]")?.textContent).toBe(
      footnotes.textContent,
    );
  });

  it.each([
    ["<ul><li>Parent<ul><li>Child</li></ul></li></ul>", "- Parent\n  - Child"],
    ["<ul><li>Intro<p>Details</p></li></ul>", "- Intro\n\n  Details"],
    ["<ul><li>Note<blockquote>Quoted</blockquote></li></ul>", "- Note\n  > Quoted"],
    ["<ul><li>Intro<h3>Title</h3></li></ul>", "- Intro\n  ### Title"],
  ])("copies compact raw HTML %s with each block on its own line", async (source, copy) => {
    setup();
    // Raw HTML as a Markdown file preview renders it: compact tags with no line breaks.
    await using screen = await renderText(source);
    expect(screen.container.querySelector("li li, li p, li blockquote, li h3")).not.toBeNull();
    const range = document.createRange();
    range.selectNodeContents(screen.container);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    expect(chatMarkdownClipboardPayload(selection)?.text).toBe(copy);
  });

  it("copies a compact raw HTML definition list with each term and definition on its own line", async () => {
    setup();
    await using screen = await renderText(
      "<dl><dt>Term</dt><dd>Meaning</dd><dt>Other</dt><dd>Second</dd></dl>",
    );
    expect(screen.container.querySelector("dl dt + dd")).not.toBeNull();
    const range = document.createRange();
    range.selectNodeContents(screen.container);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    expect(chatMarkdownClipboardPayload(selection)?.text).toBe(
      "Term\n\nMeaning\n\nOther\n\nSecond",
    );
  });

  it.each([
    ["<blockquote>Lead<ul><li>Item</li></ul></blockquote>", "> Lead\n>\n> - Item"],
    ["<blockquote>Lead<p>Details</p></blockquote>", "> Lead\n>\n> Details"],
    ["<blockquote>Lead<h3>Title</h3></blockquote>", "> Lead\n>\n> ### Title"],
  ])("copies compact raw HTML quote %s with each block on its own line", async (source, copy) => {
    setup();
    await using screen = await renderText(source);
    expect(
      screen.container.querySelector("blockquote ul, blockquote p, blockquote h3"),
    ).not.toBeNull();
    const range = document.createRange();
    range.selectNodeContents(screen.container);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    expect(chatMarkdownClipboardPayload(selection)?.text).toBe(copy);
  });

  it.each([
    [
      "<ul><li>Sizes<table><tr><th>Name</th></tr><tr><td>a</td></tr></table></li></ul>",
      "- Sizes\n  | Name |\n  | --- |\n  | a |",
    ],
    [
      "<blockquote>Sizes<table><tr><th>Name</th></tr><tr><td>a</td></tr></table></blockquote>",
      "> Sizes\n>\n> | Name |\n> | --- |\n> | a |",
    ],
    [
      '<ul><li>Run<pre><code class="language-ts">const x = 1;</code></pre></li></ul>',
      "- Run\n  const x = 1;",
    ],
  ])(
    "copies a wrapped table or code block after text in compact raw HTML %s on its own line",
    async (source, copy) => {
      setup();
      // Chat tables and highlighted code render inside wrappers, not as a bare table or pre.
      await using screen = await renderText(source);
      expect(
        screen.container.querySelector(".chat-markdown-table-container table, [data-language]"),
      ).not.toBeNull();
      const range = document.createRange();
      range.selectNodeContents(screen.container);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      // Highlighted code fills in after the first paint.
      await vi.waitFor(() => expect(chatMarkdownClipboardPayload(selection)?.text).toBe(copy));
    },
  );

  it.each([
    ["<ul><li>Intro<div>Block</div></li></ul>", "- Intro\n  Block"],
    ["<blockquote>Intro<div>Block</div></blockquote>", "> Intro\n>\n> Block"],
    ["<div>Intro<section>Block</section></div>", "Intro\n\nBlock"],
  ])("copies a compact raw HTML block after text in %s on its own line", async (source, copy) => {
    setup();
    await using screen = await renderText(source);
    expect(screen.container.textContent).toContain("IntroBlock");
    const range = document.createRange();
    range.selectNodeContents(screen.container);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    expect(chatMarkdownClipboardPayload(selection)?.text).toBe(copy);
  });

  it.each([
    [
      "> first quoted line\n>\n> second quoted line",
      "first",
      "second quoted line",
      "> first quoted line\n>\n> second quoted line",
    ],
    [
      "> - quoted item a\n> - quoted item b",
      "item a",
      "quoted item b",
      "> - item a\n> - quoted item b",
    ],
    [
      "> outer\n>\n> > inner one\n> >\n> > inner two",
      "inner one",
      "inner two",
      "> > inner one\n> >\n> > inner two",
    ],
    ["> first quoted line\n>\n> second quoted line", "quoted", "quoted", "quoted"],
    ["> [!NOTE]\n> - item a\n> - item b", "item a", "item b", "> [!NOTE]\n> - item a\n> - item b"],
    [
      "> [!NOTE]\n> first para\n>\n> second para",
      "first",
      "second para",
      "> [!NOTE]\n> first para\n>\n> second para",
    ],
    [
      "> [!TIP]\n> > inner one\n> >\n> > inner two",
      "inner one",
      "two",
      "> [!TIP]\n> > inner one\n> >\n> > inner two",
    ],
    ["> - outer\n>   - child a\n>   - child b", "child a", "child b", "> - child a\n> - child b"],
    [
      "> | k | v |\n> | - | - |\n> | r1a | r1b |\n> | r2a | r2b |",
      "r1a",
      "r2b",
      "> | r1a | r1b |\n> | --- | --- |\n> | r2a | r2b |",
    ],
    [
      "> [!NOTE]\n> | k | v |\n> | - | - |\n> | r1a | r1b |\n> | r2a | r2b |",
      "r1a",
      "r2b",
      "> [!NOTE]\n> | r1a | r1b |\n> | --- | --- |\n> | r2a | r2b |",
    ],
    [
      "> - item\n>\n>   | k | v |\n>   | - | - |\n>   | r1a | r1b |\n>   | r2a | r2b |",
      "r1a",
      "r2b",
      "> | r1a | r1b |\n> | --- | --- |\n> | r2a | r2b |",
    ],
    ["> | k | v |\n> | - | - |\n> | **bold** tail | x |", "bold", "tail", "**bold** tail"],
    [
      "> 1. outer\n>    1. child a\n>    2. child b\n>    3. child c",
      "child b",
      "child c",
      "> 2. child b\n> 3. child c",
    ],
    [
      "> - outer\n>   - child a\n>   - child b",
      "outer",
      "child b",
      "> outer\n> - child a\n> - child b",
    ],
  ])("keeps the quote when copying %j from %j to %j", async (source, from, to, copy) => {
    setup();
    await using screen = await renderText(source);
    const walker = document.createTreeWalker(screen.container, NodeFilter.SHOW_TEXT);
    const texts: Text[] = [];
    while (walker.nextNode()) texts.push(walker.currentNode as Text);
    const start = texts.find((text) => text.data.includes(from))!;
    const end = texts.find((text) => text.data.includes(to))!;
    const range = document.createRange();
    range.setStart(start, start.data.indexOf(from));
    range.setEnd(end, end.data.indexOf(to) + to.length);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    const payload = chatMarkdownClipboardPayload(selection);
    expect(payload?.text).toBe(copy);
    const html = new DOMParser().parseFromString(payload?.html ?? "", "text/html");
    expect(html.querySelectorAll("li:not(ul > li, ol > li)")).toHaveLength(0);
  });

  it("copies matching footnote labels from separate rendered file chunks", async () => {
    setup();
    const markdown = splitMarkdown(
      `Claim[^1].\n\n<!-- ${"x".repeat(4096)} -->\n\nAgain[^note].\n\n[^1]: First.\n[^note]: Second.`,
    );
    expect(markdown.chunks.length).toBeGreaterThan(1);
    await using screen = await render(
      <div className="flex h-[600px] flex-col">
        <ChunkedMarkdown
          {...markdown}
          cwd="/tmp/project"
          relativePath="notes.md"
          threadRef={{ environmentId: EnvironmentId.make("test"), threadId: ThreadId.make("test") }}
          workspaceMutationId={null}
        />
      </div>,
    );
    const root = screen.container;
    const ref = 'a[data-footnote-ref][href="#user-content-fn-2"]';
    await vi.waitFor(() => expect(root.querySelector(ref)?.textContent).toBe("2"));
    const anchor = root.querySelector(ref)!;
    const note = root.querySelector(
      'section[data-footnotes] li[id="user-content-user-content-fn-2"]',
    )!;
    expect(copiedMarkdown(anchor.closest("p")!.parentElement!)).toBe("Again[^2].");

    const range = document.createRange();
    const selection = window.getSelection()!;
    range.selectNodeContents(anchor.firstChild!);
    selection.removeAllRanges();
    selection.addRange(range);
    const clipboardData = new DataTransfer();
    anchor.dispatchEvent(new ClipboardEvent("copy", { bubbles: true, clipboardData }));
    expect(clipboardData.getData("text/plain")).toBe("[^2]");

    range.selectNode(note);
    selection.removeAllRanges();
    selection.addRange(range);
    const payload = chatMarkdownClipboardPayload(selection)!;
    expect(payload.text).toBe("[^2]: Second.");
    const pasted = new DOMParser().parseFromString(payload.html, "text/html").body;
    expect(pasted.textContent?.trim()).toBe("Second.");
  });

  it("copies part of inline code without prose escapes", async () => {
    setup();
    await using screen = await renderText("Read `items[0]*_x` and a*b*c.");
    const code = screen.container.querySelector("p code")!.firstChild!;
    const range = document.createRange();
    range.setStart(code, 0);
    range.setEnd(code, "items[0]*_".length);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    expect(chatMarkdownClipboardPayload(selection)?.text).toBe("items[0]*_");
  });

  it("copies an image's literal character references as text", async () => {
    setup();
    await using screen = await renderText(
      'See ![Q&amp;amp;A](missing.png "Use &amp;copy; here") now.',
    );
    const paragraph = screen.container.querySelector("p")!;
    const range = document.createRange();
    range.selectNodeContents(paragraph);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    const text = chatMarkdownClipboardPayload(selection)?.text;
    expect(text).toBe('See ![Q\\&amp;A](missing.png "Use \\&copy; here") now.');
    // Pasted back, the image reads as it did.
    await using pasted = await renderText(text!);
    expect(pasted.container.querySelector("p")!.textContent).toBe(paragraph.textContent);
  });

  const PIXEL =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

  function copiedMarkdown(container: HTMLElement): string | undefined {
    const paragraph = container.querySelector("p")!;
    const range = document.createRange();
    range.selectNodeContents(paragraph);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    return chatMarkdownClipboardPayload(selection)?.text;
  }

  const imageSourceCases: ReadonlyArray<{
    readonly label: string;
    readonly markdown: string;
    readonly copy: string;
    readonly pastedCopy?: string;
    readonly target?: string;
    readonly theme?: "dark";
  }> = [
    {
      label: "a literal character reference in a file name",
      markdown: "See ![Shot](Q&amp;amp;A.png) now.",
      copy: "![Shot](Q&amp;amp;A.png)",
      target: "/tmp/project/Q&amp;A.png",
    },
    {
      label: "an ordinary query ampersand in a URL",
      markdown: "See ![Shot](https://example.com/a.png?a=1&b=2) now.",
      copy: "![Shot](https://example.com/a.png?a=1&b=2)",
    },
    {
      label: "a drive path with a space and parentheses",
      markdown: String.raw`See ![Shot](<C:\My (Shots)\a.png>) now.`,
      copy: String.raw`![Shot](<C:\My%20(Shots)\a.png>)`,
      target: "C:/My (Shots)/a.png",
    },
    {
      label: "a non-drive backslash in a theme image",
      theme: "dark",
      markdown: String.raw`See <picture><source media="(prefers-color-scheme: dark)" srcset="dir\.t3\shot.png"><img src="fallback.png" alt="Shot"></picture> now.`,
      copy: String.raw`![Shot](dir\\.t3\\shot.png)`,
      pastedCopy: "![Shot](dir%5C.t3%5Cshot.png)",
      target: String.raw`/tmp/project/dir\.t3\shot.png`,
    },
  ];

  it.each(imageSourceCases)(
    "copies $label so the pasted image keeps its source",
    async ({ markdown, copy, pastedCopy = copy, target, theme }) => {
      setup();
      if (theme !== undefined) appearance.value = theme;
      const hostImageUrl = vi.fn((_path: string) => PIXEL);
      const renderImageMessage = (text: string) =>
        render(
          <HostImageUrlContext value={hostImageUrl}>
            <ChatMarkdown cwd="/tmp/project" text={text} />
          </HostImageUrlContext>,
        );
      const copyAttribute = (container: HTMLElement) =>
        container.querySelector("[data-markdown-copy]")?.getAttribute("data-markdown-copy");

      await using screen = await renderImageMessage(markdown);
      expect(copyAttribute(screen.container)).toBe(copy);
      expect(copiedMarkdown(screen.container)).toBe(`See ${copy} now.`);

      // Pasted back, the image still points at the same file.
      await using pasted = await renderImageMessage(`See ${copy} now.`);
      expect(copyAttribute(pasted.container)).toBe(pastedCopy);
      expect(copiedMarkdown(pasted.container)).toBe(`See ${pastedCopy} now.`);
      expect(new Set(hostImageUrl.mock.calls.map(([path]) => path))).toEqual(
        target === undefined ? new Set() : new Set([target]),
      );
    },
  );

  it.each([
    "See ![a\\*b\\*c](missing.png) now.",
    "See ![the \\`config\\` file](missing.png) now.",
    "See ![x \\~\\~old\\~\\~ y](missing.png) now.",
    "See ![\\_draft\\_ shot](missing.png) now.",
    String.raw`See ![C:\Users\alice\shot_1.png](missing.png) now.`,
    "See ![\\<https://example.com\\> and \\<dev@example.com\\>](missing.png) now.",
    'See <img src="missing.png" alt="&amp;#10; one&#10;&#10;# two"> now.',
    'See <img src="missing.png" alt="Shot" title="one&#13;&#10;&#13;&#10;two"> now.',
    'See ![Shot](<> "my caption") now.',
    "See ![costs \\$a\\$ or \\$b\\$](missing.png) now.",
  ])("copies an image's literal Markdown as text: %s", async (source) => {
    setup();
    settingsOverrides.mathRenderingEnabled = true;
    await using screen = await renderText(source);
    const paragraph = screen.container.querySelector("p")!;
    const range = document.createRange();
    range.selectNodeContents(paragraph);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    const text = chatMarkdownClipboardPayload(selection)?.text;
    // Pasted back, the image reads as it did.
    await using pasted = await renderText(text!);
    expect(pasted.container.querySelector("p")!.textContent).toBe(paragraph.textContent);
  });

  it.each([
    {
      source: "10. First\n11. Second\n12. Third\n\nAfter.",
      from: "Second",
      text: "11. Second\n12. Third\n\nAfter.",
    },
    {
      source: "1. A\n2. B\n7. C\n8. D\n\nAfter.",
      from: "D",
      userMessage: true,
      text: "8. D\n\nAfter.",
    },
    {
      source: "1. Outer\n2. Next\n   1. Inner\n   2. Deeper\n\nAfter.",
      from: "Deeper",
      text: "2. 2. Deeper\n\nAfter.",
    },
    {
      source: "1. Install\n2. Configure\n3. Deploy",
      from: "Configure",
      to: "Deploy",
      text: "2. Configure\n3. Deploy",
    },
    {
      source: "1. A\n2. B\n7. C\n8. D",
      from: "B",
      to: "C",
      userMessage: true,
      text: "2. B\n7. C",
    },
    {
      source: "- Install\n- Configure\n- Deploy",
      from: "Configure",
      to: "Deploy",
      text: "- Configure\n- Deploy",
    },
  ])(
    "copies $text with the markers its list shows",
    async ({ source, from, to, userMessage, text }) => {
      setup();
      await using screen = await renderText(
        source,
        userMessage ? { extensions: USER_MESSAGE } : {},
      );
      const itemText = (shown: string) =>
        [...screen.container.querySelectorAll("li")]
          .flatMap((item) => [...item.childNodes])
          .find((node) => node.nodeType === Node.TEXT_NODE && node.textContent === shown)!;
      const end = to
        ? itemText(to)
        : [...screen.container.querySelectorAll("p")].at(-1)!.firstChild!;
      const range = document.createRange();
      range.setStart(itemText(from), 0);
      range.setEnd(end, end.textContent!.length);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      const payload = chatMarkdownClipboardPayload(selection);
      expect(payload?.text).toBe(text);
      // Rich paste reads back as the same list.
      expect(
        serializeRenderedMarkdownFragment(
          new DOMParser().parseFromString(payload!.html, "text/html").body,
        ),
      ).toBe(text);
    },
  );

  it.each([
    {
      source: "1. [ ] Install\n2. [x] Configure\n3. [ ] Test\n4. [x] Deploy",
      from: "Configure",
      to: "Deploy",
      text: "2. [x] Configure\n3. [ ] Test\n4. [x] Deploy",
      htmlText: "2. Configure\n3. Test\n4. Deploy",
    },
    {
      source:
        "1. First\n2. [x] Outer\n   1. [ ] Setup\n   2. [ ] Configure\n   3. [x] Deploy\n\nAfter.",
      from: "Configure",
      text: "2. [x] 2. [ ] Configure\n   3. [x] Deploy\n\nAfter.",
      htmlText: "2. 2. Configure\n   3. Deploy\n\nAfter.",
    },
  ])(
    "copies task items with the markers its list shows: $text",
    async ({ source, from, to, text, htmlText }) => {
      setup();
      await using screen = await renderText(source);
      const itemText = (label: string) =>
        [...screen.container.querySelectorAll("li")]
          .flatMap((item) => [...item.childNodes])
          .find((node) => node.nodeType === Node.TEXT_NODE && node.textContent?.trim() === label)!;
      const start = itemText(from);
      const end = to ? itemText(to) : screen.container.querySelector("p")!.firstChild!;
      const range = document.createRange();
      range.setStart(start, start.textContent!.indexOf(from));
      range.setEnd(end, end.textContent!.length);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      const payload = chatMarkdownClipboardPayload(selection);
      expect(payload?.text).toBe(text);
      // HTML sanitization strips form controls.
      expect(
        serializeRenderedMarkdownFragment(
          new DOMParser().parseFromString(payload!.html, "text/html").body,
        ),
      ).toBe(htmlText);
    },
  );

  it.each([
    {
      source: "1. First\n2. Second\n\nAfter.",
      from: "First",
      skipFrom: true,
      text: "2. Second\n\nAfter.",
      items: 1,
    },
    {
      source: "Before.\n\n1. First\n2. Second",
      from: "Before.",
      to: "Second",
      skipTo: true,
      text: "Before.\n\n1. First",
      items: 1,
    },
    {
      source: "1. Outer\n   1. Inner\n   2. Deeper\n2. Next",
      from: "Inner",
      to: "Next",
      skipFrom: true,
      text: "1. 2. Deeper\n2. Next",
      items: 3,
    },
    {
      source: "1. Outer\n   1. Inner\n2. Next",
      from: "Inner",
      to: "Next",
      skipFrom: true,
      text: "2. Next",
      items: 1,
    },
  ])(
    "omits edge items outside the selection when copying with the markers its list shows: $text",
    async ({ source, from, to, skipFrom, skipTo, text, items }) => {
      setup();
      await using screen = await renderText(source);
      const textNode = (shown: string) => {
        const walker = document.createTreeWalker(screen.container, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (node.textContent === shown) return node;
        }
        throw new Error(`Could not find text: ${shown}`);
      };
      const end = to ? textNode(to) : textNode("After.");
      const range = document.createRange();
      range.setStart(textNode(from), skipFrom ? from.length : 0);
      range.setEnd(end, skipTo ? 0 : end.textContent!.length);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);

      const payload = chatMarkdownClipboardPayload(selection);
      expect(payload?.text).toBe(text);
      const pasted = new DOMParser().parseFromString(payload!.html, "text/html");
      expect(serializeRenderedMarkdownFragment(pasted.body)).toBe(text);
      expect(pasted.querySelectorAll("li")).toHaveLength(items);
    },
  );

  it("omits an end item whose selected edge sits inside its link", async () => {
    setup();
    await using screen = await renderText(
      "1. Install\n2. Configure\n3. Deploy\n4. [Verify](https://example.com/verify)",
    );
    const items = [...screen.container.querySelectorAll("li")];
    const start = items.find((item) => item.textContent === "Configure")!.firstChild!;
    const end = items.at(-1)!.querySelector("a > span")!.lastChild!;
    const range = document.createRange();
    range.setStart(start, 0);
    range.setEnd(end, 0);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);

    const payload = chatMarkdownClipboardPayload(selection);
    expect(payload?.text).toBe("2. Configure\n3. Deploy");
    const pasted = new DOMParser().parseFromString(payload!.html, "text/html");
    expect(
      [...pasted.querySelectorAll('ol[start="2"] > li')].map((item) => item.textContent),
    ).toEqual(["Configure", "Deploy"]);
  });

  it.each([
    {
      label: "the full table",
      from: "Name",
      to: "20",
      text: "| Name | Role | Score |\n| :--- | :---: | ---: |\n| Alice | Engineer | 10 |\n| Bob | Designer | 20 |",
      cells: 9,
    },
    {
      label: "cells in one row",
      from: "Alice",
      to: "Engineer",
      text: "| Alice | Engineer |\n| :--- | :---: |",
      cells: 2,
    },
    {
      label: "a row whose selection stops at the start of the next row",
      from: "Name",
      to: "Alice",
      skipTo: true,
      text: "| Name | Role | Score |\n| :--- | :---: | ---: |",
      cells: 3,
    },
    {
      label: "one cell whose selection stops at the start of the next cell, as plain text",
      from: "Alice",
      to: "Engineer",
      skipTo: true,
      text: "Alice",
      cells: 0,
    },
    {
      label: "an empty cell the selection ends in",
      source: "| Item | Note |\n| --- | --- |\n| Alpha |  |",
      from: "Item",
      to: "",
      text: "| Item | Note |\n| --- | --- |\n| Alpha |  |",
      cells: 4,
    },
    {
      label: "cells from a middle column into the next row",
      from: "Engineer",
      to: "20",
      text: "|  | Engineer | 10 |\n| :--- | :---: | ---: |\n| Bob | Designer | 20 |",
      cells: 6,
    },
    {
      label: "cells from a middle column into the paragraph after the table",
      source:
        "| Key | Pair | Note |\n| --- | --- | --- |\n| A1 | B1 | C1 |\n| A2 | B2 | C2 |\n\nAfter",
      from: "B1",
      to: "After",
      text: "|  | B1 | C1 |\n| --- | --- | --- |\n| A2 | B2 | C2 |\n\nAfter",
      cells: 6,
    },
    {
      label: "cells from a nested table's second cell into the next outer row",
      source:
        "<table><tr><td><table><tr><td>I1</td><td>I2</td></tr></table></td><td>O1</td></tr><tr><td>O2</td><td>O3</td></tr></table>",
      from: "I2",
      to: "O3",
      text: "| \\| I2 \\| \\| --- \\| | O1 |\n| --- | --- |\n| O2 | O3 |",
      cells: 5,
    },
  ])(
    "copies $label from a rendered table",
    async ({
      source = "| Name | Role | Score |\n| :--- | :---: | ---: |\n| Alice | Engineer | 10 |\n| Bob | Designer | 20 |",
      from,
      to,
      skipTo,
      text,
      cells,
    }) => {
      setup();
      await using screen = await renderText(source);
      const cellNode = (shown: string) => {
        const cell = [...screen.container.querySelectorAll("th, td, p")].find(
          (cell) => cell.textContent === shown,
        )!;
        return cell.firstChild ?? cell;
      };
      const end = cellNode(to);
      const range = document.createRange();
      range.setStart(cellNode(from), 0);
      range.setEnd(end, skipTo ? 0 : end.textContent!.length);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);

      const payload = chatMarkdownClipboardPayload(selection);
      expect(payload?.text).toBe(text);
      const pasted = new DOMParser().parseFromString(payload!.html, "text/html");
      expect(serializeRenderedMarkdownFragment(pasted.body)).toBe(text);
      expect(pasted.querySelectorAll("table th, table td")).toHaveLength(cells);
    },
  );

  it("keeps a checkbox cell the selection ends at", async () => {
    setup();
    await using screen = await renderText(
      '| Task | Done |\n| --- | --- |\n| Alpha | <input type="checkbox"> |\n| Beta | <input type="checkbox" checked> |',
    );
    const cells = screen.container.querySelectorAll("th, td");
    const end = cells[3]!;
    const range = document.createRange();
    range.setStart(cells[0]!, 0);
    range.setEnd(end, end.childNodes.length);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);

    expect(chatMarkdownClipboardPayload(selection)?.text).toBe(
      "| Task | Done |\n| --- | --- |\n| Alpha | [ ] |",
    );
  });

  it("copies a checkbox cell selected by itself as its marker", async () => {
    setup();
    await using screen = await renderText(
      '| Task | Done |\n| --- | --- |\n| Alpha | <input type="checkbox"> |\n| Beta | <input type="checkbox" checked> |',
    );
    const cells = screen.container.querySelectorAll("td");
    const copied = (cell: Element) => {
      const range = document.createRange();
      range.selectNodeContents(cell);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      return chatMarkdownClipboardPayload(selection)?.text;
    };

    expect([copied(cells[1]!), copied(cells[3]!)]).toEqual(["[ ]", "[x]"]);
  });
});

describe("ChatMarkdown file chip tooltips", () => {
  it("stays open while the pointer selects the path, then closes when it leaves", async () => {
    setup();
    await using screen = await renderText("[notes](/tmp/project/docs/notes.md)");
    await userEvent.hover(screen.container.querySelector(".chat-markdown-file-link")!);
    const path = page.getByText("/tmp/project/docs/notes.md");
    await expect.element(path).toBeVisible();

    // Forced so the pointer lands on the popup even when it ignores pointer events.
    await userEvent.tripleClick(path, { force: true });
    expect(window.getSelection()?.toString().trim()).toBe("/tmp/project/docs/notes.md");
    await expect.element(path).toBeVisible();

    await commands.resetPointer();
    await expect.element(path).not.toBeInTheDocument();
  });

  it("wraps a long path so its file name stays inside the tooltip", async () => {
    setup();
    const path =
      "/tmp/project/packages/client-runtime/src/state/generated/environment-connection-handshake-retry-policy-fixtures.ts";
    await using screen = await renderText(`See [the fixtures](${path}).`);

    await userEvent.hover(screen.container.querySelector(".chat-markdown-file-link")!);
    const tooltip = page.getByText(path);
    await expect.element(tooltip).toBeVisible();

    const popup = tooltip.element().closest("[data-side]")!;
    const pathEnd = document.createRange();
    pathEnd.selectNodeContents(tooltip.element());
    expect(pathEnd.getBoundingClientRect().right).toBeLessThanOrEqual(
      popup.getBoundingClientRect().right,
    );
  });
});

describe("ChatMarkdown editor deep links", () => {
  const hrefs = (container: HTMLElement) =>
    [...container.querySelectorAll("a")].map((link) => link.getAttribute("href"));

  it("keeps local editor file links", async () => {
    setup();
    await using screen = await renderText(
      "[file.md line 3](cursor://file/Users/me/repo/file.md:3) and [same](vscode://file/Users/me/repo/file.md:3:7)",
    );
    expect(hrefs(screen.container)).toEqual([
      "cursor://file/Users/me/repo/file.md:3",
      "vscode://file/Users/me/repo/file.md:3:7",
    ]);
  });

  it("still drops other editor links and unknown schemes", async () => {
    setup();
    await using screen = await renderText(
      "[prompt](cursor://anysphere.cursor-deeplink/prompt?text=hi) [user](cursor://me@file/Users/me/file.md) [unknown](foo://file/Users/me/file.md)",
    );
    expect(screen.container.innerHTML).not.toContain("://");
    expect(hrefs(screen.container).filter(Boolean)).toEqual([]);
  });
});

describe("ChatMarkdown Windows file links", () => {
  const environmentId = EnvironmentId.make("env-windows");
  const renderWindows = (text: string, parseRawHtml: boolean) =>
    renderText(text, {
      cwd: "C:/Users/shawn/project",
      environmentId,
      lineBreaks: !parseRawHtml,
      parseRawHtml,
    });
  const fileHrefs = (container: HTMLElement) =>
    [...container.querySelectorAll(".chat-markdown-file-link")].map((chip) =>
      chip.getAttribute("href"),
    );

  it("still rejects unsafe schemes", async () => {
    setup();
    for (const parseRawHtml of [true, false]) {
      await using screen = await renderWindows(
        "[unsafe](javascript:alert(1)) and [unknown](d:alert(1))",
        parseRawHtml,
      );
      const { container } = screen;
      expect(container.innerHTML).not.toContain("javascript:");
      expect(container.innerHTML).not.toContain("d:alert");
      expect(fileHrefs(container)).toEqual([]);
    }
  });
});

describe("ChatMarkdown inline code paths of another OS", () => {
  const windowsPath = String.raw`C:\Users\alice\Downloads\report.pdf`;
  const posixPath = "/home/alice/notes/plan.md";

  it.each([
    // A Linux host cannot reach `C:\…`; the reply names a file on another machine.
    { host: "host-linux", chips: [posixPath] },
    // Windows reads root paths on its current drive.
    { host: "host-windows", chips: [windowsPath, posixPath] },
    // Older servers do not say, so their chips stay.
    { host: "host-older", chips: [windowsPath, posixPath] },
  ])("links on $host: $chips", async ({ host, chips }) => {
    setup();
    await using screen = await renderText(`See \`${windowsPath}\` and \`${posixPath}\`.`, {
      cwd: host === "host-windows" ? "C:/Users/alice/project" : "/home/alice/project",
      environmentId: EnvironmentId.make(host),
    });
    const { container } = screen;
    await vi.waitFor(() =>
      expect(
        [...container.querySelectorAll(".chat-markdown-file-link")].map((chip) =>
          chip.getAttribute("href"),
        ),
      ).toEqual(chips),
    );
    // An unlinked path still reads as code.
    if (!chips.includes(windowsPath)) {
      expect(container.querySelector("code")?.textContent).toBe(windowsPath);
    }
  });

  // Prose drive paths link as a Markdown link to them does, through a file URL.
  const windowsUrlPath = windowsPath.replaceAll("\\", "/");

  it.each([
    { host: "host-linux", chips: [posixPath] },
    { host: "host-windows", chips: [windowsUrlPath, posixPath] },
    { host: "host-older", chips: [windowsUrlPath, posixPath] },
  ])("links prose paths on $host: $chips", async ({ host, chips }) => {
    setup();
    await using screen = await renderText(`See ${windowsPath} and ${posixPath}.`, {
      cwd: host === "host-windows" ? "C:/Users/alice/project" : "/home/alice/project",
      environmentId: EnvironmentId.make(host),
    });
    const { container } = screen;
    await vi.waitFor(() =>
      expect(
        [...container.querySelectorAll(".chat-markdown-file-link")].map((chip) =>
          chip.getAttribute("href"),
        ),
      ).toEqual(chips),
    );
    // An unlinked path still reads as written.
    if (!chips.includes(windowsUrlPath)) {
      expect(container.textContent).toContain(`See ${windowsPath} and`);
    }
  });

  it.each([
    // Unlinked `C:\…` code does not make a chip with the same name show its folder.
    { host: "host-linux", labels: ["app.ts"] },
    { host: "host-windows", labels: ["app.ts · ci/src", "app.ts · project/src"] },
    { host: "host-older", labels: ["app.ts · ci/src", "app.ts · project/src"] },
  ])("names chips on $host: $labels", async ({ host, labels }) => {
    setup();
    await using screen = await renderText("See `C:\\ci\\src\\app.ts` and `src/app.ts`.", {
      cwd: host === "host-windows" ? "C:/Users/alice/project" : "/home/alice/project",
      environmentId: EnvironmentId.make(host),
    });
    await vi.waitFor(() =>
      expect(
        [...screen.container.querySelectorAll(".chat-markdown-file-link")].map(
          (chip) => chip.textContent,
        ),
      ).toEqual(labels),
    );
  });
});

describe("ChatMarkdown copy of file link labels", () => {
  it.each([
    "file:///C:/work/[id]/page.tsx",
    String.raw`file:///C:\work\app\page.tsx`,
    "file:///home/me/[id]/page.tsx",
  ])("copies the label as shown: %s", async (url) => {
    setup();
    await using screen = await renderText("![Demo](/tmp/demo.mp4)", {
      threadRef: {
        environmentId: EnvironmentId.make(deniedEnvironmentId),
        threadId: ThreadId.make("thread"),
      },
    });
    await vi.waitFor(() =>
      expect(screen.container.textContent).toContain(
        "This connection cannot read host files. Pair again with a new link to view it.",
      ),
    );
    expect(screen.container.textContent).not.toContain("Retry video");
  });

  it("copies a destination with an unmatched parenthesis that parses back to the file", async () => {
    setup();
    const url = "file:///home/me/a(b/page.tsx";
    await using screen = await renderText(`See <${url}> here`, {
      className: "user-message-markdown",
      lineBreaks: true,
      parseRawHtml: false,
      extensions: { userMessage: true, leadingWhitespace: true },
    });
    const copy = screen.container
      .querySelector("[data-markdown-copy]")
      ?.getAttribute("data-markdown-copy");
    type Node = { tagName?: string; properties?: { href?: unknown }; children?: Node[] };
    const hrefs = (node: Node): unknown[] =>
      node.tagName === "a" ? [node.properties?.href] : (node.children ?? []).flatMap(hrefs);
    expect(hrefs(markdownTree(copy ?? "", { singleTilde: false }) as Node)).toEqual([
      "/home/me/a(b/page.tsx",
    ]);
  });
});

describe("ChatMarkdown copy of line breaks", () => {
  it.each([
    { text: "first line\nsecond line", user: true },
    { text: "first line  \nsecond line", user: false },
    { text: "first line\\\nsecond line", user: false },
  ])("copies each line break once: $text", async ({ text, user }) => {
    setup();
    await using screen = await renderText(
      text,
      user
        ? {
            className: "user-message-markdown",
            lineBreaks: true,
            parseRawHtml: false,
            extensions: { userMessage: true, leadingWhitespace: true },
          }
        : undefined,
    );
    const range = document.createRange();
    range.selectNodeContents(screen.container);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);

    expect(chatMarkdownClipboardPayload(selection)?.text).toBe("first line\nsecond line");
  });
});

it("reads a list item's word from its text, not from a formula's TeX beside it", async () => {
  settingsOverrides.mathRenderingEnabled = true;
  const markdown = "- alpha $x$ x";
  await using _screen = await render(
    <div ref={readAloudHighlightRoot("reply")}>
      <ChatMarkdown cwd={undefined} text={markdown} speechOffsets />
    </div>,
  );
  const item = document.querySelector("li")!;
  const last = [...item.childNodes].findLast(
    (node) => node instanceof Text && node.data.includes("x"),
  );
  expect(last && readAloudSourceAt("reply", markdown, last, (last as Text).data.indexOf("x"))).toBe(
    markdown.lastIndexOf("x"),
  );
});

describe("ChatMarkdown copy of a triple-clicked paragraph", () => {
  it.each([
    "## Next steps",
    "> [!NOTE]\n> Check the logs.",
    "<details><summary>More</summary>\n\nHidden body\n\n</details>",
  ])("leaves out the block after it: %s", async (block) => {
    setup();
    await using screen = await renderText(`Intro words here\n\n${block}`);
    const paragraph = screen.container.querySelector("p")!;
    window.getSelection()?.removeAllRanges();
    await userEvent.tripleClick(paragraph, { position: { x: 5, y: 5 } });

    expect(chatMarkdownClipboardPayload(window.getSelection()!)?.text).toBe("Intro words here");
  });
});

describe("ChatMarkdown copy of a details block", () => {
  it("keeps raised and lowered numbers in its summary", async () => {
    setup();
    await using screen = await renderText(
      "<details><summary>Rate 10<sup>6</sup> of H<sub>2</sub>O</summary>\n\nHidden body\n\n</details>",
    );
    const range = document.createRange();
    range.selectNodeContents(screen.container);
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(range);

    expect(chatMarkdownClipboardPayload(window.getSelection()!)?.text).toContain(
      "<summary>Rate 10⁶ of H₂O</summary>",
    );
  });

  it("keeps the line break in its summary", async () => {
    setup();
    await using screen = await renderText(
      "<details><summary>Build logs<br>12 files changed</summary>\n\nHidden body\n\n</details>",
    );
    const range = document.createRange();
    range.selectNodeContents(screen.container);
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(range);

    expect(chatMarkdownClipboardPayload(window.getSelection()!)?.text).toContain(
      "<summary>Build logs<br>12 files changed</summary>",
    );
  });

  it("keeps its summary when a table holding it is copied as CSV, HTML or for chat", async () => {
    setup();
    await using screen = await renderText(
      "<table><tr><th>Step</th><th>Output</th></tr><tr><td>Build</td><td><details><summary>Logs</summary>\n\nHidden body\n\n</details></td></tr></table>",
    );
    const table = screen.container.querySelector("table")!;

    expect(serializeTableElementToCsv(table)).toBe("Step,Output\nBuild,Logs");
    expect(serializeTableElementForChat(table).text).toContain("Build  Logs");
    expect(serializeTableElementToHtml(table)).toContain(">Logs</td>");
  });

  it.each([false, true])("keeps its summary in the rich text copy (open: %s)", async (open) => {
    setup();
    await using screen = await renderText(
      "Before\n\n<details><summary>Build logs</summary>\n\nHidden body\n\n</details>\n\nAfter",
    );
    if (open) {
      await userEvent.click(screen.getByRole("button", { name: "Build logs" }));
      await expect.element(screen.getByText("Hidden body")).toBeVisible();
    }
    const range = document.createRange();
    range.selectNodeContents(screen.container);
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(range);

    const html = chatMarkdownClipboardPayload(window.getSelection()!)?.html ?? "";
    const pasted = document.createElement("div");
    pasted.innerHTML = html;
    expect(pasted.textContent?.replace(/\s+/g, " ").trim()).toBe(
      open ? "Before Build logs Hidden body After" : "Before Build logs After",
    );
  });

  it("keeps the numbers of an ordered list when a table holding it is copied", async () => {
    setup();
    await using screen = await renderText(
      '<table><tr><th>Steps</th></tr><tr><td><ol start="3"><li>Install</li><li><input type="checkbox">Verify</li><li><p>Run</p><ol><li>Check</li></ol></li></ol></td></tr></table>',
    );
    const table = screen.container.querySelector("table")!;

    expect(serializeTableElementToCsv(table)).toBe("Steps\n3. Install [ ]Verify 5. Run Check");
    expect(serializeTableElementForChat(table).text).toContain("3. Install [ ]Verify 5. Run Check");
    expect(serializeTableElementToHtml(table)).toContain(
      ">3. Install<br>[ ]Verify<br>5. Run<br>Check</td>",
    );
  });
});

it("follows a link to a heading in a separate reply in the same pop-out", async () => {
  setup();
  const frame = document.body.appendChild(document.createElement("iframe"));
  onTestFinished(() => frame.remove());
  const doc = frame.contentDocument!;
  const mainScroll = vi.fn();
  const popoutScroll = vi.fn();
  await using _screen = await render(
    <>
      <ChatMarkdown cwd={undefined} text="## Details" />
      {createPortal(
        <>
          <ChatMarkdown cwd={undefined} text="[Go to details](#details)" />
          <ChatMarkdown cwd={undefined} text="## Details" />
        </>,
        doc.body,
      )}
    </>,
  );
  document.querySelector("h2")!.scrollIntoView = mainScroll;
  doc.querySelector("h2")!.scrollIntoView = popoutScroll;
  doc.querySelector("a")!.click();
  expect(popoutScroll).toHaveBeenCalledOnce();
  expect(mainScroll).not.toHaveBeenCalled();
});
