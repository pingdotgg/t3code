import { ANDROID_WEBVIEW_LOAD_TIMEOUT_MS } from "@t3tools/client-runtime/file-preview";
import { act, useEffect, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vite-plus/test";

type ShouldStartLoad = (request: { url: string; isTopFrame?: boolean }) => boolean;

interface LoadHandlers {
  readonly onLoadStart: (event?: { nativeEvent?: { url?: string } }) => void;
  readonly onLoadProgress: (event: { nativeEvent: { progress: number; url: string } }) => void;
  readonly onLoadEnd: () => void;
  readonly onHttpError: (event: { nativeEvent: { url: string } }) => void;
}

const webView = vi.hoisted(() => ({
  shouldStartLoad: null as ShouldStartLoad | null,
  load: null as LoadHandlers | null,
  mounts: 0,
}));
const emptyState = vi.hoisted(() => ({
  props: null as {
    title: string;
    detail: string;
    actionLabel?: string;
    onAction?: () => void;
  } | null,
}));
const platform = vi.hoisted(() => ({ OS: "android" }));
const openURL = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("@t3tools/client-runtime/file-preview", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@t3tools/client-runtime/file-preview")>();
  return {
    ...actual,
    // babel-preset-expo inlines Platform.OS to "ios" in the default Vitest run; forward the
    // test's platform override so both iOS and Android paths run against the real watchdog.
    createAndroidWebViewLoadWatchdog: (
      _os: string,
      documentUrl: string | null,
      onTimeout: () => void,
      timeoutMs?: number,
    ) => actual.createAndroidWebViewLoadWatchdog(platform.OS, documentUrl, onTimeout, timeoutMs),
  };
});
vi.mock("react-native", () => {
  const Slot = (props: { readonly children?: ReactNode }) => <div>{props.children}</div>;
  return {
    View: Slot,
    Text: Slot,
    Platform: platform,
    Linking: { openURL },
  };
});
vi.mock("expo-file-system", () => ({ File: vi.fn() }));
vi.mock("react-native-webview", () => ({
  WebView: (props: LoadHandlers & { readonly onShouldStartLoadWithRequest: ShouldStartLoad }) => {
    webView.shouldStartLoad = props.onShouldStartLoadWithRequest;
    webView.load = props;
    useEffect(() => {
      webView.mounts += 1;
    }, []);
    return <div data-testid="webview" />;
  },
}));
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaView: (props: { readonly children?: ReactNode }) => <div>{props.children}</div>,
}));
vi.mock("../../components/ui/AppActivityIndicator", () => ({
  AppActivityIndicator: () => <div data-testid="spinner" />,
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: (props: { readonly children?: ReactNode }) => <span>{props.children}</span>,
}));
vi.mock("../../components/ui/EmptyState", () => ({
  EmptyState: (props: {
    readonly title: string;
    readonly detail: string;
    readonly actionLabel?: string;
    readonly onAction?: () => void;
  }) => {
    emptyState.props = props;
    return (
      <div data-testid="empty-state">
        {props.title}
        {props.actionLabel ? <button onClick={props.onAction}>{props.actionLabel}</button> : null}
      </div>
    );
  },
}));
vi.mock("../../components/ui/LoadingStrip", () => ({ LoadingStrip: () => null }));
vi.mock("../../components/ui/ControlPill", () => ({ ControlPill: () => null }));
vi.mock("../../components/PdfPreview", () => ({ PdfPreview: () => null }));
vi.mock("../../components/ui/useBarInset", () => ({
  useContentTopInset: () => 0,
  useUnadjustedBottomInset: () => 0,
}));
vi.mock("../../lib/backHandler", () => ({ useHardwareBack: () => {} }));
vi.mock("../../lib/attachmentDownload", () => ({ downloadAttachmentForPreview: vi.fn() }));
vi.mock("./FilePreviewFeedback", () => ({ FilePreviewLoading: () => null }));

import { WorkspaceFileWebPreview } from "./WorkspaceFileWebPreview";

it("hands top-frame links to other sites to the system browser", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  onTestFinished(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  });
  const documentUri = "http://192.168.1.20:3773/api/assets/abc/report.html?token=t";
  act(() => root.render(<WorkspaceFileWebPreview uri={documentUri} />));
  const shouldStartLoad = webView.shouldStartLoad!;

  expect(shouldStartLoad({ url: "https://example.com/", isTopFrame: true })).toBe(false);
  await act(async () => {});
  expect(openURL).toHaveBeenCalledWith("https://example.com/");

  openURL.mockClear();
  const sameServer = "http://192.168.1.20:3773/api/assets/abc/other.html?token=t";
  expect(shouldStartLoad({ url: sameServer, isTopFrame: true })).toBe(true);
  expect(shouldStartLoad({ url: `${documentUri}#bottom`, isTopFrame: true })).toBe(true);
  expect(openURL).not.toHaveBeenCalled();
});

