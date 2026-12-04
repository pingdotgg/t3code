import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  openedLinks: [] as string[],
  openWindow: null as ((event: { nativeEvent: { targetUrl: string } }) => void) | null,
  message: null as ((event: { nativeEvent: { data: string } }) => void) | null,
  injectedJavaScript: "",
  preview: null as unknown,
  assetState: { _tag: "Initial" } as
    | { readonly _tag: "Initial" }
    | { readonly _tag: "Success"; readonly url: string },
}));

type Children = { children?: ReactNode };

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: ({ children, style }: { children?: ReactNode; style?: { readonly height?: number } }) => (
    <div data-height={style?.height === undefined ? undefined : String(style.height)}>
      {children}
    </div>
  ),
  Pressable: ({ children }: Children) => <div>{children}</div>,
}));
vi.mock("react-native-webview", () => ({
  WebView: (props: {
    onOpenWindow: typeof harness.openWindow;
    onMessage: typeof harness.message;
    injectedJavaScript: string;
  }) => {
    harness.openWindow = props.onOpenWindow;
    harness.message = props.onMessage;
    harness.injectedJavaScript = props.injectedJavaScript;
    return <div data-testid="webview" />;
  },
}));
vi.mock("../../components/ui/FilePreviewModal", () => ({
  FilePreviewModal: (props: { source: unknown }) => {
    harness.preview = props.source;
    return null;
  },
}));
vi.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: Children) => <span>{children}</span>,
}));
vi.mock("../../lib/htmlRenderTheme", () => ({
  mobileHtmlRenderTheme: () => ({ variables: {} }),
}));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({}),
}));
vi.mock("../../state/assets", () => ({
  useAssetUrlState: () => harness.assetState,
  useRefreshAssetUrl: () => async () => null,
}));
vi.mock("../../native/useOpenPullRequest", () => ({
  useOpenPullRequest: () => async (url: string) => {
    harness.openedLinks.push(url);
    return true;
  },
}));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({}) }));

import { HtmlRenderWebView, ThreadHtmlRender } from "./HtmlRenderWebView";

beforeEach(() => {
  harness.openedLinks = [];
  harness.openWindow = null;
  harness.message = null;
  harness.injectedJavaScript = "";
  harness.preview = null;
  harness.assetState = { _tag: "Initial" };
});

it("opens a render's issue link the way the thread's own links open", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(document.createElement("div"));
  await act(async () =>
    root.render(<HtmlRenderWebView uri="https://assets.test/render.html" title="Links" nested />),
  );

  const issueUrl = "https://github.com/pingdotgg/t3code/issues/41939";
  await act(async () => harness.openWindow?.({ nativeEvent: { targetUrl: issueUrl } }));

  expect(harness.openedLinks).toEqual([issueUrl]);
  await act(async () => root.unmount());
});

it("opens a tapped render image in the image viewer with the page's other images", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(document.createElement("div"));
  await act(async () =>
    root.render(
      <HtmlRenderWebView uri="https://assets.test/render.html" title="Gallery" nested={false} />,
    ),
  );

  expect(harness.injectedJavaScript).toContain("t3/notifications/open-image");
  const images = [
    { src: "data:image/png;base64,AAAA", name: "settings.png" },
    { src: "https://assets.test/profile.png", name: "profile.png" },
  ];
  await act(async () =>
    harness.message?.({
      nativeEvent: {
        data: JSON.stringify({
          jsonrpc: "2.0",
          method: "t3/notifications/open-image",
          params: { src: images[1]!.src, name: images[1]!.name, images, index: 1 },
        }),
      },
    }),
  );

  const gallery = images.map((image) => ({ kind: "image", uri: image.src, name: image.name }));
  expect(harness.preview).toEqual({ ...gallery[1], gallery });
  await act(async () => root.unmount());
});

it("injects the size observer only when nested and forwards size-changed messages", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const onContentHeight = vi.fn();
  const root = createRoot(document.createElement("div"));

  await act(async () =>
    root.render(
      <HtmlRenderWebView
        uri="https://assets.test/render.html"
        title="Full Screen"
        nested={false}
        onContentHeight={onContentHeight}
      />,
    ),
  );
  expect(harness.injectedJavaScript).not.toContain("ui/notifications/size-changed");
  await act(async () =>
    harness.message?.({
      nativeEvent: {
        data: JSON.stringify({
          jsonrpc: "2.0",
          method: "ui/notifications/size-changed",
          params: { height: 240 },
        }),
      },
    }),
  );
  expect(onContentHeight).not.toHaveBeenCalled();

  await act(async () =>
    root.render(
      <HtmlRenderWebView
        uri="https://assets.test/render.html"
        title="Inline"
        nested
        onContentHeight={onContentHeight}
      />,
    ),
  );
  expect(harness.injectedJavaScript).toContain("ui/notifications/size-changed");
  await act(async () =>
    harness.message?.({
      nativeEvent: {
        data: JSON.stringify({
          jsonrpc: "2.0",
          method: "ui/notifications/size-changed",
          params: { height: 312 },
        }),
      },
    }),
  );
  expect(onContentHeight).toHaveBeenCalledWith(312);
  await act(async () => root.unmount());
});

it("resizes ThreadHtmlRender to the live content height and caches per attachment and width", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  harness.assetState = { _tag: "Success", url: "https://assets.test/chart.html" };
  const render = {
    attachmentId: "duo-chart.html",
    title: "Duo Chart",
    height: 600,
    heights: [
      [375, 580],
      [520, 560],
      [640, 340],
    ] as const,
  };
  const container = document.createElement("div");
  const root = createRoot(container);
  const frameHeight = (target: Element = container) =>
    target
      .querySelector('[data-testid="webview"]')
      ?.closest("[data-height]")
      ?.getAttribute("data-height");
  const postHeight = async (height: number) => {
    await act(async () =>
      harness.message?.({
        nativeEvent: {
          data: JSON.stringify({
            jsonrpc: "2.0",
            method: "ui/notifications/size-changed",
            params: { height },
          }),
        },
      }),
    );
  };
  const renderRow = (frameWidth: number) => (
    <ThreadHtmlRender
      environmentId={EnvironmentId.make("env-1")}
      threadId={ThreadId.make("thread-1")}
      render={render}
      frameWidth={frameWidth}
      iconColor="#fff"
    />
  );

  await act(async () => root.render(renderRow(629)));
  expect(frameHeight()).toBe("560");

  await postHeight(350);
  expect(frameHeight()).toBe("350");

  await postHeight(720);
  expect(frameHeight()).toBe("720");

  await postHeight(5000);
  expect(frameHeight()).toBe("2000");

  await postHeight(720);
  await act(async () => root.render(renderRow(375)));
  expect(frameHeight()).toBe("580");

  await postHeight(590);
  expect(frameHeight()).toBe("590");

  await act(async () => root.unmount());
  const secondContainer = document.createElement("div");
  const secondRoot = createRoot(secondContainer);
  await act(async () => secondRoot.render(renderRow(629)));
  expect(frameHeight(secondContainer)).toBe("720");
  await act(async () => secondRoot.unmount());
});
