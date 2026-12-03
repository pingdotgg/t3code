import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { NativeMarkdownTextStyle } from "./SelectableMarkdownText.types";

type CapturedProps = {
  markdown?: string;
  linkRecognition?: { text?: RegExp; inlineCode?: RegExp };
  linkPillContent?: Record<string, { label?: string }>;
  markdownStyle?: { linkVariants?: Record<string, { pill?: unknown }> };
  onLinkPress?: (event: { url: string }) => void;
};

const captured: CapturedProps[] = [];

vi.mock("react-native", () => ({
  Platform: { OS: "ios", select: (obj: Record<string, unknown>) => obj.ios ?? obj.default },
  Share: { share: vi.fn() },
  StyleSheet: { hairlineWidth: 0.5 },
  useWindowDimensions: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }),
  View: ({ children }: { children?: unknown }) => children ?? null,
  Image: { resolveAssetSource: (src: unknown) => src },
}));

vi.mock("react-native-enriched-markdown", () => ({
  EnrichedMarkdownText: (props: CapturedProps) => {
    captured.push(props);
    return null;
  },
}));

vi.mock("gt-react-native", () => ({
  useGT:
    () =>
    (strings: TemplateStringsArray | Record<string, unknown>, ...values: unknown[]) =>
      Array.isArray(strings)
        ? strings.reduce((acc, part, index) => acc + part + String(values[index] ?? ""), "")
        : (inner: TemplateStringsArray, ...innerValues: unknown[]) =>
            inner.reduce((acc, part, index) => acc + part + String(innerValues[index] ?? ""), ""),
}));

vi.mock("../features/settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({
    themeAppearance: "dark",
    mathRenderingEnabled: true,
    fontFamilies: { regular: "System", medium: "System", mono: "Menlo" },
  }),
}));

vi.mock("../lib/useUniwindTheme", () => ({
  useUniwindTheme: () =>
    new Proxy<Record<string, string>>(
      {},
      {
        get: (_target, prop) => (prop === "--color-surface" ? "#0b0b0d" : "#a855f7"),
      },
    ),
}));

vi.mock("../components/ui/Menu", () => ({
  Menu: ({ children }: { children?: unknown }) => children ?? null,
}));

vi.mock("../components/ui/Dialog", () => ({
  alert: vi.fn(),
}));

vi.mock("../lib/composerContextClipboard", () => ({
  attachComposerContextClipboard: vi.fn(),
}));

vi.mock("../lib/copyTextWithHaptic", () => ({
  copyTextWithHaptic: vi.fn(),
}));

vi.mock("./HighlightedCodeBlock", () => ({
  HighlightedCodeBlock: () => null,
}));

vi.mock("./MermaidCodeBlock", () => ({
  MermaidCodeBlock: () => null,
}));

vi.mock("./useRetryingImageSource", () => ({
  useRetryingImageSource: (resolver: unknown) => resolver,
}));

vi.mock("../lib/contextChipIcons.generated", () => ({
  CONTEXT_CHIP_ICON_SOURCES: {
    skill: { uri: "skill-icon" },
    "message-circle": { uri: "citation-icon" },
  },
}));

vi.mock("../lib/markdownFileIcons", () => ({
  markdownFileIconSource: () => undefined,
}));

vi.mock("../lib/markdownLinkIcons", () => ({
  markdownLinkIcon: () => null,
}));

import { MobileEnrichedMarkdownText } from "./EnrichedMarkdownText";

const TEXT_STYLE: NativeMarkdownTextStyle = {
  color: "#ffffff",
  strongColor: "#ffffff",
  mutedColor: "#999999",
  linkColor: "#60a5fa",
  inlineCodeColor: "#e5e7eb",
  codeColor: "#e5e7eb",
  codeBackgroundColor: "#1f2937",
  codeBlockBackgroundColor: "#111827",
  fileTextColor: "#cccccc",
  quoteMarkerColor: "#4b5563",
  dividerColor: "#374151",
  fontSize: 15,
  lineHeight: 22,
  fontFamily: "System",
  headingFontFamily: "System",
  boldFontFamily: "System",
  monoFontFamily: "Menlo",
};

afterEach(() => {
  captured.length = 0;
});

function renderMarkdown(
  props: Partial<Parameters<typeof MobileEnrichedMarkdownText>[0]> & { markdown: string },
) {
  renderToStaticMarkup(<MobileEnrichedMarkdownText textStyle={TEXT_STYLE} {...props} />);
  return captured.at(-1)!;
}

describe("MobileEnrichedMarkdownText inline-code skill recognition", () => {
  const skills = [{ name: "battle-plan", displayName: "Battle Plan" }];

  it("enables native inlineCode skill recognition, chip styling, and tap handling on assistant messages without rewriting Markdown", () => {
    const onLinkPress = vi.fn();
    const markdown = "Want me to put together a `$battle-plan` for Round 3?";
    const rendered = renderMarkdown({ markdown, skills, onLinkPress });

    expect(rendered.markdown).toBe(markdown);
    expect(rendered.linkRecognition?.inlineCode?.test("$battle-plan")).toBe(true);
    expect(rendered.linkRecognition?.inlineCode?.test("echo $battle-plan")).toBe(false);
    expect(rendered.linkPillContent?.["$battle-plan"]?.label).toBe("Battle Plan");
    expect(rendered.markdownStyle?.linkVariants?.["^\\$battle-plan$"]?.pill).toBeDefined();

    rendered.onLinkPress?.({ url: "$battle-plan" });
    expect(onLinkPress).toHaveBeenCalledExactlyOnceWith("$battle-plan");
  });

  it("omits inlineCode skill recognition on user messages so backticks escape skill mentions", () => {
    const markdown = "Why didn't `$battle-plan` run?";
    const rendered = renderMarkdown({ markdown, skills, userMessage: true });

    expect(rendered.markdown).toBe(markdown);
    expect(rendered.linkRecognition?.inlineCode).toBeUndefined();
    expect(rendered.linkRecognition?.text?.test("$battle-plan")).toBe(true);
  });
});
