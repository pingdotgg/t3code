import { act, createRef, useImperativeHandle, type ReactNode, type Ref } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { IssueRichTextEditor, type IssueRichTextEditorHandle } from "./IssueRichTextEditor";

interface WebViewProbe {
  readonly source: { readonly html: string };
  readonly ref: Ref<{ injectJavaScript: (script: string) => void }>;
  readonly onContentProcessDidTerminate: () => void;
  readonly onRenderProcessGone: () => void;
  readonly onMessage: (event: { nativeEvent: { data: string } }) => void;
}

const webView = vi.hoisted(() => ({
  render: vi.fn<(props: WebViewProbe) => void>(),
  inject: vi.fn<(script: string) => void>(),
}));

vi.mock("react-native", () => ({ View: ({ children }: { children: ReactNode }) => children }));
vi.mock("react-native-webview", () => ({
  WebView: (props: WebViewProbe) => {
    useImperativeHandle(props.ref, () => ({ injectJavaScript: webView.inject }));
    webView.render(props);
    return null;
  },
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeVariables: {} }),
}));

function mountEditor() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  const ref = createRef<IssueRichTextEditorHandle>();
  const onChange = vi.fn();
  const onSubmit = vi.fn();
  const render = (revision: string) =>
    act(() =>
      root.render(
        <IssueRichTextEditor
          initialHtml="<p>Opening description</p>"
          revision={revision}
          label="Issue description"
          disabled={false}
          editorRef={ref}
          onChange={onChange}
          onSubmit={onSubmit}
        />,
      ),
    );
  const view = () => webView.render.mock.lastCall![0];
  return {
    ref,
    onChange,
    onSubmit,
    render,
    view,
    [Symbol.dispose]: () => {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    },
  };
}

function report(view: WebViewProbe, kind: "change" | "submit", html: string) {
  act(() =>
    view.onMessage({ nativeEvent: { data: JSON.stringify({ kind, html, changed: true }) } }),
  );
}

it("restores acknowledged edits after WebView termination and keeps the opening revision", () => {
  using editor = mountEditor();
  editor.render("opening-revision");
  const oldView = editor.view();
  const draft = "<p><strong>Unsaved draft</strong></p>";
  report(oldView, "change", draft);
  editor.render("newer-revision");
  act(oldView.onContentProcessDidTerminate);
  expect(editor.onChange).toHaveBeenLastCalledWith(null);
  const replacement = editor.view();
  expect(replacement.source.html).toContain('"html":"\\u003cp>Opening description');
  expect(replacement.source.html).toContain('"draftHtml":"\\u003cp>\\u003cstrong>Unsaved draft');

  webView.inject.mockClear();
  editor.ref.current?.submit();
  expect(webView.inject).not.toHaveBeenCalled();
  report(oldView, "submit", draft);
  expect(editor.onSubmit).not.toHaveBeenCalled();
  report(replacement, "change", draft);
  editor.ref.current?.submit();
  expect(webView.inject).toHaveBeenCalledWith(expect.stringContaining("submit"));
  report(replacement, "submit", draft);
  expect(editor.onSubmit).toHaveBeenCalledWith(
    { html: draft, changed: true, empty: false },
    "opening-revision",
    { audience: undefined, fromButton: false },
  );
});

it("does not restore a posted draft if the renderer exits before acknowledging the clear", () => {
  using editor = mountEditor();
  editor.onSubmit.mockClear();
  editor.render("opening-revision");
  const oldView = editor.view();
  const draft = "<p>Posted comment</p>";
  report(oldView, "change", draft);
  act(() => editor.ref.current?.clearIfUnchanged(draft));
  report(oldView, "submit", draft);
  expect(editor.onSubmit).not.toHaveBeenCalled();
  act(oldView.onRenderProcessGone);
  expect(editor.view().source.html).toContain('"draftHtml":""');
  expect(editor.view().source.html).not.toContain("Posted comment");
});
