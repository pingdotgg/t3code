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
    readonly containerStyle: Record<string, unknown> | undefined;
    readonly onTaskListItemPress: TaskListPressHandler | undefined;
    readonly onLayout:
      | ((event: {
          readonly nativeEvent: {
            readonly layout: { readonly width: number; readonly height: number };
          };
        }) => void)
      | undefined;
    readonly highlights:
      | ReadonlyArray<{ readonly start: number; readonly end: number; readonly color: string }>
      | undefined;
    readonly onRenderedTextChange:
      | ((event: {
          readonly text: string;
          readonly blocks: ReadonlyArray<{
            readonly start: number;
            readonly end: number;
            readonly kind: "text" | "code" | "table";
          }>;
        }) => void)
      | undefined;
    readonly onHighlightLayout:
      | ((event: {
          readonly highlights: ReadonlyArray<{
            readonly index: number;
            readonly x: number;
            readonly y: number;
            readonly width: number;
            readonly height: number;
          }>;
        }) => void)
      | undefined;
  }>,
}));

vi.mock("react-native-enriched-markdown", () => ({
  EnrichedMarkdownText: (props: {
    readonly markdown: string;
    readonly containerStyle?: Record<string, unknown>;
    readonly onTaskListItemPress?: TaskListPressHandler;
    readonly onLayout?: (event: {
      readonly nativeEvent: {
        readonly layout: { readonly width: number; readonly height: number };
      };
    }) => void;
    readonly highlights?: ReadonlyArray<{
      readonly start: number;
      readonly end: number;
      readonly color: string;
    }>;
    readonly onRenderedTextChange?: (event: {
      readonly text: string;
      readonly blocks: ReadonlyArray<{
        readonly start: number;
        readonly end: number;
        readonly kind: "text" | "code" | "table";
      }>;
    }) => void;
    readonly onHighlightLayout?: (event: {
      readonly highlights: ReadonlyArray<{
        readonly index: number;
        readonly x: number;
        readonly y: number;
        readonly width: number;
        readonly height: number;
      }>;
    }) => void;
  }) => {
    harness.segments.push({
      markdown: props.markdown,
      containerStyle: props.containerStyle,
      onTaskListItemPress: props.onTaskListItemPress,
      onLayout: props.onLayout,
      highlights: props.highlights,
      onRenderedTextChange: props.onRenderedTextChange,
      onHighlightLayout: props.onHighlightLayout,
    });
    return <div data-enriched="" data-markdown={props.markdown} />;
  },
}));

