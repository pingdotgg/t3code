import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { Children, loaded, state } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => <>{children}</>,
  loaded: [] as string[],
  state: {
    emptyState: null as { title?: string; detail?: string; onAction?: () => void } | null,
    onAccess: null as ((available: boolean) => void) | null,
    onSubmit: null as ((url: string) => void) | null,
    onLoadError: null as
      | ((failure: {
          url: string;
          unsupported: boolean;
          description: string;
          debug?: string;
          cause?: "environment" | "port" | "outdated";
        }) => void)
      | null,
  },
}));

vi.mock("react-native", () => ({ View: Children }));
vi.mock("react-native-safe-area-context", () => ({ SafeAreaView: Children }));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({ goBack: vi.fn() }) }));
vi.mock("../../components/ui/AppText", () => ({ AppText: Children }));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../components/ui/EmptyState", () => ({
  EmptyState: (props: { title?: string; detail?: string; onAction?: () => void }) => {
    state.emptyState = props;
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
    bar: { onSubmit: (url: string) => void };
    children: (page: { topInset: number; onScrollDirection: () => void }) => ReactNode;
  }) => {
    state.onSubmit = props.bar.onSubmit;
    return <>{props.children({ topInset: 0, onScrollDirection: () => {} })}</>;
  },
}));
vi.mock("./TunnelWebView", () => ({
  TunnelWebView: (props: {
    url: string;
    onAccess?: (available: boolean) => void;
    onLoadError: (failure: {
      url: string;
      unsupported: boolean;
      description: string;
      debug?: string;
      cause?: "environment" | "port" | "outdated";
    }) => void;
  }) => {
    loaded.push(props.url);
    state.onAccess = props.onAccess ?? null;
    state.onLoadError = props.onLoadError;
    return null;
  },
}));

import { LocalPreviewRouteScreen } from "./LocalPreviewRouteScreen";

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

it("blames the port only for port-refused failures and clears stale cause state", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(document.createElement("div"));
  state.emptyState = null;

  try {
    act(() =>
      root.render(
        <LocalPreviewRouteScreen
          route={{ params: { environmentId: "env-1", url: "http://localhost:5173/app" } }}
        />,
      ),
    );

    const fail = (
      cause?: "environment" | "port" | "outdated",
    ): { title?: string; detail?: string; onAction?: () => void } | null => {
      state.emptyState = null;
      act(() => {
        state.onLoadError?.({
          url: "http://localhost:5173/app",
          unsupported: false,
          description: "Could not connect to the server.",
          debug: "NSURLErrorDomain -1004",
          cause,
        });
      });
      return state.emptyState;
    };

    expect(fail(undefined)).toMatchObject({
      title: "Can't reach localhost:5173",
      detail: "This page couldn't load. Try again.",
    });

    expect(fail("port")).toMatchObject({
      title: "Can't reach localhost:5173",
      detail:
        "Nothing is listening on port 5173 on the environment. Start the server there, then try again.",
    });

    expect(fail("environment")).toMatchObject({
      title: "Not connected to the environment",
    });

    expect(fail(undefined)).toMatchObject({
      title: "Can't reach localhost:5173",
      detail: "This page couldn't load. Try again.",
    });

    expect(fail("outdated")).toMatchObject({
      title: "Update T3 Code on the environment",
    });

    expect(fail(undefined)).toMatchObject({
      title: "Can't reach localhost:5173",
      detail: "This page couldn't load. Try again.",
    });

    act(() => {
      state.onAccess?.(false);
    });
    const disconnectedError = fail(undefined);
    expect(disconnectedError).toMatchObject({
      title: "Not connected to the environment",
    });

    // Retrying clears the earlier refused access so a local error without a new refusal stays neutral.
    const retry = disconnectedError?.onAction;
    expect(retry).toBeTypeOf("function");
    act(() => retry?.());
    expect(fail(undefined)).toMatchObject({
      title: "Can't reach localhost:5173",
      detail: "This page couldn't load. Try again.",
    });

    // Submitting a new URL clears the earlier refused access as well.
    act(() => {
      state.onAccess?.(false);
    });
    expect(fail(undefined)).toMatchObject({
      title: "Not connected to the environment",
    });
    act(() => {
      state.onSubmit?.("http://localhost:4173/app");
    });
    expect(fail(undefined)).toMatchObject({
      title: "Can't reach localhost:5173",
      detail: "This page couldn't load. Try again.",
    });

    // An explicit cause supersedes an earlier refused access.
    act(() => {
      state.onAccess?.(false);
    });
    expect(fail("port")).toMatchObject({
      title: "Can't reach localhost:5173",
      detail:
        "Nothing is listening on port 5173 on the environment. Start the server there, then try again.",
    });
    expect(fail(undefined)).toMatchObject({
      title: "Can't reach localhost:5173",
      detail: "This page couldn't load. Try again.",
    });
  } finally {
    act(() => root.unmount());
  }
});
