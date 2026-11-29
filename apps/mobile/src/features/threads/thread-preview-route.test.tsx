import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

vi.mock("@react-navigation/native", async () => {
  const { createRequire } = await import("node:module");
  const requireNav = createRequire(
    createRequire(import.meta.url).resolve("@react-navigation/native/package.json"),
  );
  const core = requireNav("@react-navigation/core") as Record<string, unknown>;
  const routers = requireNav("@react-navigation/routers") as Record<string, unknown>;
  return {
    ...core,
    ...routers,
    NavigationContainer: core.BaseNavigationContainer,
    useNavigation: () => ({ dispatch: () => {} }),
  };
});

vi.mock("../../lib/useMobileNavigationTheme", () => ({
  useMobileNavigationTheme: () => ({}),
}));

import { ThreadPreviewRoute } from "./thread-preview-route";

it("updates the inner Thread route params when switching to another side chat", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };

  const renderPreview = (threadId: string) =>
    act(() => {
      root.render(
        <ThreadPreviewRoute environmentId="env-1" threadId={threadId}>
          {(route) => (
            <span data-testid="preview-thread">
              {`${route.params.environmentId}:${route.params.threadId}`}
            </span>
          )}
        </ThreadPreviewRoute>,
      );
    });

  renderPreview("side-chat-1");
  expect(container.textContent).toBe("env-1:side-chat-1");

  renderPreview("side-chat-2");
  expect(container.textContent).toBe("env-1:side-chat-2");

  renderPreview("side-chat-1");
  expect(container.textContent).toBe("env-1:side-chat-1");
});
