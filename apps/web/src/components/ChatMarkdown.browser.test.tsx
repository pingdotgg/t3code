import { MISSING_FILE_ACCESS_MESSAGE } from "@t3tools/client-runtime/state/assets";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { type ReactElement } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { commands, page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import "../index.css";

import { filesystemEnvironment } from "../state/filesystem";
<<<<<<< HEAD
import { environmentThreadDetails } from "../state/threads";
import { useConfirmBlockMode } from "./chat/confirmBlock/useConfirmBlockMode";
import { useRightPanelStore } from "../rightPanelStore";
import { useComposerDraftStore } from "../composerDraftStore";
=======
>>>>>>> 163c174803
import {
  hostRightPanel,
  selectActiveRightPanelSurface,
  useRightPanelStore,
} from "../rightPanelStore";
import type { MarkdownExtensions } from "../markdown/wordsHast";
import { setMarkdownTaskChecked } from "@t3tools/shared/markdownTaskEdits";
import { HostImageUrlContext } from "./chat/hostImageUrl";
import { getSyntaxHighlighterPromise } from "~/lib/syntaxHighlighting";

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

import ChatMarkdown from "./ChatMarkdown";
import {
  chatMarkdownClipboardPayload,
  serializeRenderedMarkdownFragment,
} from "../markdown-clipboard";
import { AudioPreview } from "./files/AudioPreview";

it("keeps compact audio playback loaded across signed URL renewals", async () => {
  const original =
    "data:audio/wav;base64,UklGRiUAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQEAAACA";
  const renewed = `${original}#renewed`;
  const preview = (src: string, revision = "clip-v1") => (
    <AudioPreview compact name="clip.wav" src={src} revision={revision} />
  );
  await using screen = await render(preview(original));
  const audio = screen.container.querySelector("audio")!;
  await act(() => {
    audio.dispatchEvent(new Event("loadedmetadata"));
    audio.dispatchEvent(new Event("play"));
  });
  await screen.rerender(preview(renewed));
  expect(screen.container.querySelector("audio")).toBe(audio);
  expect(audio.getAttribute("src")).toBe(original);
  await expect.element(screen.getByRole("button", { name: "Pause clip.wav" })).toBeEnabled();
  await screen.rerender(preview(renewed, "clip-v2"));
  expect(screen.container.querySelector("audio")).not.toBe(audio);
  expect(screen.container.querySelector("audio")?.getAttribute("src")).toBe(renewed);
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

it("loads the <picture> source for the current theme through the image route", async () => {
  setup();
  const pixel =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
  const hostImageUrl = (path: string) => `${pixel}#${path}`;
  await using screen = await render(
    <HostImageUrlContext value={hostImageUrl}>
      <ChatMarkdown
        cwd={undefined}
        text={
          '<picture><source media="(prefers-color-scheme: dark)" srcset="/work/dark.png"><img src="/work/light.png" alt="Shot"></picture>'
        }
      />
    </HostImageUrlContext>,
  );
  await expect
    .element(screen.getByAltText("Shot"))
    .toHaveAttribute("src", `${pixel}#/work/light.png`);

  await act(() => {
    appearance.value = "dark";
    for (const listener of appearance.listeners) listener();
  });
  await expect
    .element(screen.getByAltText("Shot"))
    .toHaveAttribute("src", `${pixel}#/work/dark.png`);
});

it("sizes a raw HTML image by width and height written with px units", async () => {
  setup();
  const largeImage = `data:image/svg+xml,${encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"/>',
  )}`;
  await using screen = await render(
    <HostImageUrlContext value={() => largeImage}>
      <ChatMarkdown
        cwd={undefined}
        parseRawHtml
        text={
          '### PR Review in progress <img src="/work/spinner.gif" alt="spinner" width="14px" height="7px" />'
        }
      />
    </HostImageUrlContext>,
  );
  const image = screen.getByAltText("spinner");
  await expect.element(image).toHaveAttribute("src", largeImage);
  const element = image.element() as HTMLImageElement;
  await element.decode();
  const { width, height } = element.getBoundingClientRect();
  expect({ width, height }).toEqual({ width: 14, height: 7 });
});

it("fades a streaming reply's blocks in once, not again when it remounts", async () => {
  setup();
  const isFading = (element: Element) =>
    element.getAnimations().some((animation) => animation instanceof CSSTransition);
  const message = (
    <ChatMarkdown
      cwd="/tmp/project"
      text={"Finished block\n\nStill growing"}
      isStreaming
      streamingId="remounted-reply"
    />
  );
  {
    await using first = await render(
      <ChatMarkdown
        cwd="/tmp/project"
        text={"Finished block\n\n"}
        isStreaming
        streamingId="remounted-reply"
      />,
    );
    await vi.waitFor(() =>
      expect(isFading(first.getByText("Finished block").element())).toBe(true),
    );
    await first.rerender(message);
    await vi.waitFor(() => expect(isFading(first.getByText("Still growing").element())).toBe(true));
  }
  await using screen = await render(message);
  await expect
    .element(screen.getByText("Still growing"))
    .toHaveStyle({ opacity: "1", transitionDuration: "0s" });
  expect(parsedSources.filter((source) => source.includes("Finished block"))).toHaveLength(1);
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

describe("ChatMarkdown favicon privacy", () => {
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
    await act(async () => screen.container.querySelector("a")!.click());

    await vi.waitFor(() =>
      expect(openFile).toHaveBeenCalledExactlyOnceWith(
        scratchThread,
        "/repo-a/packages/state/filesystem.ts",
        undefined,
      ),
    );
  });

  it.each([
    ["its own panel", "thread-own-panel", false],
    ["its parent's panel from a side chat", "thread-side-chat", true],
  ])(
    "keeps a file opened elsewhere in %s when an earlier link lookup finishes",
    async (_, threadId, sideChat) => {
      setup();
      const host = { environmentId: threadRef.environmentId, threadId: ThreadId.make(threadId) };
      const linkRef = sideChat ? { ...host, threadId: ThreadId.make(`${threadId}-guest`) } : host;
      using _hosted = { [Symbol.dispose]: sideChat ? hostRightPanel(linkRef, host) : () => {} };
      const result = AsyncResult.success({
        entries: [{ path: "notes/cited-note.txt", kind: "file" }],
        truncated: false,
      });
      const { promise: pending, resolve: resolvePending } = Promise.withResolvers<typeof result>();
      workspaceSearch.mockReturnValueOnce(pending);
      await using screen = await renderText("[Cited](cited-note.txt)", {
        cwd: "/repo",
        threadRef: linkRef,
      });
      await act(async () => screen.container.querySelector("a")!.click());
      expect(workspaceSearch).toHaveBeenCalledOnce();

      useRightPanelStore.getState().openFile(host, "picker-note.txt");
      await act(async () => resolvePending(result));

      expect(
        selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, host),
      ).toMatchObject({ kind: "file", relativePath: "picker-note.txt" });
    },
  );

  it.each([
    ["open a link in another panel", "separate-panels"],
    ["unhost the side chat", "unhosted-side-chat"],
  ] as const)("keeps a citation in its original panel scope if you %s", async (action, scope) => {
    setup();
    const host = { ...threadRef, threadId: ThreadId.make(`${scope}-host`) };
    const guest = { ...threadRef, threadId: ThreadId.make(`${scope}-guest`) };
    const other = { ...threadRef, threadId: ThreadId.make(`${scope}-other`) };
    const unhost = hostRightPanel(guest, host);
    using _hosted = { [Symbol.dispose]: unhost };
    const result = AsyncResult.success({
      entries: [{ path: "notes/cited-note.txt", kind: "file" }],
      truncated: false,
    });
    const { promise: pending, resolve: resolvePending } = Promise.withResolvers<typeof result>();
    workspaceSearch.mockReturnValueOnce(pending);
    await using screen = await render(
      <>
        <ChatMarkdown cwd="/repo" threadRef={guest} text="[Cited](cited-note.txt)" />
        <ChatMarkdown cwd="/repo" threadRef={other} text="[Other](/elsewhere/other.md)" />
      </>,
    );
    const [cited, otherLink] = screen.container.querySelectorAll("a");
    await act(async () => cited!.click());
    expect(workspaceSearch).toHaveBeenCalledOnce();
    if (action === "open a link in another panel") {
      await act(async () => otherLink!.click());
    } else {
      unhost();
    }
    await act(async () => resolvePending(result));

    const { byThreadKey } = useRightPanelStore.getState();
    expect(selectActiveRightPanelSurface(byThreadKey, guest)).toBeNull();
    if (action === "unhost the side chat") {
      expect(selectActiveRightPanelSurface(byThreadKey, host)).toBeNull();
    } else {
      expect(selectActiveRightPanelSurface(byThreadKey, host)).toMatchObject({
        kind: "file",
        relativePath: "notes/cited-note.txt",
      });
      expect(selectActiveRightPanelSurface(byThreadKey, other)).toMatchObject({
        kind: "file",
        relativePath: "/elsewhere/other.md",
      });
    }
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
  it("copies a fully selected callout as alert Markdown and a partial one as text", async () => {
    setup();
    await using screen = await renderText("> [!WARNING]\n> Back up first.");
    const [label, body] = screen.container.querySelectorAll('[role="note"] > p');
    const select = (startNode: Node, endNode: Node, endOffset: number) => {
      const range = document.createRange();
      range.setStart(startNode, 0);
      range.setEnd(endNode, endOffset);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      return chatMarkdownClipboardPayload(selection)?.text;
    };
    const labelText = label!.lastChild!;
    const bodyText = body!.firstChild!;

    expect(select(labelText, bodyText, bodyText.textContent!.length)).toBe(
      "> [!WARNING]\n> Back up first.",
    );
    expect(select(labelText, bodyText, "Back up".length)).toBe("Warning\n\nBack up");
  });

  it.each([
    { text: "   Plan\nnext" },
    { text: "Plan\n            Deep\n                        Deeper" },
    { text: "Plan\n\tTabbed\n \t Mixed" },
    { text: "- item\n    more\n      deeper\n- next" },
    { text: "Plan\n   Step one\n        Detail a", from: "Step one" },
  ])(
    "copies and selects user lines the same whether their typed indentation shows: $text",
    async (copy) => {
      setup();
      const copied = async (extensions: MarkdownExtensions) => {
        await using screen = await renderText(copy.text, {
          className: "user-message-markdown",
          lineBreaks: true,
          parseRawHtml: false,
          extensions,
        });
        const range = document.createRange();
        range.selectNodeContents(screen.container);
        if (copy.from) {
          const walker = document.createTreeWalker(screen.container, NodeFilter.SHOW_TEXT);
          let line = walker.nextNode();
          while (line && !line.textContent!.includes(copy.from)) line = walker.nextNode();
          // Start mid-line, three characters into the line's text.
          range.setStart(line!, line!.textContent!.indexOf(copy.from) + 3);
        }
        const selection = window.getSelection()!;
        selection.removeAllRanges();
        selection.addRange(range);
        // A drag or anything else that reads the selection gets its text, not the copy payload.
        return { payload: chatMarkdownClipboardPayload(selection), selected: selection.toString() };
      };
      const shown = await copied({ userMessage: true, leadingWhitespace: true });
      // The user pipeline as it was before typed indentation was shown.
      expect(shown).toEqual(await copied({ userMessage: true }));
    },
  );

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

describe("ChatMarkdown host media", () => {
  it("explains a host video the connection cannot read instead of offering a retry", async () => {
    setup();
    await using screen = await renderText("![Demo](/tmp/demo.mp4)", {
      threadRef: {
        environmentId: EnvironmentId.make(deniedEnvironmentId),
        threadId: ThreadId.make("thread"),
      },
    });
    await vi.waitFor(() =>
      expect(screen.container.textContent).toContain(MISSING_FILE_ACCESS_MESSAGE),
    );
    expect(screen.container.textContent).not.toContain("Retry video");
  });
});

<<<<<<< HEAD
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
        extraRemarkPlugins={SOURCE_NUMBER_PLUGINS}
      />,
    );
    const items = [...screen.container.querySelectorAll("ol > li")];
    expect(items.map((item) => item.textContent?.trim())).toEqual(["yes", "Typecheck, Unit tests"]);
    expect(items.map((item) => item.getAttribute("value"))).toEqual([null, "3"]);
    expect(getComputedStyle(items[0]!.parentElement!).listStyleType).toBe("decimal");
=======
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
>>>>>>> 163c174803
  });
});
