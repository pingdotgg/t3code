import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  type EditorId,
  ThreadId,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { act, render } from "../../test/render";
import ChatMarkdown from "../components/ChatMarkdown";
import { collectThreadFindRanges } from "../components/chat/threadFindHighlights";
import { dismissContextMenu } from "../contextMenuFallback";
import { __setClientSettingsForTests, persistClientSettingsPatch } from "../hooks/useSettings";
import {
  captureAssistantTextSelection,
  resolveAssistantCitationRange,
} from "../lib/assistantTextSelection";
import { chatMarkdownClipboardPayload } from "../markdown-clipboard";
import { FileLinkPathLabel } from "./FileLinkPathPrefix";

const SERVER_HOME_ENVIRONMENT = vi.hoisted(() => "server-home");

// One environment reports a home folder that its thread's cwd does not reveal.
vi.mock(import("../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const config = Atom.make({
    availableEditors: [] as readonly EditorId[],
    environment: { platform: { os: "linux" }, capabilities: {} },
    homeDirectory: "/srv/me",
  });
  const configValueAtom = actual.serverEnvironment.configValueAtom;
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: ((environmentId: EnvironmentId | null) =>
        environmentId === SERVER_HOME_ENVIRONMENT
          ? config
          : configValueAtom(environmentId)) as never,
    },
  };
});

const TEXT = [
  "See [glossary](docs/review-pipeline/glossary.md#L12), [web](src/web/index.ts), [server](src/server/index.ts), [readme](README.md) and [hosts](/etc/hosts).",
  "The review is done.",
].join("\n\n");

function withDefaultSettings(): Disposable {
  dismissContextMenu(false);
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  return {
    [Symbol.dispose]: () => {
      dismissContextMenu(false);
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    },
  };
}

function chipPrefixes(container: HTMLElement) {
  return [...container.querySelectorAll(".chat-markdown-file-link")].map((chip) => [
    chip.querySelector("[data-file-link-prefix]")?.textContent ?? null,
    chip.textContent,
  ]);
}

it("draws the chosen folders before file names, where thread find skips them", async () => {
  using _settings = withDefaultSettings();
  await using screen = await render(
    <div data-timeline-row-id="row" data-thread-find-text="true">
      <ChatMarkdown cwd="/home/me/project" text={TEXT} />
    </div>,
  );
  const labels = [
    "glossary.md · L12",
    "index.ts · src/web",
    "index.ts · src/server",
    "README.md",
    "hosts",
  ];
  expect(chipPrefixes(screen.container)).toEqual([
    ["review-pipeline/", `review-pipeline/${labels[0]}`],
    [null, labels[1]],
    [null, labels[2]],
    [null, labels[3]],
    ["/etc/", `/etc/${labels[4]}`],
  ]);
  await expect
    .element(
      screen.getByRole("button", { name: "File options for review-pipeline/glossary.md · L12" }),
    )
    .toBeVisible();
  const reviews = collectThreadFindRanges(screen.container, "review");
  expect(reviews).toHaveLength(1);
  expect(
    reviews[0]!.range.startContainer.parentElement?.closest(".chat-markdown-file-link"),
  ).toBeNull();

  const paragraph = screen.container.querySelector("p")!;
  const see = paragraph.firstChild!;
  const range = document.createRange();
  range.setStart(see, 0);
  range.setEnd(see, 3);
  const word = range.getBoundingClientRect();
  const box = paragraph.getBoundingClientRect();
  await userEvent.tripleClick(paragraph, {
    position: { x: word.left - box.left + 4, y: word.top - box.top + word.height / 2 },
  });
  expect(window.getSelection()?.toString().trim()).toBe(paragraph.textContent?.trim());

  await act(() => persistClientSettingsPatch({ fileLinkPathDepth: 1 }, async () => {}));

  expect(chipPrefixes(screen.container)).toEqual(labels.map((label) => [null, label]));
});

