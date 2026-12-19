import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import {
  act,
  createRef,
  useImperativeHandle,
  useLayoutEffect,
  type ReactNode,
  type Ref,
} from "react";
import { createRoot } from "react-dom/client";
import { Platform, View, type ViewInstance } from "react-native";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { captureScrawlScreen, type ScrawlCapture } from "./scrawl/ScrawlCanvas";
import { createDictationMarkupStore } from "./scrawl/dictationMarkupStore";

type ShouldStartLoad = (request: { url: string; isTopFrame?: boolean }) => boolean;

type MockView = {
  ref?: Ref<HTMLDivElement>;
  children?: ReactNode;
  onLayout?: (event: { nativeEvent: { layout: { width: number; height: number } } }) => void;
};
type MockPage = {
  ref?: Ref<{ injectJavaScript: (script: string) => void }>;
  onMessage?: (event: { nativeEvent: { data: string } }) => void;
  onShouldStartLoadWithRequest: ShouldStartLoad;
  onLoad: (event: { nativeEvent: { url: string } }) => void;
};
const native = vi.hoisted(() => ({
  page: null as MockPage | null,
  inject: vi.fn<(script: string) => void>(),
  snapshot: vi.fn(async () => "/tmp/report.jpg"),
  release: vi.fn(),
  onCapture: vi.fn<(shot: Promise<ScrawlCapture>) => void>(),
}));
const openURL = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("react-native", () => {
  const Slot = (props: MockView) => {
    useLayoutEffect(() => {
      props.onLayout?.({ nativeEvent: { layout: { width: 360, height: 600 } } });
    }, [props.onLayout]);
    return <div ref={props.ref}>{props.children}</div>;
  };
  return {
    View: Slot,
    Text: Slot,
    Platform: { OS: process.env.T3_MOBILE_TEST_PLATFORM === "android" ? "android" : "ios" },
    PixelRatio: { get: () => 3 },
    Linking: { openURL },
  };
});
vi.mock("react-native-webview", () => ({
  WebView: (props: MockPage) => {
    native.page = props;
    useImperativeHandle(props.ref, () => ({ injectJavaScript: native.inject }), []);
    return null;
  },
}));
vi.mock("../../lib/uuid", () => {
  let next = 0;
  return { uuidv4: () => String(++next) };
});
vi.mock("react-native-view-shot", () => ({
  captureRef: native.snapshot,
  releaseCapture: native.release,
}));
vi.mock("expo-file-system", () => ({
  File: class {
    size = 123;
  },
}));
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaView: (props: { readonly children?: ReactNode }) => <div>{props.children}</div>,
}));
vi.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: (props: { readonly children?: ReactNode }) => <span>{props.children}</span>,
}));
vi.mock("../../components/ui/LoadingStrip", () => ({ LoadingStrip: () => null }));
vi.mock("../../components/ui/ControlPill", () => ({ ControlPill: () => null }));
vi.mock("../../components/PdfPreview", () => ({ PdfPreview: () => null }));
vi.mock("../../components/ui/useBarInset", () => ({
  useContentTopInset: () => 0,
  useBarOverlap: () => 0,
  useContentBottomInset: () => 0,
  usePreventHeaderMinimization: () => {},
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
  const shouldStartLoad = native.page!.onShouldStartLoadWithRequest;

  expect(shouldStartLoad({ url: "https://example.com/", isTopFrame: true })).toBe(false);
  await act(async () => {});
  expect(openURL).toHaveBeenCalledWith("https://example.com/");

  openURL.mockClear();
  const sameServer = "http://192.168.1.20:3773/api/assets/abc/other.html?token=t";
  expect(shouldStartLoad({ url: sameServer, isTopFrame: true })).toBe(true);
  expect(shouldStartLoad({ url: `${documentUri}#bottom`, isTopFrame: true })).toBe(true);
  expect(openURL).not.toHaveBeenCalled();
});

vi.mock("./scrawl/DictationMarkupOverlay", () => ({
  DictationMarkupOverlay: ({ capture }: { capture: () => Promise<ScrawlCapture> }) => {
    useLayoutEffect(() => {
      native.onCapture(capture());
    }, [capture]);
    return <span>ink</span>;
  },
}));

function scrawl() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", (next: FrameRequestCallback) => next(0));
  const container = document.createElement("div");
  const root = createRoot(container);
  const frame = document.createElement("iframe");
  document.body.append(frame);
  const page = frame.contentDocument!;
  const postMessage = vi.fn((data: string) => native.page!.onMessage?.({ nativeEvent: { data } }));
  const webWindow = { ReactNativeWebView: { postMessage } };
  native.inject.mockImplementation((script) => {
    new Function("window", "document", script)(webWindow, page);
  });
  onTestFinished(() => {
    act(() => root.unmount());
    frame.remove();
    native.inject.mockReset();
    vi.unstubAllGlobals();
  });
  const url = "https://host.test/report.html?token=t";
  const frameRef = createRef<ViewInstance>();
  const ready = vi.fn();
  const store = createDictationMarkupStore();
  const onCapture = native.onCapture.mockClear();
  const render = (active: boolean, drawing = false) =>
    act(() =>
      root.render(
        <WorkspaceFileWebPreview
          uri={url}
          scrawl={{
            frameRef,
            active,
            onReady: ready,
            onCaptureError: vi.fn(),
            store,
            masking: drawing,
            drawing,
            canvasBottom: 60,
          }}
        />,
      ),
    );
  render(false);
  act(() => {
    native.page!.onLoad({ nativeEvent: { url } });
  });
  expect(ready).toHaveBeenLastCalledWith(true);
  return { container, frameRef, onCapture, ready, render, page, postMessage };
}

