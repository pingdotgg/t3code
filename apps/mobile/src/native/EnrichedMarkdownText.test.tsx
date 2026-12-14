import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import type { MarkdownImageRequest, NativeMarkdownTextStyle } from "./SelectableMarkdownText.types";

vi.mock("../lib/useUiTranslation", async () => {
  const { translateUi } = await import("@t3tools/shared/uiLocale");
  return { useUiTranslation: () => translateUi.bind(null, "en") };
});

type TaskListPressHandler = (event: {
  readonly index: number;
  readonly checked: boolean;
  readonly text: string;
}) => void;

const harness = vi.hoisted(() => ({
  segments: [] as Array<{
    readonly markdown: string;
    readonly onTaskListItemPress: TaskListPressHandler | undefined;
  }>,
}));

vi.mock("react-native-enriched-markdown", () => ({
  EnrichedMarkdownText: (props: {
    readonly markdown: string;
    readonly onTaskListItemPress?: TaskListPressHandler;
  }) => {
    harness.segments.push({
      markdown: props.markdown,
      onTaskListItemPress: props.onTaskListItemPress,
    });
    return <div data-enriched="" data-markdown={props.markdown} />;
  },
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  Share: { share: vi.fn() },
  StyleSheet: { hairlineWidth: 1 },
  useWindowDimensions: () => ({ fontScale: 1, width: 390, height: 844 }),
  View: ({ children, style }: { readonly children?: ReactNode; readonly style?: unknown }) => (
    <div data-style={style === undefined ? "" : JSON.stringify(style)}>{children}</div>
  ),
}));

vi.mock("../features/settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeAppearance: "light", mathRenderingEnabled: false }),
}));
vi.mock("./useEnrichedLinkVariants", () => ({
  useEnrichedLinkVariants: () => ({ linkVariants: undefined, linkPillContent: undefined }),
}));
vi.mock("./codeBlockMarkdown", () => ({ codeFenceRenderer: () => ({ kind: "native" }) }));
vi.mock("./HighlightedCodeBlock", () => ({ HighlightedCodeBlock: () => null }));
vi.mock("./MermaidCodeBlock", () => ({ MermaidCodeBlock: () => null }));
vi.mock("../components/ui/Menu", () => ({
  Menu: ({ children }: { readonly children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../components/ui/Button", () => ({ Button: () => null }));
vi.mock("../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../lib/copyTextWithHaptic", () => ({ copyTextWithHaptic: vi.fn() }));
vi.mock("../lib/composerContextClipboard", () => ({
  attachComposerContextClipboard: vi.fn(),
}));
vi.mock("./selectionCopyComposerContext", () => ({
  writeCopiedSelectionComposerContext: vi.fn(),
}));

import { MobileEnrichedMarkdownText } from "./EnrichedMarkdownText";

const textStyle: NativeMarkdownTextStyle = {
  color: "#000",
  strongColor: "#000",
  mutedColor: "#666",
  linkColor: "#00f",
  inlineCodeColor: "#333",
  codeColor: "#333",
  codeBackgroundColor: "#eee",
  codeBlockBackgroundColor: "#eee",
  fileTextColor: "#333",
  quoteMarkerColor: "#ccc",
  dividerColor: "#ddd",
  fontSize: 16,
  lineHeight: 22,
  fontFamily: "System",
  headingFontFamily: "System",
  boldFontFamily: "System",
  monoFontFamily: "Mono",
};

const imageElement = (image: MarkdownImageRequest) => <div data-image={image.href} />;

const stackedScreenshots = [
  "部署完成，截图如下：",
  "",
  "![运行结果](shot-1.png)",
  "![运行结果](shot-2.png)",
  "![运行结果](shot-3.png)",
  "",
  "> 已在小米 HyperOS 上验收。",
].join("\n");

const documentOrder = (container: HTMLElement) =>
  [...container.querySelectorAll<HTMLElement>("[data-enriched],[data-image]")].map((element) =>
    element.hasAttribute("data-image") ? "image" : "markdown",
  );

const imageMargins = (container: HTMLElement) =>
  [...container.querySelectorAll<HTMLElement>("div[data-style]")]
    .map((element) => JSON.parse(element.dataset.style ?? "null") as Record<string, unknown>)
    .filter((style) => style !== null && "marginTop" in style && !("flexShrink" in style))
    .map(({ marginTop, marginBottom }) => ({ marginTop, marginBottom }));

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  harness.segments.length = 0;
});

it("renders stacked images as React views between native segments, in document order", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <MobileEnrichedMarkdownText
          markdown={stackedScreenshots}
          textStyle={textStyle}
          renderImage={imageElement}
        />,
      ),
    );
    expect(documentOrder(container)).toEqual(["markdown", "image", "image", "image", "markdown"]);
    expect(harness.segments).toHaveLength(2);
    expect(imageMargins(container)).toEqual([
      { marginTop: 8, marginBottom: 16 },
      { marginTop: 0, marginBottom: 16 },
      { marginTop: 0, marginBottom: 16 },
    ]);
  } finally {
    await act(async () => root.unmount());
  }
});