it("draws ~/ at the home folder the thread's server reports", async () => {
  using _settings = withDefaultSettings();
  const text = "See [a](/srv/me/notes/a.md) and [b](/srv/other/notes/b.md).";
  await using screen = await render(
    <>
      <ChatMarkdown
        cwd="/srv/me/project"
        threadRef={{
          environmentId: EnvironmentId.make(SERVER_HOME_ENVIRONMENT),
          threadId: ThreadId.make("thread"),
        }}
        text={text}
      />
      <ChatMarkdown cwd="/srv/me/project" text={text} />
    </>,
  );
  expect(chipPrefixes(screen.container)).toEqual([
    ["~/notes/", "~/notes/a.md"],
    ["notes/", "notes/b.md"],
    ["notes/", "notes/a.md"],
    ["notes/", "notes/b.md"],
  ]);
});

const PREFIX = "review-pipeline/";
const LABEL = "glossary.md · L12";
const PROSE = "See [glossary.md](docs/review-pipeline/glossary.md#L12) and more prose.";
const PROSE_TEXT = `See ${PREFIX}${LABEL} and more prose.`;

function textNodes(root: Node): Text[] {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);
  return nodes;
}

function textRect(root: Node, text: string, from = 0, to = text.length): DOMRect {
  const node = textNodes(root).find((candidate) => candidate.data.includes(text))!;
  const start = node.data.indexOf(text);
  const range = document.createRange();
  range.setStart(node, start + from);
  range.setEnd(node, start + to);
  return range.getBoundingClientRect();
}

// A point at the left of a box, or `fromRight` pixels from its right, halfway down.
function middleLeft(box: DOMRect, fromRight?: number) {
  const x = fromRight === undefined ? box.left + 1 : box.right + fromRight;
  return { x, y: box.top + box.height / 2 };
}

// Where the prose and the chip of a rendered PROSE paragraph sit on the page.
function proseLayout(section: HTMLElement) {
  const paragraph = section.querySelector("p")!;
  const chip = paragraph.querySelector<HTMLElement>(".chat-markdown-file-link")!;
  const label = textRect(chip, LABEL);
  const prefixLeft = chip.querySelector("[data-file-link-prefix]")!.getBoundingClientRect().left;
  const y = label.top + label.height / 2;
  return {
    paragraph,
    chip,
    y,
    seeStart: middleLeft(textRect(paragraph, "See ")),
    andEnd: middleLeft(textRect(paragraph, " and more", 0, 4), -1),
    // A point a fraction of the way across the folders drawn before the name.
    prefixAt: (fraction: number) => ({ x: prefixLeft + fraction * (label.left - prefixLeft), y }),
  };
}

type Point = { x: number; y: number };

// Chromium floors its saved drag-start point to integer pixels while hit-testing the raw
// mousedown point; a fractional start across a glyph midpoint makes Blink collapse every move
// to a caret instead of extending a range.
const pixel = (point: Point): Point => ({ x: Math.round(point.x), y: Math.round(point.y) });

// Drags the mouse through the points and returns the selected text after each move.
async function drag(points: readonly Point[], options: { alt?: boolean } = {}) {
  const seen: string[] = [];
  dismissContextMenu(false);
  window.focus();
  window.getSelection()?.removeAllRanges();
  const press = options.alt ? "{Alt>}[MouseLeft>]" : "[MouseLeft>]";
  const release = options.alt ? "[/MouseLeft]{/Alt}" : "[/MouseLeft]";
  await userEvent.pointer([{ coords: pixel(points[0]!) }, { keys: press }]);
  try {
    for (const point of points.slice(1)) {
      await userEvent.pointer({ coords: pixel(point) });
      seen.push(window.getSelection()?.toString() ?? "");
    }
  } finally {
    await userEvent.pointer({ keys: release });
    dismissContextMenu(false);
  }
  return seen;
}

async function clickAt(point: Point, clicks: 2 | 3) {
  dismissContextMenu(false);
  const box = document.body.getBoundingClientRect();
  const options = {
    position: { x: Math.round(point.x - box.left), y: Math.round(point.y - box.top) },
    force: true,
  };
  try {
    await (clicks === 2
      ? userEvent.dblClick(document.body, options)
      : userEvent.tripleClick(document.body, options));
  } finally {
    dismissContextMenu(false);
  }
}

const selected = () => window.getSelection()?.toString() ?? "";

