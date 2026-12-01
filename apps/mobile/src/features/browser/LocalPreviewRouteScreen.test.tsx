import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { Children, loaded, webView, shown } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => <>{children}</>,
  loaded: [] as string[],
  webView: {} as { onLoadError?: (failure: LoadFailure) => void },
  shown: {} as { detail?: string },
}));

type LoadFailure = Parameters<ComponentProps<typeof TunnelWebView>["onLoadError"]>[0];

vi.mock("react-native", () => ({ View: Children }));
vi.mock("react-native-safe-area-context", () => ({ SafeAreaView: Children }));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({ goBack: vi.fn() }) }));
vi.mock("../../components/ui/AppText", () => ({ AppText: Children }));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../components/ui/EmptyState", () => ({
  EmptyState: ({ detail }: { detail?: string }) => {
    shown.detail = detail;
    return null;
  },
}));
vi.mock("../../state/entities", () => ({ useEnvironmentPreviewTunnelOff: () => false }));
vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({ presentationById: new Map() }),
}));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeVariables: {} }),
}));
vi.mock("./BrowserBar", () => ({
  BrowserChrome: (props: {
    children: (page: { topInset: number; onScrollDirection: () => void }) => ReactNode;
  }) => <>{props.children({ topInset: 0, onScrollDirection: () => {} })}</>,
}));
vi.mock("./TunnelWebView", () => ({
  TunnelWebView: ({ url, onLoadError }: ComponentProps<typeof TunnelWebView>) => {
    loaded.push(url);
    webView.onLoadError = onLoadError;
    return null;
  },
}));

import { LocalPreviewRouteScreen } from "./LocalPreviewRouteScreen";
import type { TunnelWebView } from "./TunnelWebView";

it("gives the webview only web addresses from the route, on open and on a later link", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(document.createElement("div"));
  const show = (url: string) => {
    loaded.length = 0;
    act(() =>
      root.render(<LocalPreviewRouteScreen route={{ params: { environmentId: "env-1", url } }} />),
    );
    return loaded.at(-1);
  };

  try {
    expect(show("http://0.0.0.0:5173/app")).toBe("http://localhost:5173/app");
    expect(show("javascript:document.title='x'")).toBe("");
    expect(show("https://example.com/docs")).toBe("https://example.com/docs");
    expect(show("file:///data/local/tmp/a.html")).toBe("");
    expect(show("intent://example.com#Intent;scheme=http;end")).toBe("");
  } finally {
    act(() => root.unmount());
  }
});

it("blames the environment's port only when the tunnel says nothing listens there", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(document.createElement("div"));
  act(() =>
    root.render(
      <LocalPreviewRouteScreen
        route={{ params: { environmentId: "env-1", url: "http://localhost:5391/" } }}
      />,
    ),
  );
  const fail = (cause: LoadFailure["cause"]) => {
    act(() => webView.onLoadError?.({ url: "", unsupported: false, description: "", cause }));
    return shown.detail;
  };

  try {
    expect(fail("port")).toBe(
      "Nothing is listening on port 5391 on the environment. Start the server there, then try again.",
    );
    expect(fail("device")).toBe(
      "The page never left this device, so the environment didn't see it. Try again.",
    );
    expect(fail(undefined)).toBe("The page didn't load from the environment. Try again.");
  } finally {
    act(() => root.unmount());
  }
});