it("keeps the page interactive until Pen masks fields and waits for the current paint before capture", async () => {
  const { container, page, postMessage, render, onCapture, frameRef } = scrawl();
  page.body.innerHTML =
    '<input value="private"><textarea>draft</textarea><div contenteditable>notes</div><input type="button" value="Send">';
  const opacity = () =>
    Array.from(page.body.children, (field) => page.defaultView!.getComputedStyle(field).opacity);
  const original = opacity();
  native.snapshot.mockClear();
  postMessage.mockImplementation(() => {});
  render(true);
  expect(native.inject).not.toHaveBeenCalled();
  expect(page.documentElement.inert).toBeFalsy();
  expect(opacity()).toEqual(original);
  render(true, true);
  expect(page.documentElement.inert).toBe(true);
  expect(postMessage).toHaveBeenCalledTimes(1);
  expect(opacity()).toEqual(["0", "0", "0", original[3]]);
  const first = onCapture.mock.calls[0]![0];
  render(true);
  await expect(first).rejects.toThrow();
  expect(opacity()).toEqual(original);
  expect(page.documentElement.inert).toBeFalsy();
  render(true, true);
  const retry = onCapture.mock.calls[1]![0];
  const acknowledge = (index: number) =>
    native.page!.onMessage!({ nativeEvent: { data: postMessage.mock.calls[index]![0] } });
  acknowledge(0);
  await act(async () => {});
  expect(native.snapshot).not.toHaveBeenCalled();
  acknowledge(1);
  await act(async () => {});
  expect(postMessage).toHaveBeenCalledTimes(3);
  acknowledge(2);
  await expect(retry).resolves.toMatchObject({
    uri: "file:///tmp/report.jpg",
    width: 360,
    height: 600,
  });
  expect(native.snapshot).toHaveBeenCalledWith(frameRef.current, expect.anything());
  expect(container.querySelector("span")?.previousElementSibling).toBe(frameRef.current);
  render(false);
  expect(opacity()).toEqual(original);
});