// Widens the page for the test, back to phone width after it.
async function desktopViewport(): Promise<AsyncDisposable> {
  const { innerWidth, innerHeight } = window;
  await page.viewport(1000, 800);
  await vi.waitFor(() => expect(window.innerWidth).toBe(1000));
  return {
    async [Symbol.asyncDispose]() {
      await page.viewport(innerWidth, innerHeight);
      await vi.waitFor(() => expect(window.innerWidth).toBe(innerWidth));
    },
  };
}

async function renderProse() {
  return render(
    <div data-timeline-row-id="row" data-thread-find-text="true" style={{ width: 640 }}>
      <div data-assistant-citation-viewport="">
        <div data-testid="link-chip" data-assistant-citation-source="message">
          <ChatMarkdown
            cwd="/home/me/project"
            threadRef={{ environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("t") }}
            text={`${PROSE}\n\nThe review is done.`}
          />
        </div>
      </div>
      <div data-testid="button-chip">
        <ChatMarkdown cwd="/home/me/project" text={PROSE} />
      </div>
    </div>,
  );
}

it("selects the folders before a file name with the mouse, in reading order", async () => {
  using _settings = withDefaultSettings();
  await using _viewport = await desktopViewport();
  await using screen = await renderProse();
  const link = proseLayout(screen.getByTestId("link-chip").element() as HTMLElement);
  const button = proseLayout(screen.getByTestId("button-chip").element() as HTMLElement);
  expect(link.chip.tagName).toBe("A");
  expect(button.chip.tagName).toBe("BUTTON");

  for (const { chip, seeStart, andEnd, prefixAt } of [link, button]) {
    // Left to right from the prose into the folders, then on across the name.
    const intoPrefix = (await drag([seeStart, prefixAt(0.6)])).at(-1)!;
    expect(intoPrefix, chip.tagName).toMatch(/^See review-pi/);
    expect(PREFIX.startsWith(intoPrefix.slice(4)), intoPrefix).toBe(true);
    expect((await drag([seeStart, prefixAt(0.6), andEnd])).at(-1), chip.tagName).toBe(
      `See ${PREFIX}${LABEL} and`,
    );

    // Right to left from the prose after the chip, back across the name into the folders.
    const label = textRect(chip, LABEL);
    const steps = [
      andEnd,
      { x: label.right + 2, y: andEnd.y },
      { x: label.right - 2, y: andEnd.y },
      { x: (label.left + label.right) / 2, y: andEnd.y },
      { x: label.left + 2, y: andEnd.y },
      { x: label.left - 2, y: andEnd.y },
      prefixAt(0.4),
    ];
    const seen = await drag(steps);
    for (const [index, text] of seen.entries()) {
      expect(text.length, `${chip.tagName} step ${index}: ${JSON.stringify(seen)}`).toBeGreaterThan(
        0,
      );
      if (index > 0) expect(text.endsWith(seen[index - 1]!), JSON.stringify(seen)).toBe(true);
    }
    const last = seen.at(-1)!;
    expect(last, chip.tagName).toMatch(/^[a-z-]+\/glossary\.md · L12 and$/);
    expect(PREFIX.endsWith(last.slice(0, -`${LABEL} and`.length)), last).toBe(true);
  }

  // Across the folders inside the chip: a plain drag on the button, an Alt drag on the link.
  const inButton = (await drag([button.prefixAt(0.05), button.prefixAt(0.95)])).at(-1)!;
  expect(inButton.length).toBeGreaterThan(8);
  expect(PREFIX.includes(inButton), inButton).toBe(true);
  const inLink = (await drag([link.prefixAt(0.05), link.prefixAt(0.95)], { alt: true })).at(-1)!;
  expect(inLink.length).toBeGreaterThan(8);
  expect(PREFIX.includes(inLink), inLink).toBe(true);

  for (const { chip, prefixAt } of [button, link]) {
    await clickAt(prefixAt(0.2), 2);
    expect(selected(), chip.tagName).toBe("review");
  }

  for (const { paragraph, seeStart } of [link, button]) {
    expect(paragraph.textContent).toBe(PROSE_TEXT);
    await clickAt(seeStart, 3);
    expect(selected().trim()).toBe(PROSE_TEXT);
  }
});

