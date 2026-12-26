import type { DesktopUpdateState } from "@t3tools/contracts/ipc";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render, stubGlobal } from "../../../test/render";
import type { BetterT3Update } from "../../state/betterT3Update";
import { ToastProvider } from "../ui/toast";
import { SidebarUpdatePill } from "./SidebarUpdatePill";

const details = {
  changes: ["Loading images are light in light mode"],
  url: "https://github.com/example/app/compare/a...b",
};
const appUpdate: DesktopUpdateState = {
  enabled: true,
  status: "available",
  channel: "nightly",
  currentVersion: "0.0.50-nightly.1",
  hostArch: "arm64",
  appArch: "arm64",
  runningUnderArm64Translation: false,
  availableVersion: "0.0.50-nightly.2",
  downloadedVersion: null,
  releaseNotes: [
    { version: "0.0.50-nightly.2", items: ["Faster sidebar scrolling."], totalItems: 1 },
  ],
  omittedReleaseCount: 0,
  downloadPercent: null,
  checkedAt: null,
  message: null,
  errorContext: null,
  canRetry: false,
};

const upToDate: DesktopUpdateState = {
  ...appUpdate,
  status: "up-to-date",
  availableVersion: null,
  releaseNotes: [],
};

let appState = upToDate;
let emit: ((state: DesktopUpdateState) => void) | undefined;
/** One bridge for the whole file: the app subscribes to it once and stays subscribed. */
const bridge = {
  getUpdateState: async () => appState,
  onUpdateState: (listener: (state: DesktopUpdateState) => void) => {
    emit = listener;
    return () => {};
  },
  getLocalEnvironmentBootstraps: () => [],
};

/** The pill in the desktop app, with a helper that answers `update` and installs with `install`. */
async function setup({
  app = upToDate,
  update,
  install = async () => Response.json({ installed: true }),
}: {
  readonly app?: DesktopUpdateState;
  readonly update: BetterT3Update | null;
  readonly install?: () => Promise<Response>;
}) {
  appState = app;
  emit?.(app);
  const realFetch = window.fetch;
  const installs = vi.fn(install);
  const resources = new DisposableStack();
  resources.use(stubGlobal("desktopBridge", bridge));
  resources.use(
    stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).includes(":5734/frontend/update")) return realFetch(input, init);
      return init?.method === "POST" ? installs() : Promise.resolve(Response.json(update));
    }),
  );
  const screen = await render(
    <ToastProvider>
      <div className="flex w-64 pt-96">
        <SidebarUpdatePill />
      </div>
    </ToastProvider>,
  );
  return {
    screen,
    installs,
    [Symbol.asyncDispose]: async () => {
      await screen[Symbol.asyncDispose]();
      resources.dispose();
    },
  };
}

describe("Better T3 update button", () => {
  it("stays hidden with nothing to install", async () => {
    const update = { ready: null, next: null };
    await using test = await setup({ update });
    const { screen } = test;
    expect(screen.container.querySelector("button")).toBeNull();
  });

  it("shows what changed on hover, and installs on a press", async () => {
    const update = { ready: details, next: null };
    const { promise, resolve } = Promise.withResolvers<void>();
    await using test = await setup({
      update,
      install: async () => {
        await promise;
        return Response.json({ installed: true });
      },
    });
    const { screen } = test;
    await userEvent.hover(screen.getByRole("button", { name: "Update Better T3" }));
    await expect.element(page.getByText("Better T3 update ready")).toBeVisible();
    await expect.element(page.getByText(details.changes[0]!)).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Update Better T3" }));
    const busy = screen.getByRole("button", { name: "Updating Better T3…" });
    await expect.element(busy).toHaveAttribute("aria-disabled", "true");
    await expect.element(page.getByText("Better T3 update ready")).not.toBeInTheDocument();
    busy.element().dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(test.installs).toHaveBeenCalledOnce();
    resolve();
    await expect.element(screen.getByRole("button", { name: "Update Better T3" })).toBeVisible();
  });

  it("opens with the keyboard, and Tab reaches its link", async () => {
    const update = { ready: details, next: null };
    await using _test = await setup({ update });
    await userEvent.tab();
    await expect.element(page.getByText("Better T3 update ready")).toBeVisible();
    await userEvent.tab();
    await expect.element(page.getByRole("link", { name: "View changes on GitHub" })).toHaveFocus();
  });

  it("says why an install failed, and can be pressed again", async () => {
    const update = { ready: details, next: null };
    await using test = await setup({
      update,
      install: async () => Response.json({ error: "The download is damaged" }, { status: 409 }),
    });
    const { screen } = test;
    await userEvent.click(screen.getByRole("button", { name: "Update Better T3" }));
    await expect.element(page.getByText("The download is damaged").first()).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Update Better T3" })).toBeVisible();
  });
});

describe("Better T3 in the T3 Code release notes", () => {
  it.each([
    ["its changes when it updates too", details, "Updates together with T3 Code"],
    ["that it follows later", null, /Update coming soon/],
  ] as const)("says %s", async (_, next, text) => {
    const update = { ready: details, next: { details: next } };
    await using test = await setup({ app: appUpdate, update });
    const { screen } = test;
    await userEvent.hover(screen.getByRole("button", { name: /0.0.50-nightly.2/ }));
    await expect.element(page.getByText("Faster sidebar scrolling.")).toBeVisible();
    await expect.element(page.getByText(text)).toBeVisible();
    await expect.element(page.getByText(details.changes[0]!)).toHaveLength(next ? 1 : 0);
    expect(screen.container.querySelectorAll("button")).toHaveLength(1);
  });

  it("leaves other release notes as they are", async () => {
    const update = null;
    await using test = await setup({ app: appUpdate, update });
    const { screen } = test;
    await userEvent.hover(screen.getByRole("button", { name: /0.0.50-nightly.2/ }));
    await expect.element(page.getByText("Faster sidebar scrolling.")).toBeVisible();
    await expect.element(page.getByText("Better T3")).not.toBeInTheDocument();
  });
});