it("masks nested frame editors and refuses to capture inaccessible frames", async () => {
  const { page, render, onCapture } = scrawl();
  page.body.innerHTML = '<iframe sandbox="allow-same-origin"></iframe>';
  const child = page.querySelector("iframe")!.contentDocument!;
  const editor = child.createElement("textarea");
  child.body.append(editor);
  const opacity = () => child.defaultView!.getComputedStyle(editor).opacity;
  const initial = opacity();
  render(true, true);
  await expect(onCapture.mock.calls[0]![0]).resolves.toMatchObject({ width: 360 });
  expect(opacity()).toBe("0");
  render(true);
  expect(opacity()).toBe(initial);

  // A new iframe added while captureScrawlScreen is in flight must reject the capture.
  native.snapshot.mockImplementationOnce(async () => {
    page.body.insertAdjacentHTML(
      "beforeend",
      '<iframe id="late-frame" sandbox="allow-same-origin"></iframe>',
    );
    return "/tmp/report.jpg";
  });
  render(true, true);
  await expect(onCapture.mock.calls[1]![0]).rejects.toThrow();
  render(true);
  page.querySelector("#late-frame")?.remove();

  child.body.insertAdjacentHTML("beforeend", "<iframe sandbox></iframe>");
  const nested = child.querySelector("iframe")!;
  Object.defineProperty(nested, "contentDocument", { value: null });
  native.snapshot.mockClear();
  render(true, true);
  await expect(onCapture.mock.calls[2]![0]).rejects.toThrow();
  expect(native.snapshot).not.toHaveBeenCalled();
  render(false);
  expect(opacity()).toBe(initial);
});

it("prevents navigation while recording and refuses captures of another page on the same server", async () => {
  const { render, ready, onCapture } = scrawl();
  const request = { url: "https://host.test/another.html?token=t", isTopFrame: true };
  render(true);
  expect(native.page!.onShouldStartLoadWithRequest(request)).toBe(false);
  expect(native.page!.onShouldStartLoadWithRequest({ ...request, isTopFrame: false })).toBe(true);
  render(false);
  act(() => {
    expect(native.page!.onShouldStartLoadWithRequest(request)).toBe(true);
    native.page!.onLoad({ nativeEvent: request });
  });
  expect(ready).toHaveBeenLastCalledWith(false);
  render(true, true);
  expect(onCapture).not.toHaveBeenCalled();
});

it("scales screen captures and releases a stale native result", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", (next: FrameRequestCallback) => next(0));
  const container = document.createElement("div");
  const root = createRoot(container);
  onTestFinished(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  });
  const workspace = createRef<ViewInstance>();
  act(() => root.render(<View ref={workspace} />));
  const size = { width: 400, height: 800 };
  native.snapshot.mockClear().mockResolvedValueOnce("/tmp/masked.jpg");
  await expect(captureScrawlScreen(workspace.current!, size, () => true)).rejects.toThrow();
  expect(native.snapshot).not.toHaveBeenCalled();
  const source = await captureScrawlScreen(workspace.current!, size, () => false);
  const scale = Platform.OS === "ios" ? 3 : 1;
  expect(native.snapshot).toHaveBeenCalledWith(
    workspace.current,
    expect.objectContaining({ width: 1000 / scale, height: 2000 / scale }),
  );
  expect(source).toMatchObject({ ...size, uri: "file:///tmp/masked.jpg" });
  const pending = Promise.withResolvers<string>();
  const started = Promise.withResolvers<void>();
  native.snapshot.mockImplementationOnce(() => {
    started.resolve();
    return pending.promise;
  });
  let stale = false;
  const shot = captureScrawlScreen(workspace.current!, size, () => stale);
  await started.promise;
  stale = true;
  pending.resolve("/tmp/late.jpg");
  await expect(shot).rejects.toThrow();
  expect(native.release).toHaveBeenCalledWith("/tmp/late.jpg");
});

it("distinguishes failed captures from unmarked recordings, including when the same draft restarts", async () => {
  const store = createDictationMarkupStore();
  const origin = { environmentId: EnvironmentId.make("studio"), threadId: ThreadId.make("thread") };
  store.beginSession("draft", origin);
  expect(store.snapshotForOwner("draft")).toBeNull();
  const first = store.getSnapshot().origin;
  store.trackPendingCapture("draft", Promise.reject(new Error("Capture failed")));
  await store.waitForPendingCaptures("draft");
  expect(() => store.snapshotForOwner("draft")).toThrow();
  store.beginSession("draft", origin);
  store.failCapture(first);
  expect(store.snapshotForOwner("draft")).toBeNull();
});
