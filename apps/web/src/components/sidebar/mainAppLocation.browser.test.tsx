import type { AnyRouter } from "@tanstack/react-router";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { startMainAppLocationTracking, useNavigateToMainApp } from "./mainAppLocation";

const THREAD_PATH = "/environment-one/thread-one";

function ReturnControls() {
  const navigateToMainApp = useNavigateToMainApp();
  return (
    <button type="button" onClick={() => void navigateToMainApp()}>
      Back to app
    </button>
  );
}

// The tracker records on onResolved, which the router emits only once React commits the page.
async function settled(router: AnyRouter, navigation: Promise<void>) {
  await navigation;
  await vi.waitFor(() =>
    expect(router.state.resolvedLocation?.href).toBe(router.state.location.href),
  );
}

describe("main app return location", () => {
  // Usage is a full page like Pull requests, so Back leaves it for the thread before it.
  it("returns from Usage to the thread it was opened from", async () => {
    await using screen = await render(<ReturnControls />, { router: THREAD_PATH });
    const router = screen.router!;
    using _tracking = { [Symbol.dispose]: startMainAppLocationTracking(router) };

    await settled(router, router.navigate({ href: "/usage" }));
    await userEvent.click(screen.getByRole("button", { name: "Back to app" }));
    await vi.waitFor(() => expect(router.state.location.pathname).toBe(THREAD_PATH));
  });

  // Client navigation drops the trailing slash; only a page load keeps it in the pathname.
  it("does not return Back to Usage loaded at its trailing-slash URL", async () => {
    await using screen = await render(<ReturnControls />, { router: "/usage/" });
    const router = screen.router!;
    using _tracking = { [Symbol.dispose]: startMainAppLocationTracking(router) };

    await userEvent.click(screen.getByRole("button", { name: "Back to app" }));
    await vi.waitFor(() => expect(router.state.location.pathname).not.toMatch(/^\/usage\/?$/));
  });

  it("does not return Back to a utility page loaded at its trailing-slash URL", async () => {
    await using screen = await render(<ReturnControls />, { router: "/workflows/" });
    const router = screen.router!;
    using _tracking = { [Symbol.dispose]: startMainAppLocationTracking(router) };
    await settled(router, router.navigate({ href: "/pull-requests" }));

    await userEvent.click(screen.getByRole("button", { name: "Back to app" }));
    await vi.waitFor(() => expect(router.state.location.pathname).not.toBe("/pull-requests"));
    expect(router.state.location.pathname).not.toMatch(/^\/workflows\/?$/);
  });

  it("leaves nested Settings for its Usage opener without adding a Back stop", async () => {
    await using screen = await render(<ReturnControls />, { router: THREAD_PATH });
    const router = screen.router!;
    using _tracking = { [Symbol.dispose]: startMainAppLocationTracking(router) };
    await settled(router, router.navigate({ href: "/usage" }));
    await settled(router, router.navigate({ href: "/settings/providers" }));
    await settled(router, router.navigate({ href: "/settings/providers?instanceId=codex" }));
    await userEvent.click(screen.getByRole("button", { name: "Back to app" }));
    await vi.waitFor(() => expect(router.state.location.pathname).toBe("/usage"));
    router.history.back();
    await vi.waitFor(() => expect(router.state.location.pathname).toBe(THREAD_PATH));
  });

  it("returns from Settings to the page before it, past the project importer", async () => {
    await using screen = await render(<ReturnControls />, { router: THREAD_PATH });
    const router = screen.router!;
    using _tracking = { [Symbol.dispose]: startMainAppLocationTracking(router) };

    await settled(router, router.navigate({ href: "/settings/projects" }));
    await settled(router, router.navigate({ href: "/welcome#projects:environment-one" }));
    // The importer's Back, as the /welcome route wires it.
    await settled(router, router.navigate({ to: "/settings/projects", replace: true }));
    await userEvent.click(screen.getByRole("button", { name: "Back to app" }));
    await vi.waitFor(() => expect(router.state.location.pathname).toBe(THREAD_PATH));
  });
});