it("copies, cites and finds file links whose folders are selectable text", async () => {
  using _settings = withDefaultSettings();
  await using _viewport = await desktopViewport();
  await using screen = await renderProse();
  const link = proseLayout(screen.getByTestId("link-chip").element() as HTMLElement);
  const button = proseLayout(screen.getByTestId("button-chip").element() as HTMLElement);

  await expect.element(screen.getByRole("link", { name: `${PREFIX}${LABEL}` })).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: `File options for ${PREFIX}${LABEL}` }))
    .toBeVisible();
  const reviews = collectThreadFindRanges(screen.container, "review");
  expect(reviews).toHaveLength(1);
  expect(
    reviews[0]!.range.startContainer.parentElement?.closest(".chat-markdown-file-link"),
  ).toBeNull();
  expect(collectThreadFindRanges(screen.container, "glossary.md")).toHaveLength(2);
  expect(collectThreadFindRanges(screen.container, "See glossary.md")).toHaveLength(2);

  // A whole chip copies as the Markdown it came from.
  const selection = window.getSelection()!;
  selection.selectAllChildren(link.paragraph);
  expect(chatMarkdownClipboardPayload(selection)?.text).toBe(PROSE);
  // Part of the folders and name copies as the text shown.
  await drag([button.prefixAt(0.5), { x: textRect(button.chip, LABEL, 0, 3).right, y: button.y }]);
  expect(selected()).toMatch(/^[a-z-]*\/glo$/);
  expect(chatMarkdownClipboardPayload(selection)?.text).toBe(selected());

  // A quote that starts inside the folders resolves to the same text.
  await drag([link.andEnd, link.prefixAt(0.5)]);
  const viewport = screen.container.querySelector<HTMLElement>(
    "[data-assistant-citation-viewport]",
  )!;
  const captured = captureAssistantTextSelection(viewport, selection);
  expect(captured?.selector.text).toBe(selected());
  expect(resolveAssistantCitationRange(captured!.source, captured!.selector)?.toString()).toBe(
    selected(),
  );
});

it("keeps a narrow chip's file name in view and its cut folders selectable", async () => {
  using _settings = withDefaultSettings();
  await using screen = await render(
    <div style={{ width: 185 }}>
      <ChatMarkdown cwd="/home/me/project" text={PROSE} />
    </div>,
  );
  await vi.waitFor(() => expect(screen.container.querySelector("[data-clipped]")).not.toBeNull());
  const { chip, seeStart } = proseLayout(screen.container);
  const label = textRect(chip, LABEL);
  const y = label.top + label.height / 2;
  const lines = document.createRange();
  lines.selectNodeContents(screen.container.querySelector("p")!);
  const lastLine = [...lines.getClientRects()].at(-1)!;
  const proseEnd = { x: lastLine.right - 2, y: lastLine.top + lastLine.height / 2 };

  // Up from the next line, right to left across the name, into the folders' last slash.
  const slashBox = textRect(chip, PREFIX, PREFIX.length - 1, PREFIX.length);
  const slash = { x: slashBox.left + 1, y };
  const steps = [
    proseEnd,
    { x: label.right + 4, y },
    { x: label.right - 2, y },
    { x: (label.left + label.right) / 2, y },
    { x: label.left + 2, y },
    slash,
  ];
  const seen = await drag(steps);
  for (const [index, text] of seen.entries()) {
    if (index > 0) expect(text.endsWith(seen[index - 1]!), JSON.stringify(seen)).toBe(true);
  }
  const last = seen.at(-1)!;
  expect(last).toMatch(/\/glossary\.md · L12 and more prose\.?$/);
  expect(PREFIX.endsWith(last.slice(0, last.indexOf(LABEL))), last).toBe(true);
  // Down from the line before, left to right to the same slash.
  const down = (await drag([seeStart, slash])).at(-1)!;
  expect(down).toMatch(/^See review-pipeline/);
  expect(PREFIX.startsWith(down.slice(4)), down).toBe(true);

  // The name shows whole; the folders' start lies beyond the chip's left edge, behind an ellipsis.
  const box = chip.getBoundingClientRect();
  expect(label.left).toBeGreaterThan(box.left);
  expect(label.right).toBeLessThanOrEqual(box.right + 0.5);
  expect(textRect(chip, PREFIX, 0, 1).left).toBeLessThan(box.left);
  const clipped = chip.querySelector("[data-clipped]");
  expect(clipped && getComputedStyle(clipped, "::before").content).toBe('"…"');

  // Copying a narrow clipped chip does not leak inline clip-path or translate styles into HTML.
  const selection = window.getSelection()!;
  selection.selectAllChildren(screen.container.querySelector("p")!);
  const copiedHtml = chatMarkdownClipboardPayload(selection)?.html ?? "";
  const parsed = new DOMParser().parseFromString(copiedHtml, "text/html");
  for (const element of parsed.querySelectorAll<HTMLElement>("[style]")) {
    expect(element.style.clipPath).toBe("");
    expect(element.style.translate).toBe("");
  }
});

