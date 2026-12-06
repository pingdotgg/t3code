import type { ModelCameraView } from "@t3tools/client-runtime/model-preview/annotations";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

import type { ModelViewerCommand } from "./model-viewer-protocol";

const { harness } = vi.hoisted(() => ({
  harness: {
    commands: [] as ModelViewerCommand[],
    webview: null as {
      readonly onMessage: (event: { nativeEvent: { data: string } }) => void;
    } | null,
    menus: new Map<string, (event: { nativeEvent: { event: string } }) => void>(),
    emptyState: null as { readonly onAction: () => void } | null,
    fetched: [] as string[],
  },
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Pressable: (props: {
    children?: ReactNode;
    accessibilityLabel?: string;
    onPress?: () => void;
  }) => (
    <button type="button" aria-label={props.accessibilityLabel} onClick={props.onPress}>
      {props.children}
    </button>
  ),
}));
vi.mock("react-native-keyboard-controller", () => ({
  KeyboardAvoidingView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("react-native-webview", () => ({
  WebView: (props: {
    ref?: (view: { injectJavaScript: (script: string) => void } | null) => void;
    onMessage: (event: { nativeEvent: { data: string } }) => void;
  }) => {
    harness.webview = props;
    props.ref?.({
      injectJavaScript: (script) => {
        const json = /command\((.*)\);true;$/.exec(script)?.[1];
        if (json) harness.commands.push(JSON.parse(json.replaceAll("\\u003c", "<")));
      },
    });
    return null;
  },
}));
vi.mock("expo/fetch", () => ({
  fetch: async (url: string) => {
    harness.fetched.push(url);
    return new Response(new Uint8Array(4));
  },
}));
vi.mock("expo-file-system", () => ({ File: Object }));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "id" }));
vi.mock("./model-viewer-script", () => ({ modelViewerScript: () => "" }));
vi.mock("./ModelComposer", () => ({ ModelComposer: () => null }));
vi.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/EmptyState", () => ({
  EmptyState: (props: { onAction: () => void }) => {
    harness.emptyState = props;
    return null;
  },
}));
vi.mock("../../components/ui/Menu", () => ({
  Menu: (props: {
    title: string;
    children?: ReactNode;
    onPressAction: (event: { nativeEvent: { event: string } }) => void;
  }) => {
    harness.menus.set(props.title, props.onPressAction);
    return <div>{props.children}</div>;
  },
}));
vi.mock("../../components/ui/useBarInset", () => ({
  useContentTopInset: () => 0,
  useContentBottomInset: () => 0,
}));
vi.mock("../../i18n/formattingLocale", () => ({ useFormattingLocale: () => "en" }));
vi.mock("../../state/assets", () => ({ refreshAssetGrant: async () => null }));
vi.mock("../../state/use-composer-drafts", () => ({
  getComposerDraftSnapshot: () => ({ text: "", attachments: [] }),
  useComposerDraft: () => ({ text: "", attachments: [] }),
}));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({
    themeVariables: {
      "--color-model-canvas": "#000000",
      "--color-foreground": "#f5f5f5",
      "--color-primary": "#346bf1",
    },
  }),
}));
vi.mock("./modelNotes", () => ({
  addModelPin: (entry: unknown) => entry,
  draftModelAnnotations: () => [],
  draftModelNotes: () => null,
  editModelNote: () => true,
  editModelNoteText: (entry: unknown) => entry,
  modelNotesFile: (file: { path: string | null; attachmentKey: string }) =>
    file.path ?? file.attachmentKey,
  newModelNotesEntry: (input: Record<string, unknown>) => ({
    ...input,
    annotationId: "annotation",
    notes: [],
    nextNumber: 1,
    createdAt: "",
  }),
  sendComposerDraft: () => true,
  staleModelNotes: (entry: unknown) => entry,
  updateModelNotes: () => true,
  writeModelCapture: () => true,
}));

import { ModelFilePreview } from "./ModelFilePreview";

const view = { position: [1, 1, 1], target: [0, 0, 0] };
const summary = {
  format: "glb",
  meshes: 1,
  triangles: 12,
  size: [1, 1, 1],
  millimetresPerUnit: 1000,
};

let root: Root | null = null;
let container: HTMLElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  harness.commands.length = 0;
  harness.fetched.length = 0;
  harness.menus.clear();
  harness.webview = null;
  harness.emptyState = null;
});

function mount(props: {
  uri: string;
  draftKey?: string | null;
  onRetry?: () => void;
  initialView?: () => ModelCameraView | null;
  dockLead?: ReactNode;
}) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  const render = (uri: string) =>
    act(() =>
      root!.render(
        <ModelFilePreview
          name="bracket.glb"
          format="glb"
          uri={uri}
          environmentId={null}
          attachmentKey="bracket.glb"
          workspace={null}
          draftKey={props.draftKey ?? null}
          initialView={props.initialView?.() ?? null}
          onRetry={props.onRetry ?? (() => {})}
          dockLead={props.dockLead}
        />,
      ),
    );
  render(props.uri);
  return { render };
}