vi.mock("react-native", () => ({
  Platform: {
    OS: process.env.T3_MOBILE_TEST_PLATFORM === "android" ? "android" : "ios",
  },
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

import {
  INITIAL_ANDROID_HEIGHT_FLOOR,
  MobileEnrichedMarkdownText,
  reduceAndroidHeightFloor,
  resolveAndroidTailHighlightRange,
} from "./EnrichedMarkdownText";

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
    .filter((style) => style !== null && "marginTop" in style)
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

it("selects the last non-empty paragraph or trailing block for Android height probing", () => {
  const prose = "第一段\n\n验证结果：全绿。\n\n";
  expect(
    resolveAndroidTailHighlightRange(prose, [{ start: 0, end: prose.length, kind: "text" }]),
  ).toEqual({
    start: prose.indexOf("验证结果"),
    end: prose.indexOf("全绿。") + "全绿。".length,
  });

  const withCode = "说明\nconst x = 1;";
  expect(
    resolveAndroidTailHighlightRange(withCode, [
      { start: 0, end: 2, kind: "text" },
      { start: 3, end: withCode.length, kind: "code" },
    ]),
  ).toEqual({ start: 3, end: withCode.length });

  expect(
    resolveAndroidTailHighlightRange("\n  \n", [{ start: 0, end: 4, kind: "text" }]),
  ).toBeNull();
});

it("tracks Android height overflow, resize, shrink, and reset without latching stale bounds", () => {
  const portraitMarkdown = "第一段\n\n验证结果：全绿。";
  const portraitText = "第一段\n验证结果：全绿。";

  // Overflow: StaticLayout measured 240dp while AppCompatTextView reached 266dp.
  let state = reduceAndroidHeightFloor(INITIAL_ANDROID_HEIGHT_FLOOR, {
    kind: "layout",
    width: 360,
    height: 240,
    markdown: portraitMarkdown,
  });
  state = reduceAndroidHeightFloor(state, {
    kind: "renderedText",
    text: portraitText,
    blocks: [{ start: 0, end: portraitText.length, kind: "text" }],
    markdown: portraitMarkdown,
  });
  expect(state.tailRange).toEqual({
    start: portraitText.indexOf("验证结果"),
    end: portraitText.length,
  });
  state = reduceAndroidHeightFloor(state, {
    kind: "highlightLayout",
    renderedBottom: 266,
    markdown: portraitMarkdown,
  });
  expect(state.minHeight).toBe(266);

  // Relayout at the raised height stays stable instead of oscillating.
  state = reduceAndroidHeightFloor(state, {
    kind: "layout",
    width: 360,
    height: 266,
    markdown: portraitMarkdown,
  });
  expect(state.minHeight).toBe(266);

  // Rotation / pane widen drops the floor to the new rendered bottom once native reports it.
  state = reduceAndroidHeightFloor(state, {
    kind: "layout",
    width: 720,
    height: 266,
    markdown: portraitMarkdown,
  });
  expect(state.minHeight).toBe(266);
  state = reduceAndroidHeightFloor(state, {
    kind: "highlightLayout",
    renderedBottom: 120,
    markdown: portraitMarkdown,
  });
  expect(state.minHeight).toBe(120);

  // Empty rendered text clears the floor.
  state = reduceAndroidHeightFloor(state, {
    kind: "renderedText",
    text: "",
    blocks: [],
    markdown: "",
  });
  expect(state.minHeight).toBeUndefined();

  // Non-overflowing message must not falsely latch minHeight when width widens or text shrinks
  // before a fresh onHighlightLayout arrives.
  let clean = reduceAndroidHeightFloor(INITIAL_ANDROID_HEIGHT_FLOOR, {
    kind: "layout",
    width: 360,
    height: 240,
    markdown: portraitMarkdown,
  });
  clean = reduceAndroidHeightFloor(clean, {
    kind: "renderedText",
    text: portraitText,
    blocks: [{ start: 0, end: portraitText.length, kind: "text" }],
    markdown: portraitMarkdown,
  });
  clean = reduceAndroidHeightFloor(clean, {
    kind: "highlightLayout",
    renderedBottom: 240,
    markdown: portraitMarkdown,
  });
  expect(clean.minHeight).toBeUndefined();

  // Landscape onLayout arrives before onHighlightLayout: stale 240 must not latch over 120.
  clean = reduceAndroidHeightFloor(clean, {
    kind: "layout",
    width: 720,
    height: 120,
    markdown: portraitMarkdown,
  });
  expect(clean.minHeight).toBeUndefined();
  clean = reduceAndroidHeightFloor(clean, {
    kind: "highlightLayout",
    renderedBottom: 120,
    markdown: portraitMarkdown,
  });
  expect(clean.minHeight).toBeUndefined();

  // Shorter markdown's onLayout arrives before onRenderedTextChange: stale 120 must not latch over 40.
  clean = reduceAndroidHeightFloor(clean, {
    kind: "layout",
    width: 720,
    height: 40,
    markdown: "简短",
  });
  expect(clean.minHeight).toBeUndefined();
  // Late highlightLayout from the previous markdown is ignored.
  clean = reduceAndroidHeightFloor(clean, {
    kind: "highlightLayout",
    renderedBottom: 120,
    markdown: "简短",
  });
  expect(clean.minHeight).toBeUndefined();
});

it("defers Android overflow probing while streaming, reserves height once settled, and stays inert on iOS", async () => {
  const isAndroid = process.env.T3_MOBILE_TEST_PLATFORM === "android";
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <MobileEnrichedMarkdownText
          markdown={"第一段\n\n验证结果：全绿。"}
          streaming
          textStyle={textStyle}
        />,
      ),
    );
    const streamingSegment = harness.segments.at(-1)!;
    if (!isAndroid) {
      expect(streamingSegment.onRenderedTextChange).toBeUndefined();
      expect(streamingSegment.onHighlightLayout).toBeUndefined();
      expect(streamingSegment.highlights).toBeUndefined();
      expect(streamingSegment.onLayout).toBeUndefined();
      return;
    }

    // While streaming, keep onLayout warm but do not enable bridge-heavy text/highlight probing.
    expect(streamingSegment.onLayout).toBeTypeOf("function");
    expect(streamingSegment.onRenderedTextChange).toBeUndefined();
    expect(streamingSegment.onHighlightLayout).toBeUndefined();
    expect(streamingSegment.highlights).toBeUndefined();

    await act(async () => {
      streamingSegment.onLayout?.({ nativeEvent: { layout: { width: 360, height: 240 } } });
    });

    // Once streaming stops, native emits onRenderedTextChange for the final markdown and height
    // probing uses the layout height already captured during streaming.
    await act(async () =>
      root.render(
        <MobileEnrichedMarkdownText
          markdown={"第一段\n\n验证结果：全绿。"}
          streaming={false}
          textStyle={textStyle}
        />,
      ),
    );
    const settled = harness.segments.at(-1)!;
    expect(settled.onRenderedTextChange).toBeTypeOf("function");

    const renderedText = "第一段\n验证结果：全绿。";
    await act(async () => {
      settled.onRenderedTextChange?.({
        text: renderedText,
        blocks: [{ start: 0, end: renderedText.length, kind: "text" }],
      });
    });

    const probed = harness.segments.at(-1)!;
    expect(probed.highlights).toEqual([
      {
        start: renderedText.indexOf("验证结果"),
        end: renderedText.length,
        color: "transparent",
        borderRadius: 0,
        padding: 0,
      },
    ]);

    await act(async () => {
      probed.onHighlightLayout?.({
        highlights: [{ index: 0, x: 0, y: 242, width: 300, height: 23.4 }],
      });
    });
    expect(harness.segments.at(-1)?.containerStyle?.minHeight).toBe(266);
  } finally {
    await act(async () => root.unmount());
  }
});
