import { DEFAULT_READ_ALOUD_SETTINGS, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { readAloudText } from "@t3tools/shared/read-aloud";
import { AsyncResult, Atom } from "effect/reactivity";
import { type ReactElement } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { act, render } from "../../test/render";
import "../index.css";
import { filesystemEnvironment } from "../state/filesystem";
import { useRightPanelStore } from "../rightPanelStore";
import { setMarkdownTaskChecked } from "@t3tools/shared/markdownTaskEdits";
import { HostImageUrlContext } from "./chat/hostImageUrl";
import { markdownTree } from "../markdown/wordsHast";
import ChatMarkdown from "./ChatMarkdown";
import {
  chatMarkdownClipboardPayload,
  serializeRenderedMarkdownFragment,
} from "../markdown-clipboard";
import { readAloudController } from "../speech/readAloud";
import {
  jumpReadAloudOnClick,
  readAloudHighlightRoot,
  readAloudSourceAt,
} from "../speech/readAloudHighlight";
import { environmentThreadDetails } from "../state/threads";
import { useConfirmBlockMode } from "./chat/confirmBlock/useConfirmBlockMode";
import { useComposerDraftStore } from "../composerDraftStore";

const { workspaceSearch, filesystemMetadata } = vi.hoisted(() => ({
  workspaceSearch: vi.fn(),
  filesystemMetadata: vi.fn(),
}));

const parsedSources = vi.hoisted(() => [] as string[]);

const nativeFileDrag = vi.hoisted(() => ({ enabled: false }));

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
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: ((environmentId: string) =>
        environmentId === "models" ? modelsConfig : noConfig) as never,
    },
  };
});

