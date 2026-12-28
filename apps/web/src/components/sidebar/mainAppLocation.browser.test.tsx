import type { AnyRouter } from "@tanstack/react-router";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import {
  appSectionHref,
  isShellLessPage,
  isStudioWindowPage,
  startMainAppLocationTracking,
  useCloseAppModal,
  useNavigateToMainApp,
} from "./mainAppLocation";

const THREAD_PATH = "/environment-one/thread-one";

function ReturnControls() {
  const closeAppModal = useCloseAppModal();
  const navigateToMainApp = useNavigateToMainApp();
  return (
    <>
      <button type="button" onClick={() => void closeAppModal()}>
        Close modal
      </button>
      <button type="button" onClick={() => void navigateToMainApp()}>
        Back to app
      </button>
    </>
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
  it("treats only the exact /studio page as the shell-less Studio window", () => {
    expect(isStudioWindowPage("/studio")).toBe(true);
    expect(isShellLessPage("/studio")).toBe(true);
    for (const pathname of ["/", "/studios", "/studio/x", "/pair"]) {
      expect(isStudioWindowPage(pathname)).toBe(false);
    }
  });

  it("closes Usage without leaving the current document when the app started with history", async () => {
    await using screen = await render(<ReturnControls />, { router: "/" });
    const router = screen.router!;
    await settled(router, router.navigate({ href: THREAD_PATH }));
    using _tracking = { [Symbol.dispose]: startMainAppLocationTracking(router) };
    using go = vi.spyOn(router.history, "go");

    await settled(router, router.navigate({ href: "/usage" }));
    await userEvent.click(screen.getByRole("button", { name: "Close modal" }));
    await vi.waitFor(() => expect(router.state.location.pathname).toBe(THREAD_PATH));
    // Only the thread's own entry, never the entry before this document.
    expect(go.mock.calls).toEqual([[-1]]);
  });

  // Client navigation drops the trailing slash; only a page load keeps it in the pathname.
  it("closes Usage loaded at its trailing-slash URL", async () => {
    await using screen = await render(<ReturnControls />, { router: "/usage/" });
    const router = screen.router!;
    using _tracking = { [Symbol.dispose]: startMainAppLocationTracking(router) };

    await userEvent.click(screen.getByRole("button", { name: "Close modal" }));
    await vi.waitFor(() => expect(router.state.location.pathname).not.toMatch(/^\/usage\/?$/));
  });

  it("keeps the thread, conversation and bot when switching sections or finishing setup", async () => {
    await using screen = await render(<ReturnControls />, { router: "/" });
    const router = screen.router!;
    using _tracking = { [Symbol.dispose]: startMainAppLocationTracking(router) };
    await settled(router, router.navigate({ href: THREAD_PATH }));
    await settled(router, router.navigate({ href: "/messaging/chat?c=g%3Adm-1" }));
    const conversation = router.state.location.href;
    await settled(router, router.navigate({ href: "/bots/environment-one/bot-one" }));
    await settled(router, router.navigate({ href: "/welcome" }));

    expect(appSectionHref("code")).toBe(THREAD_PATH);
    expect(appSectionHref("messaging")).toBe(conversation);
    expect(appSectionHref("bots")).toBe("/bots/environment-one/bot-one");
    await settled(router, router.navigate({ href: THREAD_PATH }));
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

  it("closes Settings opened over agent sign-in approval to the page before it", async () => {
    await using screen = await render(<ReturnControls />, { router: THREAD_PATH });
    const router = screen.router!;
    using _tracking = { [Symbol.dispose]: startMainAppLocationTracking(router) };

    await settled(router, router.navigate({ href: "/approve-agent" }));
    await settled(router, router.navigate({ href: "/settings/general" }));
    await userEvent.click(screen.getByRole("button", { name: "Close modal" }));
    await vi.waitFor(() => expect(router.state.location.pathname).toBe(THREAD_PATH));
  });

  it("closes Settings to the page before it after Back from the Settings project importer", async () => {
    await using screen = await render(<ReturnControls />, { router: THREAD_PATH });
    const router = screen.router!;
    using _tracking = { [Symbol.dispose]: startMainAppLocationTracking(router) };

    await settled(router, router.navigate({ href: "/settings/projects" }));
    await settled(router, router.navigate({ href: "/welcome#projects:environment-one" }));
    // The importer's Back, as the /welcome route wires it.
    await settled(router, router.navigate({ to: "/settings/projects", replace: true }));
    await userEvent.click(screen.getByRole("button", { name: "Close modal" }));
    await vi.waitFor(() => expect(router.state.location.pathname).toBe(THREAD_PATH));
  });

  it("closes Settings to the page before it after history back from the Settings project importer", async () => {
    await using screen = await render(<ReturnControls />, { router: THREAD_PATH });
    const router = screen.router!;
    using _tracking = { [Symbol.dispose]: startMainAppLocationTracking(router) };

    await settled(router, router.navigate({ href: "/settings/projects" }));
    await settled(router, router.navigate({ href: "/welcome#projects:environment-one" }));
    router.history.back();
    await vi.waitFor(() =>
      expect(router.state.resolvedLocation?.pathname).toBe("/settings/projects"),
    );
    await userEvent.click(screen.getByRole("button", { name: "Close modal" }));
    await vi.waitFor(() => expect(router.state.location.pathname).toBe(THREAD_PATH));
  });

  it("leaves no stop on Settings for history back after Start from the Settings importer", async () => {
    await using screen = await render(<ReturnControls />, { router: THREAD_PATH });
    const router = screen.router!;
    using _tracking = { [Symbol.dispose]: startMainAppLocationTracking(router) };

    await settled(router, router.navigate({ href: "/settings/about" }));
    await settled(router, router.navigate({ href: "/welcome#agents:environment-one" }));
    // The importer's Start, as the /welcome route's onDone wires it.
    await settled(router, router.navigate({ to: "/", replace: true }));
    router.history.back();
    await vi.waitFor(() => expect(router.state.resolvedLocation?.pathname).toBe(THREAD_PATH));
  });

  it("closes Settings after Back from a project importer that has no page before it", async () => {
    await using screen = await render(<ReturnControls />, {
      router: "/welcome#projects:environment-one",
    });
    const router = screen.router!;
    using _tracking = { [Symbol.dispose]: startMainAppLocationTracking(router) };

    await settled(router, router.navigate({ to: "/settings/projects", replace: true }));
    await userEvent.click(screen.getByRole("button", { name: "Close modal" }));
    await vi.waitFor(() => expect(router.state.location.pathname).toBe("/"));
  });

  it("closes Settings opened over the Settings project importer back to the importer", async () => {
    const importerHref = "/welcome#projects:environment-one";
    await using screen = await render(<ReturnControls />, { router: THREAD_PATH });
    const router = screen.router!;
    using _tracking = { [Symbol.dispose]: startMainAppLocationTracking(router) };

    await settled(router, router.navigate({ href: "/settings/projects" }));
    await settled(router, router.navigate({ href: importerHref }));
    await settled(router, router.navigate({ href: "/settings/providers" }));
    await userEvent.click(screen.getByRole("button", { name: "Close modal" }));
    await vi.waitFor(() => expect(router.state.location.href).toBe(importerHref));
  });

  it("leaves no stop on Settings for history back after it closes", async () => {
    const otherThreadPath = "/environment-one/thread-two";
    await using screen = await render(<ReturnControls />, { router: THREAD_PATH });
    const router = screen.router!;
    using _tracking = { [Symbol.dispose]: startMainAppLocationTracking(router) };

    await settled(router, router.navigate({ href: otherThreadPath }));
    await settled(router, router.navigate({ href: "/settings/general" }));
    await userEvent.click(screen.getByRole("button", { name: "Close modal" }));
    await vi.waitFor(() => expect(router.state.location.pathname).toBe(otherThreadPath));

    router.history.forward();
    await vi.waitFor(() => expect(router.state.location.pathname).toBe(otherThreadPath));
    router.history.back();
    await vi.waitFor(() => expect(router.state.location.pathname).toBe(THREAD_PATH));
    router.history.forward();
    await vi.waitFor(() => expect(router.state.location.pathname).toBe(otherThreadPath));
    router.history.forward();
    await vi.waitFor(() => expect(router.state.location.pathname).toBe(otherThreadPath));
  });
});

describe("a saved extension section", () => {
  function availability() {
    let available = false;
    const listeners = new Set<() => void>();
    return {
      isExtensionAvailable: () => available,
      subscribeExtension: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      arrive: () => {
        available = true;
        for (const listener of listeners) listener();
      },
    };
  }

  it("is kept while the add-on loads, then reopened", async () => {
    localStorage.setItem("trucode:last-app-section:v1", "extension");
    using _restore = {
      [Symbol.dispose]: () => localStorage.removeItem("trucode:last-app-section:v1"),
    };
    await using screen = await render(<ReturnControls />, { router: "/" });
    const router = screen.router!;
    const extension = availability();
    const opened: Array<string> = [];
    using _tracking = {
      [Symbol.dispose]: startMainAppLocationTracking(router, {
        ...extension,
        onInitialSection: (section) => opened.push(section),
      }),
    };
    expect(localStorage.getItem("trucode:last-app-section:v1")).toBe("extension");

    extension.arrive();
    expect(opened).toEqual(["extension"]);
  });

  it("gives way when the person goes elsewhere before the add-on loads", async () => {
    localStorage.setItem("trucode:last-app-section:v1", "extension");
    using _restore = {
      [Symbol.dispose]: () => localStorage.removeItem("trucode:last-app-section:v1"),
    };
    await using screen = await render(<ReturnControls />, { router: "/" });
    const router = screen.router!;
    const extension = availability();
    const opened: Array<string> = [];
    using _tracking = {
      [Symbol.dispose]: startMainAppLocationTracking(router, {
        ...extension,
        onInitialSection: (section) => opened.push(section),
      }),
    };
    await settled(router, router.navigate({ href: "/messaging/chat" }));
    extension.arrive();
    expect(opened).toEqual([]);
    expect(localStorage.getItem("trucode:last-app-section:v1")).toBe("messaging");
  });
});