it("clips overflowing RTL folder names tightly and keeps RTL names after their prefix", async () => {
  await using screen = await render(
    <div>
      <div style={{ width: 120 }} data-testid="rtl-narrow">
        <p>
          <FileLinkPathLabel prefix="תיקייה-ארוכה-מאוד/" label="קובץ.md" />
        </p>
      </div>
      <div style={{ width: 300 }} data-testid="arabic-digits">
        <p>
          <FileLinkPathLabel prefix="مجلد/" label="123.md" />
        </p>
      </div>
    </div>,
  );
  const narrow = screen.getByTestId("rtl-narrow").element() as HTMLElement;
  const clipped = narrow.querySelector<HTMLElement>("[data-clipped]");
  expect(clipped).not.toBeNull();
  const gap = Number.parseFloat(clipped!.style.getPropertyValue("--file-link-cut-gap"));
  expect(gap).toBeGreaterThanOrEqual(0);
  expect(gap).toBeLessThan(20);
  const narrowBox = clipped!.getBoundingClientRect();
  const rtlLabel = textRect(narrow, "קובץ.md");
  const rtlPrefix = narrow.querySelector("[data-file-link-prefix]")!.getBoundingClientRect();
  expect(rtlPrefix.left).toBeLessThan(rtlLabel.left);
  expect(rtlLabel.left).toBeGreaterThanOrEqual(narrowBox.left);
  expect(rtlLabel.right).toBeLessThanOrEqual(narrowBox.right + 0.5);

  const arabic = screen.getByTestId("arabic-digits").element() as HTMLElement;
  const arabicPrefix = arabic.querySelector("[data-file-link-prefix]")!.getBoundingClientRect();
  const digitLabel = textRect(arabic, "123.md");
  expect(arabicPrefix.right).toBeLessThanOrEqual(digitLabel.left + 0.5);
});

it("draws folders and names left to right, whatever their first character", async () => {
  const paths = [
    ["/etc/", "hosts"],
    ["~/notes/", "a.md"],
    ["C:/foo/", "bar.ts"],
  ] as const;
  await using screen = await render(
    <div style={{ width: 300 }}>
      {paths.map(([prefix, label]) => (
        <p key={label}>
          <FileLinkPathLabel prefix={prefix} label={label} />
        </p>
      ))}
    </div>,
  );
  for (const [index, paragraph] of [...screen.container.querySelectorAll("p")].entries()) {
    const [prefix, label] = paths[index]!;
    expect(paragraph.textContent).toBe(`${prefix}${label}`);
    const lefts = textNodes(paragraph).flatMap((node) =>
      [...node.data].map((_, offset) => {
        const range = document.createRange();
        range.setStart(node, offset);
        range.setEnd(node, offset + 1);
        return range.getBoundingClientRect().left;
      }),
    );
    for (let offset = 1; offset < lefts.length; offset++) {
      expect(lefts[offset], `${prefix}${label} at ${offset}`).toBeGreaterThan(lefts[offset - 1]!);
    }
    expect(paragraph.querySelector("[data-clipped]")).toBeNull();
  }
});