it("renders a single standalone image with no native segment and no trailing margin", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <MobileEnrichedMarkdownText
          markdown="![cap](shot.png)"
          textStyle={textStyle}
          renderImage={imageElement}
        />,
      ),
    );
    expect(documentOrder(container)).toEqual(["image"]);
    expect(harness.segments).toHaveLength(0);
    expect(imageMargins(container)).toEqual([{ marginTop: 0, marginBottom: 0 }]);
  } finally {
    await act(async () => root.unmount());
  }
});

it.each([
  ["null", () => null],
  ["undefined", () => undefined],
])("collapses to one native segment when the renderer returns %s", async (_name, renderImage) => {
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <MobileEnrichedMarkdownText
          markdown={stackedScreenshots}
          textStyle={textStyle}
          renderImage={renderImage}
        />,
      ),
    );
    expect(documentOrder(container)).toEqual(["markdown"]);
    expect(harness.segments).toHaveLength(1);
  } finally {
    await act(async () => root.unmount());
  }
});

it("rewrites a user message's leading /skill into a synthetic markdown link", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <MobileEnrichedMarkdownText
          markdown="/Ponytail-Review check"
          userMessage
          skills={[{ name: "ponytail-review", displayName: "Ponytail Review" }]}
          textStyle={textStyle}
        />,
      ),
    );
    expect(harness.segments.at(-1)?.markdown).toBe(
      "[/Ponytail-Review](t3-slash-skill://v1/%2FPonytail-Review) check",
    );
  } finally {
    await act(async () => root.unmount());
  }
});

it("keeps /skill literal when the message is not a user message or not at the opening", async () => {
  for (const [markdown, userMessage] of [
    ["/Ponytail-Review check", false],
    ["hello\n\n/Ponytail-Review", true],
  ] as const) {
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <MobileEnrichedMarkdownText
            markdown={markdown}
            userMessage={userMessage}
            skills={[{ name: "ponytail-review", displayName: "Ponytail Review" }]}
            textStyle={textStyle}
          />,
        ),
      );
      expect(harness.segments.at(-1)?.markdown).toBe(markdown);
    } finally {
      await act(async () => root.unmount());
    }
  }
});

it("offsets a task list after a standalone image by the document-wide index", async () => {
  const onTaskListItemPress = vi.fn();
  const container = document.createElement("div");
  const root = createRoot(container);
  const tasks = [
    "- [ ] 第一步",
    "",
    "- [x] 第二步",
    "",
    "![截图](shot.png)",
    "",
    "- [ ] 第三步",
  ].join("\n");
  try {
    await act(async () =>
      root.render(
        <MobileEnrichedMarkdownText
          markdown={tasks}
          textStyle={textStyle}
          renderImage={imageElement}
          onTaskListItemPress={onTaskListItemPress}
        />,
      ),
    );
    const afterImage = harness.segments.find((segment) => segment.markdown.includes("第三步"));
    expect(afterImage).toBeDefined();
    act(() => afterImage!.onTaskListItemPress!({ index: 0, checked: true, text: "第三步" }));
    expect(onTaskListItemPress).toHaveBeenCalledWith({
      index: 2,
      checked: true,
      text: "第三步",
    });
  } finally {
    await act(async () => root.unmount());
  }
});
