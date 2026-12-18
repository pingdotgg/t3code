import type { DesktopBridge, McpAuthCallbackResult } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { useMcpSignInDialog, type McpSignInStep } from "./McpSignInDialog";

const AUTH_URL =
  "https://accounts.example.com/authorize?response_type=code&client_id=test&redirect_uri=http%3A%2F%2F127.0.0.1%3A41234%2Fcallback&state=state-123";
const CALLBACK_URL = "http://127.0.0.1:41234/callback?code=ok-code&state=state-123";

function Harness(props: {
  readonly start: () => Promise<McpSignInStep<string | null>>;
  readonly complete: (callbackUrl: string) => Promise<McpSignInStep<unknown>>;
}) {
  const { begin, dialog } = useMcpSignInDialog({ server: "linear", ...props });
  return (
    <>
      <button type="button" onClick={() => void begin()}>
        Start sign-in
      </button>
      {dialog}
    </>
  );
}

async function setupDialog(
  onTestFinished: (fn: () => void) => void,
  overrides: {
    start?: () => Promise<McpSignInStep<string | null>>;
    complete?: (callbackUrl: string) => Promise<McpSignInStep<unknown>>;
  } = {},
) {
  const callback = Promise.withResolvers<McpAuthCallbackResult>();
  const receiveMcpAuthCallback = vi.fn(() => callback.promise);
  const cancelMcpAuthCallback = vi.fn(async () => undefined);
  const previousBridge = window.desktopBridge;
  window.desktopBridge = {
    receiveMcpAuthCallback,
    cancelMcpAuthCallback,
  } as unknown as DesktopBridge;
  onTestFinished(() => {
    if (previousBridge === undefined) delete window.desktopBridge;
    else window.desktopBridge = previousBridge;
  });

  const complete = vi.fn(overrides.complete ?? (async () => ({ ok: true as const, value: {} })));
  const screen = await render(
    <Harness
      start={overrides.start ?? (async () => ({ ok: true, value: AUTH_URL }))}
      complete={complete}
    />,
    { router: false },
  );
  return { screen, callback, receiveMcpAuthCallback, cancelMcpAuthCallback, complete };
}

describe("useMcpSignInDialog", () => {
  it("completes automatically when desktop catches the loopback callback", async ({
    onTestFinished,
  }) => {
    const ctx = await setupDialog(onTestFinished);
    await using _screen = ctx.screen;

    await userEvent.click(ctx.screen.getByRole("button", { name: "Start sign-in" }));
    await expect.element(page.getByText(/finish signing in automatically/i)).toBeVisible();
    expect(ctx.receiveMcpAuthCallback).toHaveBeenCalledWith(AUTH_URL);

    ctx.callback.resolve({ status: "received", callbackUrl: CALLBACK_URL });
    await vi.waitFor(() => expect(ctx.complete).toHaveBeenCalledWith(CALLBACK_URL));
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    expect(ctx.cancelMcpAuthCallback).not.toHaveBeenCalled();
  });

  it("falls back to manual paste when unavailable and cancels on close", async ({
    onTestFinished,
  }) => {
    const ctx = await setupDialog(onTestFinished);
    await using _screen = ctx.screen;

    await userEvent.click(ctx.screen.getByRole("button", { name: "Start sign-in" }));
    await expect.element(page.getByText(/finish signing in automatically/i)).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Cancel" }));
    expect(ctx.cancelMcpAuthCallback).toHaveBeenCalledWith(AUTH_URL);

    ctx.receiveMcpAuthCallback.mockImplementationOnce(async () => ({ status: "unavailable" }));
    await userEvent.click(ctx.screen.getByRole("button", { name: "Start sign-in" }));
    await expect.element(page.getByText(/opens a page that may not load/i)).toBeVisible();

    await userEvent.fill(
      page.getByRole("textbox", { name: "Address of the page your browser opened" }),
      CALLBACK_URL,
    );
    await userEvent.click(page.getByRole("button", { name: "Finish sign-in" }));
    await vi.waitFor(() => expect(ctx.complete).toHaveBeenCalledWith(CALLBACK_URL));
  });

  it("offers Try again when an automatic loopback callback fails token exchange", async ({
    onTestFinished,
  }) => {
    const ctx = await setupDialog(onTestFinished, {
      complete: async () => ({ ok: false, message: "The sign-in to linear was declined." }),
    });
    await using _screen = ctx.screen;

    await userEvent.click(ctx.screen.getByRole("button", { name: "Start sign-in" }));
    await expect.element(page.getByRole("dialog")).toBeVisible();
    ctx.callback.resolve({
      status: "received",
      callbackUrl: "http://127.0.0.1:41234/callback?error=access_denied&state=state-123",
    });
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("The sign-in to linear was declined.");
    await expect.element(page.getByRole("button", { name: "Try again" })).toBeVisible();
  });

  it("does not start a listener when unmounted before sign-in starts", async ({
    onTestFinished,
  }) => {
    const started = Promise.withResolvers<McpSignInStep<string | null>>();
    const start = vi.fn(() => started.promise);
    const ctx = await setupDialog(onTestFinished, { start });
    await using _screen = ctx.screen;

    await userEvent.click(ctx.screen.getByRole("button", { name: "Start sign-in" }));
    await vi.waitFor(() => expect(start).toHaveBeenCalled());
    await ctx.screen.unmount();
    await act(async () => {
      started.resolve({ ok: true, value: AUTH_URL });
      await started.promise;
    });
    expect(ctx.receiveMcpAuthCallback).not.toHaveBeenCalled();
  });

  it("ignores a manual submit while automatic completion is already in flight", async ({
    onTestFinished,
  }) => {
    const exchange = Promise.withResolvers<McpSignInStep<unknown>>();
    const ctx = await setupDialog(onTestFinished, { complete: () => exchange.promise });
    await using _screen = ctx.screen;

    await userEvent.click(ctx.screen.getByRole("button", { name: "Start sign-in" }));
    await userEvent.fill(
      page.getByRole("textbox", { name: "Address of the page your browser opened" }),
      CALLBACK_URL,
    );
    const submit = page
      .getByRole("button", { name: "Finish sign-in" })
      .element() as HTMLButtonElement;

    ctx.callback.resolve({ status: "received", callbackUrl: CALLBACK_URL });
    await ctx.callback.promise;
    // Submit before React commits the `finishing` phase from the automatic callback.
    submit.click();

    await vi.waitFor(() => expect(ctx.complete).toHaveBeenCalledTimes(1));
    await act(async () => {
      exchange.resolve({ ok: true, value: {} });
      await exchange.promise;
    });
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    expect(ctx.complete).toHaveBeenCalledTimes(1);
  });
});
