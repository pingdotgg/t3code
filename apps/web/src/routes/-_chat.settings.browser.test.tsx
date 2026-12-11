import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import { SidebarProvider } from "../components/ui/sidebar";
import { Route } from "./_chat.settings";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

it("keeps the breadcrumb with the rendered page while the next route loads", async () => {
  const root = createRootRoute({ component: Outlet });
  const chat = createRoute({ getParentRoute: () => root, id: "_chat", component: Outlet });
  const settings = createRoute({
    getParentRoute: () => chat,
    path: "settings",
    component: Route.options.component!,
  });
  const pending = deferred();
  const loading = deferred();
  const general = createRoute({
    getParentRoute: () => settings,
    path: "general",
    component: () => <p>General body</p>,
  });
  const appearance = createRoute({
    getParentRoute: () => settings,
    path: "appearance",
    loader: () => {
      loading.resolve();
      return pending.promise;
    },
    component: () => <p>Appearance body</p>,
  });
  const router = createRouter({
    routeTree: root.addChildren([chat.addChildren([settings.addChildren([general, appearance])])]),
    history: createMemoryHistory({ initialEntries: ["/settings/general"] }),
    defaultPendingMs: Infinity,
  });
  await router.load();
  await using _screen = await render(
    <SidebarProvider>
      <RouterProvider router={router} />
    </SidebarProvider>,
    {
      // This test drives its own router and pending navigation.
      router: false,
    },
  );
  const breadcrumb = page.getByRole("navigation", { name: "Settings breadcrumb" });
  await expect.element(page.getByText("General body")).toBeVisible();

  const navigation = router.navigate({ to: "/settings/appearance" });
  try {
    await act(() => loading.promise);
    await expect.element(breadcrumb.getByText("General")).toBeVisible();
    await expect.element(page.getByText("General body")).toBeVisible();
  } finally {
    pending.resolve();
    await act(() => navigation);
  }

  await expect.element(breadcrumb.getByText("Appearance")).toBeVisible();
  await expect.element(page.getByText("Appearance body")).toBeVisible();
});