vi.mock(import("../state/session"), async (original) => {
  const { AuthStandardClientScopes } = await import("@t3tools/contracts");
  const granted = new Set<string>(AuthStandardClientScopes);
  const hasScope = (environmentId: unknown, scope: string) =>
    environmentId !== null && granted.has(scope);
  return {
    ...(await original()),
    useEnvironmentScope: hasScope as never,
    readEnvironmentScope: hasScope as never,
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

// Read aloud speaks through a playback that reports the words the test names.
const readAloudWords = vi.hoisted(() => ({
  emit: (_word: { start: number; end: number } | null) => {},
}));

// Words for formulas, as Speech Rule Engine says them, when a test renders math.
const readAloudMath = vi.hoisted(() => ({
  words: undefined as ((tex: string) => string | undefined) | undefined,
}));

vi.mock(import("../speech/readAloud"), async () => {
  const { createReadAloudController } = await import("@t3tools/client-runtime/read-aloud");
  return {
    warmReadAloud: () => {},
    readAloudController: createReadAloudController(
      async () => {
        const finished = Promise.withResolvers<void>();
        return {
          play: async () => {},
          pause: () => {},
          stop: () => finished.resolve(),
          finished: finished.promise,
          words: (listener) => {
            readAloudWords.emit = listener;
            return () => {
              readAloudWords.emit = () => {};
            };
          },
        };
      },
      undefined,
      () => readAloudMath.words,
    ),
  };
});

it("paints the block and the repeated word being read aloud, and clears them on stop", async () => {
  const markdown =
    "Status amber complete.\n\nStatus cedar complete.\n\n- The cat saw the **cat** nap.\n  - nested cat";
  await using _screen = await render(
    <div ref={readAloudHighlightRoot("reply")}>
      <ChatMarkdown cwd={undefined} text={markdown} />
    </div>,
  );
  const reading = readAloudController.start("reply", markdown, {
    ...DEFAULT_READ_ALOUD_SETTINGS,
    provider: "system",
  });
  await vi.waitFor(() => expect(readAloudController.getSnapshot().status).toBe("playing"));
  // The read-aloud ::highlight rules match only under this marker, set before the first word.
  const marked = () => document.documentElement.hasAttribute("data-read-aloud-highlights");
  expect(marked()).toBe(true);
  const spoken = readAloudText(markdown, true);
  const painted = (name: string) => [...(CSS.highlights.get(name) ?? [])].map(String);
  for (const word of ["amber", "cedar"]) {
    const start = spoken.indexOf(word);
    await act(() => readAloudWords.emit({ start, end: start + word.length }));
    expect(painted("t3-read-aloud-block")).toEqual([`Status ${word} complete.`]);
    expect(painted("t3-read-aloud-word")).toEqual([word]);
  }
  const second = spoken.indexOf("cat nap");
  await act(() => readAloudWords.emit({ start: second, end: second + 3 }));
  expect(painted("t3-read-aloud-word")).toEqual(["cat"]);
  expect(
    [...(CSS.highlights.get("t3-read-aloud-word") ?? [])][0]?.startContainer.parentElement?.tagName,
  ).toBe("STRONG");
  expect(painted("t3-read-aloud-block")).toEqual(["The cat saw the cat nap."]);
  readAloudController.stop();
  await reading;
  expect(marked()).toBe(false);
  expect(painted("t3-read-aloud-word")).toEqual([]);
  expect(painted("t3-read-aloud-block")).toEqual([]);
});

it("reads from a clicked block or a selected point only while that reply is read", async () => {
  const markdown =
    "Intro.\n\nSecond **part** here.\n\n- First item\n- Second item\n\n```sh\nls\n```\n\n| Step | Result |\n| --- | --- |\n| Read | 1 file |\n| Edit | 12 passed |";
  await using screen = await render(
    <div
      ref={readAloudHighlightRoot("reply")}
      onClick={(event) => void jumpReadAloudOnClick("reply", markdown, event.nativeEvent)}
    >
      <ChatMarkdown cwd={undefined} text={markdown} />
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
    "Run the tests and open `apps/server/src/speech/SpeechAligner.ts:120`\n\nThis is cited[^1]\n\n[^1]: The spec.";
  await using _screen = await render(
    <div ref={readAloudHighlightRoot("reply")}>
      <ChatMarkdown cwd="/tmp/project" text={markdown} />
    </div>,
  );
  const reading = readAloudController.start("reply", markdown, {
    ...DEFAULT_READ_ALOUD_SETTINGS,
    provider: "system",
  });
  await vi.waitFor(() => expect(readAloudController.getSnapshot().status).toBe("playing"));
  const spoken = readAloudText(markdown, true);
  const painted = async (word: string) => {
    const at = spoken.indexOf(word);
    await act(() => readAloudWords.emit({ start: at, end: at + word.length }));
    return [...(CSS.highlights.get("t3-read-aloud-word") ?? [])].map(String);
  };
  expect(await painted("tests")).toEqual(["tests"]);
  expect(await painted("This")).toEqual(["This"]);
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
      <ChatMarkdown cwd={cwd} text={markdown} />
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
    return [...(CSS.highlights.get("t3-read-aloud-word") ?? [])].map(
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
      <ChatMarkdown cwd={undefined} text={markdown} />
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
  const word = [...(CSS.highlights.get("t3-read-aloud-word") ?? [])][0];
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
  expect([...(CSS.highlights.get("t3-read-aloud-word") ?? [])]).toEqual([]);
  const svgs = [...document.querySelectorAll("svg")];
  for (const painted of CSS.highlights.get("t3-read-aloud-block") ?? [])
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
      <ChatMarkdown cwd={undefined} text={markdown} />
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
  expect([...(CSS.highlights.get("t3-read-aloud-word") ?? [])].map(String)).toEqual(["that"]);
  readAloudController.stop();
  await reading;
  readAloudMath.words = undefined;
});

function setup() {
  appearance.value = "light";
  parsedSources.length = 0;
  settingsOverrides.mathRenderingEnabled = false;
  nativeFileDrag.enabled = false;
  renderDiagram.mockReset();
  threadWorktrees.clear();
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
  // Loaded images can be dragged out of the thread into other apps.
  await expect
    .poll(() => (screen.getByAltText("Shot").element() as HTMLImageElement).draggable)
    .toBe(true);
  expect(new Set(hostImageUrl.mock.calls.map(([path]) => path))).toEqual(
    new Set(["/work/my shot.png"]),
  );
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

describe("Markdown fence previews", () => {
  it.each(["markdown"])(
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
});

describe("ChatMarkdown favicon privacy", () => {
  it("suppresses private link images while preserving public links across updates", async () => {
    setup();
    const markdown = (url: string) => <ChatMarkdown cwd="/tmp/project" text={`[Link](${url})`} />;
    await using screen = await render(markdown("https://example.com"));
    const { container, rerender } = screen;
    expect(container.querySelector("a")?.getAttribute("href")).toBe("https://example.com");
    for (const url of ["http://192.168.1.10:8080", "http://localhost:3000", "http://home.arpa"]) {
      await rerender(markdown(url));
      expect(container.querySelectorAll("img")).toHaveLength(0);
    }
    await rerender(markdown("https://example.com"));
    expect(container.querySelector("a")?.getAttribute("href")).toBe("https://example.com");
    await rerender(markdown("https://github.com/pingdotgg/t3code/pull/1"));
    expect(container.querySelectorAll("img")).toHaveLength(0);
    expect(container.querySelector("a svg")).not.toBeNull();
  });
  it("renders no image for an external link, only a local icon", async () => {
    setup();
    const markdown = (url: string) => <ChatMarkdown cwd="/tmp/project" text={`[Link](${url})`} />;
    await using screen = await render(markdown("https://example.com"));
    const { container, rerender } = screen;
    expect(container.querySelectorAll("img")).toHaveLength(0);
    expect(container.querySelector("a svg")).not.toBeNull();
    await rerender(markdown("https://github.com/pingdotgg/t3code/pull/1"));
    expect(container.querySelectorAll("img")).toHaveLength(0);
    expect(container.querySelector("a svg")).not.toBeNull();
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
});

describe("ChatMarkdown workspace file opens", () => {
  const threadRef = {
    environmentId: EnvironmentId.make("workspace"),
    threadId: ThreadId.make("thread"),
  };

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
    await act(async () => screen.container.querySelector("a")!.click());

    await vi.waitFor(() =>
      expect(openFile).toHaveBeenCalledExactlyOnceWith(
        scratchThread,
        "/repo-a/packages/state/filesystem.ts",
        undefined,
      ),
    );
  });
});

describe("ChatMarkdown model mentions", () => {
  it("renders a model mention in a table cell as a chip, as in a paragraph", async () => {
    setup();
    await using screen = await renderText(
      "Use model:codex/gpt-6.1 here.\n\n| Delegate | Score |\n| --- | --- |\n| model:codex/gpt-6.1 | 9.5/10 |",
      { environmentId: EnvironmentId.make("models") },
    );

    const paragraph = screen.container.querySelector("p")!;
    const cell = screen.container.querySelector("td")!;
    expect(buttonsLabelled(paragraph, "Model GPT-6.1. Show details")).toHaveLength(1);
    expect(buttonsLabelled(cell, "Model GPT-6.1. Show details")).toHaveLength(1);
    expect(cell.textContent).not.toContain("model:codex/gpt-6.1");
  });
});

describe("ChatMarkdown inline code selection", () => {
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
      label: "the full table",
      from: "Name",
      to: "20",
      text: "| Name | Role | Score |\n| --- | :---: | ---: |\n| Alice | Engineer | 10 |\n| Bob | Designer | 20 |",
      cells: 9,
    },
    {
      label: "cells in one row",
      from: "Alice",
      to: "Engineer",
      text: "| Alice | Engineer |\n| --- | :---: |",
      cells: 2,
    },
    {
      label: "a row whose selection stops at the start of the next row",
      from: "Name",
      to: "Alice",
      skipTo: true,
      text: "| Name | Role | Score |\n| --- | :---: | ---: |",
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
      text: "|  | Engineer | 10 |\n| --- | :---: | ---: |\n| Bob | Designer | 20 |",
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

describe("ChatMarkdown copy of file link labels", () => {
  it.each([
    "file:///C:/work/[id]/page.tsx",
    String.raw`file:///C:\work\app\page.tsx`,
    "file:///home/me/[id]/page.tsx",
  ])("copies the label as shown: %s", async (url) => {
    setup();
    await using screen = await renderText(`See <${url}> here`, {
      className: "user-message-markdown",
      lineBreaks: true,
      parseRawHtml: false,
      extensions: { userMessage: true, leadingWhitespace: true },
    });
    const copy = screen.container
      .querySelector("[data-markdown-copy]")
      ?.getAttribute("data-markdown-copy");
    const link = markdownTree(copy ?? "", { singleTilde: false }).children[0];
    const label = (node: unknown): string => {
      const n = node as { value?: string; children?: unknown[] };
      return n.value ?? (n.children ?? []).map(label).join("");
    };
    expect(label(link)).toBe(url);
  });
});

describe("ChatMarkdown copy of line breaks", () => {
  it.each([{ text: "first line\nsecond line", user: true }])(
    "copies each line break once: $text",
    async ({ text, user }) => {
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
    },
  );
});

it("reads a list item's word from its text, not from a formula's TeX beside it", async () => {
  settingsOverrides.mathRenderingEnabled = true;
  const markdown = "- alpha $x$ x";
  await using _screen = await render(
    <div ref={readAloudHighlightRoot("reply")}>
      <ChatMarkdown cwd={undefined} text={markdown} />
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

describe("ChatMarkdown remote media", () => {
  // The approval set lives for the whole module, so every case uses a URL no other case does.
  const pixel =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
  // A real, loadable image on the test server, so a clicked Load settles instead of failing.
  const localImage = (name: string) => `${location.origin}/favicon-16x16.png?${name}`;

  function remoteMediaSources(container: HTMLElement) {
    return [...container.querySelectorAll("img, video, audio, source")]
      .flatMap((element) => [element.getAttribute("src"), element.getAttribute("srcset")])
      .filter((value): value is string => value !== null && /^(?:https?:)?\/\//i.test(value));
  }

  it("holds a remote image behind a placeholder naming its host", async () => {
    setup();
    await using screen = await renderText("![shot](https://img.example.test/a.png)");
    expect(remoteMediaSources(screen.container)).toEqual([]);
    expect(screen.container.querySelector("img")).toBeNull();
    expect(screen.container.textContent).toContain("Image from img.example.test");
    await expect
      .element(screen.getByRole("button", { name: "Load image from img.example.test" }))
      .toBeVisible();
  });

  it("keeps the host's port in the placeholder", async () => {
    setup();
    await using screen = await renderText("![](https://port.example.test:8443/a.png)");
    expect(screen.container.textContent).toContain("Image from port.example.test:8443");
  });

  it("loads one image on one click and leaves the others held", async () => {
    setup();
    const clicked = localImage("one-click");
    const other = localImage("other");
    await using screen = await renderText(`![first](${clicked})\n\n![second](${other})`);
    expect(screen.container.querySelector("img")).toBeNull();

    await userEvent.click(
      screen.getByRole("button", { name: `Load image from ${location.host}` }).first(),
    );

    await vi.waitFor(() => {
      expect([...screen.container.querySelectorAll("img")].map((img) => img.src)).toEqual([
        clicked,
      ]);
    });
    expect(buttonsLabelled(screen.container, `Load image from ${location.host}`)).toHaveLength(1);
  });

  it("shows an approved image again without asking after a remount", async () => {
    setup();
    const url = localImage("remount");
    const message = () => <ChatMarkdown cwd="/tmp/project" text={`![shot](${url})`} />;
    await using screen = await render(message());
    await userEvent.click(screen.getByRole("button", { name: `Load image from ${location.host}` }));
    await vi.waitFor(() => expect(screen.container.querySelector("img")?.src).toBe(url));

    await screen.rerender(null);
    await screen.rerender(message());

    expect(screen.container.querySelector("img")?.src).toBe(url);
    expect(buttonsLabelled(screen.container, `Load image from ${location.host}`)).toHaveLength(0);
  });

  it("shows the unavailable label when a loaded remote image fails", async () => {
    setup();
    await using screen = await renderText(`![gone](${location.origin}/no-such-image.png?fails)`);
    await userEvent.click(screen.getByRole("button", { name: `Load image from ${location.host}` }));
    await vi.waitFor(() => expect(screen.container.textContent).toContain("Image unavailable"));
    expect(screen.container.querySelector("img")).toBeNull();
  });

  it("holds remote video and audio without creating a media element", async () => {
    setup();
    await using screen = await renderText(
      "![clip](https://video.example.test/a.mp4)\n\n![song](https://audio.example.test/a.mp3)",
    );
    expect(remoteMediaSources(screen.container)).toEqual([]);
    expect(screen.container.querySelector("video, audio, source")).toBeNull();
    expect(screen.container.textContent).toContain("Video from video.example.test");
    expect(screen.container.textContent).toContain("Audio from audio.example.test");
    expect(buttonsLabelled(screen.container, "Load video from video.example.test")).toHaveLength(1);
    expect(buttonsLabelled(screen.container, "Load audio from audio.example.test")).toHaveLength(1);
  });

  it("holds a protocol-relative image", async () => {
    setup();
    await using screen = await renderText("![p](//proto.example.test/a.png)");
    expect(remoteMediaSources(screen.container)).toEqual([]);
    expect(screen.container.textContent).toContain("Image from proto.example.test");
  });

  it("holds a raw HTML image and a <picture> for either theme", async () => {
    setup();
    await using raw = await renderText('<img src="https://raw.example.test/x.png" alt="raw">');
    expect(remoteMediaSources(raw.container)).toEqual([]);
    expect(raw.container.textContent).toContain("Image from raw.example.test");

    const picture =
      '<picture><source media="(prefers-color-scheme: dark)" srcset="https://pic.example.test/dark.png"><img src="https://pic.example.test/light.png" alt="Shot"></picture>';
    await using screen = await renderText(picture);
    expect(remoteMediaSources(screen.container)).toEqual([]);
    expect(screen.container.textContent).toContain("Image from pic.example.test");

    await act(() => {
      appearance.value = "dark";
      for (const listener of appearance.listeners) listener();
    });
    expect(remoteMediaSources(screen.container)).toEqual([]);
    expect(screen.container.textContent).toContain("Image from pic.example.test");
  });

  it.each([pixel, localImage("host-route")])(
    "renders a host-route image at once, even when its URL is %#",
    async (hostSrc) => {
      setup();
      await using screen = await render(
        <HostImageUrlContext value={() => hostSrc}>
          <ChatMarkdown cwd={undefined} text="![dot](/work/dot.png)" />
        </HostImageUrlContext>,
      );
      await expect.element(screen.getByAltText("dot")).toHaveAttribute("src", hostSrc);
      expect(screen.container.querySelector("button")).toBeNull();
      expect(screen.container.textContent).not.toContain("Image from");
    },
  );

  it.each(["![gap]()", "![gap](https://)", "![gap](//)"])(
    "shows the unavailable label and makes no request for %s",
    async (text) => {
      setup();
      await using screen = await renderText(text);
      expect(screen.container.textContent).toContain("Image unavailable");
      expect(screen.container.querySelector("img, button")).toBeNull();
    },
  );

  it("copies a held image as its Markdown", async () => {
    setup();
    await using screen = await renderText("![shot](https://copy.example.test/a.png)");
    const placeholder = screen.container.querySelector("[data-markdown-copy]");
    expect(placeholder?.getAttribute("data-markdown-copy")).toBe(
      "![shot](https://copy.example.test/a.png)",
    );
    expect(placeholder?.hasAttribute("data-thread-find-ignore")).toBe(true);
  });
});

describe("confirm block", () => {
  const confirmThread = {
    environmentId: EnvironmentId.make("confirm-environment"),
    threadId: ThreadId.make("confirm-thread"),
  };
  const BODY = "Here is the plan for the release.";
  const MESSAGE = [
    BODY,
    "",
    "**Just confirm — 1. Push the branch and open a draft PR?**",
    "**Needs your call — 2. Which target should get the build?**",
    "- Staging",
    "- Production (my pick)",
    "**Needs your call — 3. Pick any: Which checks should run?**",
    "- Typecheck",
    "- Unit tests",
    "- Lint",
  ].join("\n");
  const OPEN_ONLY = [BODY, "", "**Needs your call — 1. Anything else I should know?**"].join("\n");

  function setupConfirm() {
    setup();
    useComposerDraftStore.setState({ draftsByThreadKey: {} });
  }

  const draftPrompt = () =>
    useComposerDraftStore.getState().getComposerDraft(confirmThread)?.prompt ?? "";
  const rowOf = (screen: { container: HTMLElement }, number: number) =>
    screen.container.querySelector<HTMLElement>(`[data-confirm-row="${number}"]`)!;
  const pressKeyOn = (element: Element, init: KeyboardEventInit) =>
    act(async () => {
      element.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }),
      );
    });
  const renderConfirm = (text: string, props: Partial<Parameters<typeof ChatMarkdown>[0]> = {}) =>
    render(
      <ChatMarkdown
        cwd={undefined}
        text={text}
        threadRef={confirmThread}
        confirmBlock="answerable"
        {...props}
      />,
    );

  it("sets the questions apart from the message and fills the composer from number keys", async () => {
    setupConfirm();
    useComposerDraftStore.getState().setPrompt(confirmThread, "Also check the docs");
    await using screen = await renderConfirm(MESSAGE);

    const block = screen.getByRole("group", { name: "Questions from the agent" });
    await expect.element(block).toBeVisible();
    const body = screen.getByText(BODY, { exact: true }).element();
    expect(
      body.compareDocumentPosition(block.element()) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.container.querySelector("strong")).toBeNull();
    expect(getComputedStyle(block.element()).borderTopWidth).toBe("1px");
    expect(getComputedStyle(block.element()).borderLeftWidth).toBe("0px");
    await expect.element(screen.getByText("0 of 3 answered")).toBeVisible();

    await act(async () => rowOf(screen, 1).focus());
    await userEvent.keyboard("1");
    await expect
      .element(screen.getByRole("button", { name: "Yes" }))
      .toHaveAttribute("aria-pressed", "true");
    expect(draftPrompt()).toBe("1. yes\n\nAlso check the docs");
    await expect.element(rowOf(screen, 2)).toHaveFocus();
    await expect.element(screen.getByText("1 of 3 answered")).toBeVisible();

    await userEvent.keyboard("3");
    expect(draftPrompt()).toBe("1. yes\n\nAlso check the docs");
    await userEvent.keyboard("2");
    expect(draftPrompt()).toBe("1. yes\n2. Production\n\nAlso check the docs");
    await expect.element(rowOf(screen, 3)).toHaveFocus();

    await userEvent.keyboard("1");
    await userEvent.keyboard("2");
    expect(draftPrompt()).toBe(
      "1. yes\n2. Production\n3. Typecheck, Unit tests\n\nAlso check the docs",
    );
    await expect.element(rowOf(screen, 3)).toHaveFocus();

    await userEvent.keyboard("{Control>}3{/Control}");
    await userEvent.keyboard("{Meta>}3{/Meta}");
    await userEvent.keyboard("{Alt>}3{/Alt}");
    expect(draftPrompt()).toBe(
      "1. yes\n2. Production\n3. Typecheck, Unit tests\n\nAlso check the docs",
    );

    await userEvent.keyboard("{ArrowDown}");
    await expect.element(rowOf(screen, 3)).toHaveFocus();
    await userEvent.keyboard("{ArrowUp}");
    await expect.element(rowOf(screen, 2)).toHaveFocus();
    await userEvent.keyboard("{ArrowUp}");
    await expect.element(rowOf(screen, 1)).toHaveFocus();
    await userEvent.keyboard("{ArrowUp}");
    await expect.element(rowOf(screen, 1)).toHaveFocus();

    await userEvent.keyboard("1");
    await expect
      .element(screen.getByRole("button", { name: "Yes" }))
      .toHaveAttribute("aria-pressed", "false");
    expect(draftPrompt()).toBe("2. Production\n3. Typecheck, Unit tests\n\nAlso check the docs");
    await expect.element(rowOf(screen, 1)).toHaveFocus();

    await userEvent.keyboard("2");
    expect(draftPrompt()).toBe(
      "1. no\n2. Production\n3. Typecheck, Unit tests\n\nAlso check the docs",
    );
    await expect.element(rowOf(screen, 1)).toHaveFocus();

    await userEvent.keyboard("{ArrowDown}{ArrowDown}");
    await userEvent.keyboard("1");
    await userEvent.keyboard("2");
    expect(draftPrompt()).toBe("1. no\n2. Production\n\nAlso check the docs");
  });

  it("clears the whole reply and keeps only what the user typed", async () => {
    setupConfirm();
    await using screen = await renderConfirm(MESSAGE);
    await userEvent.click(screen.getByRole("button", { name: "Yes" }));
    expect(draftPrompt()).toBe("1. yes");
    await userEvent.click(screen.getByRole("button", { name: "Yes" }));
    expect(draftPrompt()).toBe("");
    await userEvent.click(screen.getByRole("button", { name: "Staging" }));
    await userEvent.click(screen.getByRole("button", { name: "Production my pick" }));
    expect(draftPrompt()).toBe("2. Production");
    await userEvent.click(screen.getByRole("button", { name: "Lint" }));
    await userEvent.click(screen.getByRole("button", { name: "Unit tests" }));
    expect(draftPrompt()).toBe("2. Production\n3. Unit tests, Lint");
  });

  it("keeps answers across a remount without writing a second reply", async () => {
    setupConfirm();
    await using screen = await renderConfirm(MESSAGE);
    await userEvent.click(screen.getByRole("button", { name: "Yes" }));
    await screen.rerender(
      <ChatMarkdown
        key="remounted"
        cwd={undefined}
        text={MESSAGE}
        threadRef={confirmThread}
        confirmBlock="answerable"
      />,
    );
    await expect
      .element(screen.getByRole("button", { name: "Yes" }))
      .toHaveAttribute("aria-pressed", "true");
    await expect.element(screen.getByText("1 of 3 answered")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Staging" }));
    expect(draftPrompt()).toBe("1. yes\n2. Staging");
  });

  it("lets only the latest finished message with a confirm section be answered", async () => {
    setupConfirm();
    const thread = { ...confirmThread, threadId: ThreadId.make("confirm-thread-latest") };
    const assistant = (messageId: string, text: string, streaming = false) => ({
      item: { type: "assistant_message", messageId, text, streaming },
    });
    using _items = vi
      .spyOn(environmentThreadDetails, "timelineVisibleTurnItemsAtom")
      .mockReturnValue(
        Atom.make([
          assistant("old", MESSAGE),
          assistant("latest", MESSAGE),
          assistant("plain", "Nothing to ask here."),
          assistant("streaming", MESSAGE, true),
        ]) as never,
      );
    function Message({ id }: { id: string }) {
      const mode = useConfirmBlockMode(thread, id, true);
      return (
        <div data-message={id}>
          <ChatMarkdown cwd={undefined} text={MESSAGE} threadRef={thread} confirmBlock={mode} />
        </div>
      );
    }
    const messages = (key = "first") => (
      <div key={key}>
        <Message id="old" />
        <Message id="latest" />
      </div>
    );
    const buttonIn = (screen: { container: HTMLElement }, id: string, name: string) =>
      [
        ...screen.container.querySelectorAll<HTMLButtonElement>(`[data-message="${id}"] button`),
      ].find((button) => button.textContent?.includes(name))!;
    await using screen = await render(messages());

    expect(buttonIn(screen, "old", "Yes").disabled).toBe(true);
    expect(buttonIn(screen, "latest", "Yes").disabled).toBe(false);
    await userEvent.click(buttonIn(screen, "latest", "Yes"));
    expect(useComposerDraftStore.getState().getComposerDraft(thread)?.prompt).toBe("1. yes");
    expect(buttonIn(screen, "latest", "Yes").getAttribute("aria-pressed")).toBe("true");
    expect(buttonIn(screen, "old", "Yes").getAttribute("aria-pressed")).toBe("false");
    expect(screen.container.querySelector('[data-message="old"]')?.textContent).not.toContain(
      "answered",
    );

    await screen.rerender(messages("remounted"));
    expect(buttonIn(screen, "latest", "Yes").getAttribute("aria-pressed")).toBe("true");
    expect(buttonIn(screen, "old", "Yes").getAttribute("aria-pressed")).toBe("false");
    expect(buttonIn(screen, "old", "Yes").disabled).toBe(true);
  });

  it("stacks options whose labels would overflow a narrow column", async () => {
    setupConfirm();
    const LONG = "Widen the rollout to the whole staging fleet in the first ten minutes";
    await using screen = await render(
      <div style={{ width: 280 }}>
        <ChatMarkdown
          cwd={undefined}
          text={[
            BODY,
            "",
            "**Needs your call — 1. Pick any: How should it roll out?**",
            `- ${LONG} (my pick)`,
            "- Run `pnpm build` first and then every other step by hand",
            "- Wait",
          ].join("\n")}
          threadRef={confirmThread}
          confirmBlock="answerable"
        />
      </div>,
    );
    const block = screen.getByRole("group", { name: "Questions from the agent" }).element();
    const buttons = [...block.querySelectorAll("button")];
    expect(buttons).toHaveLength(3);
    const limit = block.getBoundingClientRect().right;
    for (const button of buttons) {
      expect(button.getBoundingClientRect().right).toBeLessThanOrEqual(limit);
      expect(button.scrollWidth).toBeLessThanOrEqual(button.clientWidth);
    }
    await userEvent.click(screen.getByRole("button", { name: /Widen the rollout/ }));
    await userEvent.click(screen.getByRole("button", { name: /Run pnpm build first/ }));
    expect(draftPrompt()).toBe(
      `1. ${LONG}, Run \`pnpm build\` first and then every other step by hand`,
    );
  });

  it("shows the number-key hints only while the block has focus", async () => {
    setupConfirm();
    await using screen = await renderConfirm(MESSAGE);
    const hints = screen.getByText("Question", { exact: true }).element().parentElement!;
    expect(getComputedStyle(hints).opacity).toBe("0");
    expect(getComputedStyle(hints).transitionDuration).toBe("0.15s");

    await act(async () => rowOf(screen, 1).focus());
    await vi.waitFor(() => expect(getComputedStyle(hints).opacity).toBe("1"));
    const keys = () => [...hints.querySelectorAll("kbd")].map((key) => key.textContent);
    expect(keys()).toEqual(["1", "2", "↑", "↓"]);
    await userEvent.keyboard("{ArrowDown}{ArrowDown}");
    await vi.waitFor(() => expect(keys()).toEqual(["1", "2", "3", "↑", "↓"]));

    await act(async () => rowOf(screen, 3).blur());
    await vi.waitFor(() => expect(getComputedStyle(hints).opacity).toBe("0"));
  });

  it("shows disabled answers and leaves the draft alone when the viewer cannot answer", async () => {
    setupConfirm();
    useComposerDraftStore.getState().setPrompt(confirmThread, "Mine");
    await using screen = await renderConfirm(MESSAGE, { confirmBlock: "readonly" });
    await expect
      .element(screen.getByRole("group", { name: "Questions from the agent" }))
      .toBeVisible();
    for (const name of ["Yes", "No", "Staging", "Typecheck"]) {
      await expect.element(screen.getByRole("button", { name, exact: true })).toBeDisabled();
    }
    const row = rowOf(screen, 1);
    expect(row.hasAttribute("tabindex")).toBe(false);
    await pressKeyOn(row, { key: "1" });
    await pressKeyOn(row, { key: "ArrowDown" });
    expect(draftPrompt()).toBe("Mine");
    await expect
      .element(screen.getByRole("button", { name: "Yes" }))
      .toHaveAttribute("aria-pressed", "false");
    expect(screen.container.textContent).not.toContain("answered");
  });

  it("settles on the read-only block when there is no thread to write the reply to", async () => {
    setupConfirm();
    await using screen = await renderConfirm(MESSAGE, { threadRef: undefined });
    await expect.element(screen.getByRole("button", { name: "Yes" })).toBeDisabled();
    expect(rowOf(screen, 1).hasAttribute("tabindex")).toBe(false);
    expect(screen.container.textContent).not.toContain("answered");
  });

  it("renders the whole text as ordinary markdown while streaming and the block once it ends", async () => {
    setupConfirm();
    await using screen = await renderConfirm(MESSAGE, { isStreaming: true });
    expect(screen.container.querySelector("[data-confirm-row]")).toBeNull();
    expect(screen.container.querySelector("strong")?.textContent).toBe(
      "Just confirm — 1. Push the branch and open a draft PR?",
    );
    await screen.rerender(
      <ChatMarkdown
        cwd={undefined}
        text={MESSAGE}
        threadRef={confirmThread}
        confirmBlock="answerable"
        isStreaming={false}
      />,
    );
    await expect
      .element(screen.getByRole("group", { name: "Questions from the agent" }))
      .toBeVisible();
    expect(screen.container.querySelector("strong")).toBeNull();
  });

  it("renders no block without the opt-in prop", async () => {
    setupConfirm();
    await using screen = await render(
      <ChatMarkdown
        cwd={undefined}
        text={MESSAGE}
        threadRef={confirmThread}
        className="user-message-markdown"
      />,
    );
    expect(screen.container.querySelector("[data-confirm-row]")).toBeNull();
    expect(screen.container.querySelector("strong")?.textContent).toBe(
      "Just confirm — 1. Push the branch and open a draft PR?",
    );
  });

  it("shows open-only questions without answers, count or hints and never writes the draft", async () => {
    setupConfirm();
    useComposerDraftStore.getState().setPrompt(confirmThread, "Mine");
    await using screen = await renderConfirm(OPEN_ONLY);
    await expect.element(screen.getByText("Anything else I should know?")).toBeVisible();
    expect(screen.container.querySelectorAll("button")).toHaveLength(0);
    expect(screen.container.querySelectorAll("kbd")).toHaveLength(0);
    expect(screen.container.textContent).not.toContain("answered");
    const row = rowOf(screen, 1);
    expect(row.hasAttribute("tabindex")).toBe(false);
    await pressKeyOn(row, { key: "1" });
    expect(draftPrompt()).toBe("Mine");
  });

  it("renders a sent reply as an ordered list that keeps the written numbers", async () => {
    setupConfirm();
    await using screen = await render(
      <ChatMarkdown
        cwd={undefined}
        text={"1. yes\n3. Typecheck, Unit tests"}
        className="user-message-markdown"
        lineBreaks
        parseRawHtml={false}
        extensions={USER_MESSAGE}
      />,
    );
    const items = [...screen.container.querySelectorAll("ol > li")];
    expect(items.map((item) => item.textContent?.trim())).toEqual(["yes", "Typecheck, Unit tests"]);
    expect(items.map((item) => item.getAttribute("value"))).toEqual([null, "3"]);
    expect(getComputedStyle(items[0]!.parentElement!).listStyleType).toBe("decimal");
  });
});