it("reports a page that iOS cut while it loaded, but no page that finished", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  platform.OS = "ios";
  const root = createRoot(document.createElement("div"));
  onTestFinished(() => {
    act(() => root.unmount());
    platform.OS = "android";
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  const url = "http://192.168.1.20:3773/api/assets/abc/report.html?token=t";
  const onLoadError = vi.fn();
  act(() => root.render(<WorkspaceFileWebPreview uri={url} onLoadError={onLoadError} />));
  const progress = (value: number) =>
    webView.load!.onLoadProgress({ nativeEvent: { progress: value, url } });

  act(() => {
    webView.load!.onLoadStart();
    progress(0.5);
    progress(1);
    webView.load!.onLoadEnd();
  });
  // A frame that the finished page adds later.
  act(() => progress(1));
  act(() => vi.advanceTimersByTime(5_000));
  expect(onLoadError).not.toHaveBeenCalled();

  act(() => {
    webView.load!.onLoadStart();
    // The page changes its own address while it loads.
    webView.load!.onLoadEnd();
    progress(1);
  });
  act(() => vi.advanceTimersByTime(5_000));
  expect(onLoadError).toHaveBeenCalledTimes(1);
});

it("retries once on Android timeout, then unmounts the WebView and offers Try again", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  platform.OS = "android";
  webView.mounts = 0;
  emptyState.props = null;
  const host = document.createElement("div");
  const root = createRoot(host);
  onTestFinished(() => {
    act(() => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  const url = "http://192.168.1.20:3773/api/assets/abc/report.html?token=t";
  const onLoadError = vi.fn();
  const onRetry = vi.fn();
  act(() =>
    root.render(<WorkspaceFileWebPreview uri={url} onLoadError={onLoadError} onRetry={onRetry} />),
  );
  expect(webView.mounts).toBe(1);
  expect(host.querySelector('[data-testid="webview"]')).not.toBeNull();
  expect(host.querySelector('[data-testid="spinner"]')).not.toBeNull();

  // First silence timeout retries once by remounting the WebView.
  act(() => vi.advanceTimersByTime(ANDROID_WEBVIEW_LOAD_TIMEOUT_MS));
  expect(onLoadError).toHaveBeenCalledTimes(1);
  expect(webView.mounts).toBe(2);
  expect(host.querySelector('[data-testid="webview"]')).not.toBeNull();
  expect(host.querySelector('[data-testid="spinner"]')).not.toBeNull();
  expect(host.querySelector('[data-testid="empty-state"]')).toBeNull();

  // Second silence timeout unmounts the WebView, hides the spinner, and shows Try again.
  act(() => vi.advanceTimersByTime(ANDROID_WEBVIEW_LOAD_TIMEOUT_MS));
  expect(onLoadError).toHaveBeenCalledTimes(2);
  expect(host.querySelector('[data-testid="webview"]')).toBeNull();
  expect(host.querySelector('[data-testid="spinner"]')).toBeNull();
  expect(host.querySelector('[data-testid="empty-state"]')).not.toBeNull();

  act(() => emptyState.props?.onAction?.());
  expect(onRetry).toHaveBeenCalledTimes(1);
});

it("hides the loading overlay when Android commits the document and keeps sub-page HTTP errors across onLoadStart", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  platform.OS = "android";
  const host = document.createElement("div");
  const root = createRoot(host);
  onTestFinished(() => {
    act(() => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  const url = "http://192.168.1.20:3773/api/assets/abc/report.html?token=t";
  const linkedUrl = "http://192.168.1.20:3773/api/assets/abc/missing.html?token=t";
  const onLoadError = vi.fn();
  act(() => root.render(<WorkspaceFileWebPreview uri={url} onLoadError={onLoadError} />));
  expect(host.querySelector('[data-testid="spinner"]')).not.toBeNull();

  // Main document commit hides the spinner and disarms the watchdog even if subresources stall.
  act(() => webView.load!.onLoadStart({ nativeEvent: { url } }));
  expect(host.querySelector('[data-testid="spinner"]')).toBeNull();
  act(() => vi.advanceTimersByTime(ANDROID_WEBVIEW_LOAD_TIMEOUT_MS * 2));
  expect(onLoadError).not.toHaveBeenCalled();

  // A failed linked sub-page followed by Android's onLoadStart for that URL keeps the banner.
  act(() => {
    webView.load!.onHttpError({ nativeEvent: { url: linkedUrl } });
    webView.load!.onLoadStart({ nativeEvent: { url: linkedUrl } });
  });
  expect(host.textContent).toContain("Preview failed");
  expect(onLoadError).not.toHaveBeenCalled();
});