function page(event: Record<string, unknown>) {
  act(() => harness.webview!.onMessage({ nativeEvent: { data: JSON.stringify(event) } }));
}

const lastLoadId = () =>
  harness.commands.flatMap((command) => (command.type === "load" ? [command.id] : [])).at(-1);

it("keeps the camera a reload restored instead of snapping back to the picked preset", async () => {
  const { render } = mount({ uri: "https://env.test/a.glb" });
  page({ type: "ready" });
  page({ type: "loaded", id: lastLoadId(), revision: "r1", summary, view });
  act(() => harness.menus.get("Camera")!({ nativeEvent: { event: "top" } }));
  expect(harness.commands.at(-1)).toEqual({ type: "preset", preset: "top" });

  // A new signed URL for the changed file loads in place on the same page.
  render("https://env.test/b.glb");
  const reloadedFrom = harness.commands.length;
  page({ type: "loaded", id: lastLoadId(), revision: "r2", summary, view });
  const after = harness.commands.slice(reloadedFrom).map((command) => command.type);
  expect(after).not.toContain("preset");
  expect(after).not.toContain("view");
});

it("waits for a fresh URL after Retry instead of reloading the one that failed", async () => {
  const onRetry = vi.fn();
  const { render } = mount({ uri: "https://env.test/old.glb", onRetry });
  page({ type: "ready" });
  page({ type: "failed", id: lastLoadId(), code: "model-invalid" });
  expect(harness.emptyState).not.toBeNull();

  act(() => harness.emptyState!.onAction());
  expect(onRetry).toHaveBeenCalledOnce();
  const loadsBefore = harness.commands.filter((command) => command.type === "load").length;
  page({ type: "ready" });
  expect(harness.commands.filter((command) => command.type === "load")).toHaveLength(loadsBefore);

  render("https://env.test/fresh.glb");
  expect(harness.commands.filter((command) => command.type === "load")).toHaveLength(
    loadsBefore + 1,
  );
  await vi.waitFor(() => expect(harness.fetched.at(-1)).toBe("https://env.test/fresh.glb"));
  expect(harness.fetched.filter((url) => url === "https://env.test/old.glb")).toHaveLength(1);
});

it("keeps Capture view icon-only with and without a .blend mode switch", () => {
  const captureText = () => container!.querySelector('[aria-label="Capture view"]')!.textContent;
  mount({ uri: "https://env.test/a.glb", draftKey: "env:thread" });
  page({ type: "ready" });
  page({ type: "loaded", id: lastLoadId(), revision: "r1", summary, view });
  expect(captureText()).toBe("");
  act(() => root?.unmount());
  container?.remove();

  mount({ uri: "https://env.test/a.glb", draftKey: "env:thread", dockLead: <span>switch</span> });
  page({ type: "ready" });
  page({ type: "loaded", id: lastLoadId(), revision: "r1", summary, view });
  expect(captureText()).toBe("");
});

it("says when Capture view fails and offers Fit and another try", async () => {
  mount({ uri: "https://env.test/a.glb", draftKey: "env:thread" });
  page({ type: "ready" });
  page({ type: "loaded", id: lastLoadId(), revision: "r1", summary, view });
  act(() => container!.querySelector<HTMLButtonElement>('[aria-label="Capture view"]')!.click());
  const request = harness.commands.findLast((command) => command.type === "capture");
  expect(request).toBeDefined();
  // The capture reply settles a promise, so its state lands a microtask later.
  await act(async () =>
    harness.webview!.onMessage({
      nativeEvent: {
        data: JSON.stringify({
          type: "captured",
          requestId: (request as { requestId: number }).requestId,
          capture: null,
          view,
        }),
      },
    }),
  );
  expect(container!.textContent).toContain("The view could not be captured.");

  act(() =>
    container!.querySelector<HTMLButtonElement>('[aria-label="Fit the model in view"]')!.click(),
  );
  expect(harness.commands.at(-1)).toEqual({ type: "preset", preset: "fit" });
  act(() => container!.querySelector<HTMLButtonElement>('[aria-label="Capture again"]')!.click());
  expect(harness.commands.at(-1)?.type).toBe("capture");
});

it("moves to an Open view camera once, not again each time the route re-renders", () => {
  const saved: ModelCameraView = { position: [3, 2, 1], target: [0, 0, 0] };
  // The route parses `#view=` on every render, so each render hands over a new, equal camera.
  const { render } = mount({ uri: "https://env.test/a.glb", initialView: () => ({ ...saved }) });
  page({ type: "ready" });
  page({ type: "loaded", id: lastLoadId(), revision: "r1", summary, view });
  expect(harness.commands.filter((command) => command.type === "view")).toEqual([
    { type: "view", view: saved },
  ]);

  page({ type: "view", view: { position: [9, 9, 9], target: [0, 0, 0] } });
  render("https://env.test/a.glb");
  render("https://env.test/a.glb");
  expect(harness.commands.filter((command) => command.type === "view")).toHaveLength(1);
});
