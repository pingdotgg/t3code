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
  const { begin, dialog } = useMcpSignInDialog({
    server: "linear",
    start: props.start,
    complete: props.complete,
  });
  return (
    <>
      <button type="button" onClick={() => void begin()}>
        Start sign-in
      </button>
      {dialog}
    </>
  );
}

function installDesktopBridge(
  bridge: Pick<DesktopBridge, "receiveMcpAuthCallback" | "cancelMcpAuthCallback">,
  onTestFinished: (fn: () => void) => void,
) {
  const previousBridge = window.desktopBridge;
  window.desktopBridge = bridge as unknown as DesktopBridge;
  onTestFinished(() => {
    if (previousBridge === undefined) {
      delete window.desktopBridge;
    } else {
      window.desktopBridge = previousBridge;
    }
  });
}

describe("useMcpSignInDialog", () => {
  it("completes automatically when desktop catches the loopback callback", async ({
    onTestFinished,
  }) => {
    const callback = Promise.withResolvers<McpAuthCallbackResult>();
    const receiveMcpAuthCallback = vi.fn(() => callback.promise);
    const cancelMcpAuthCallback = vi.fn(async () => undefined);
    installDesktopBridge({ receiveMcpAuthCallback, cancelMcpAuthCallback }, onTestFinished);

    const complete = vi.fn(async () => ({ ok: true as const, value: {} }));
    await using screen = await render(
      <Harness start={async () => ({ ok: true, value: AUTH_URL })} complete={complete} />,
      // The sign-in dialog does not read or navigate routes.
      { router: false },
    );

    await userEvent.click(screen.getByRole("button", { name: "Start sign-in" }));
    await expect.element(page.getByText(/finish signing in automatically/i)).toBeVisible();
    expect(receiveMcpAuthCallback).toHaveBeenCalledWith(AUTH_URL);

    callback.resolve({ status: "received", callbackUrl: CALLBACK_URL });
    await vi.waitFor(() => {
      expect(complete).toHaveBeenCalledWith(CALLBACK_URL);
    });
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    expect(cancelMcpAuthCallback).not.toHaveBeenCalled();
  });

  it("falls back to manual paste when the port is unavailable and cancels the listener on close", async ({
    onTestFinished,
  }) => {
    const callback = Promise.withResolvers<McpAuthCallbackResult>();
    const receiveMcpAuthCallback = vi.fn(() => callback.promise);
    const cancelMcpAuthCallback = vi.fn(async () => undefined);
    installDesktopBridge({ receiveMcpAuthCallback, cancelMcpAuthCallback }, onTestFinished);

    const complete = vi.fn(async () => ({ ok: true as const, value: {} }));
    await using screen = await render(
      <Harness start={async () => ({ ok: true, value: AUTH_URL })} complete={complete} />,
      // The sign-in dialog does not read or navigate routes.
      { router: false },
    );

    await userEvent.click(screen.getByRole("button", { name: "Start sign-in" }));
    await expect.element(page.getByText(/finish signing in automatically/i)).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Cancel" }));
    expect(cancelMcpAuthCallback).toHaveBeenCalledWith(AUTH_URL);

    receiveMcpAuthCallback.mockImplementationOnce(async () => ({ status: "unavailable" }));
    await userEvent.click(screen.getByRole("button", { name: "Start sign-in" }));
    await expect.element(page.getByText(/opens a page that may not load/i)).toBeVisible();

    await userEvent.fill(
      page.getByRole("textbox", { name: "Address of the page your browser opened" }),
      CALLBACK_URL,
    );
    await userEvent.click(page.getByRole("button", { name: "Finish sign-in" }));
    await vi.waitFor(() => {
      expect(complete).toHaveBeenCalledWith(CALLBACK_URL);
    });
  });

  it("offers Try again when an automatic loopback callback fails token exchange", async ({
    onTestFinished,
  }) => {
    const callback = Promise.withResolvers<McpAuthCallbackResult>();
    installDesktopBridge(
      {
        receiveMcpAuthCallback: vi.fn(() => callback.promise),
        cancelMcpAuthCallback: vi.fn(async () => undefined),
      },
      onTestFinished,
    );

    await using screen = await render(
      <Harness
        start={async () => ({ ok: true, value: AUTH_URL })}
        complete={async () => ({ ok: false, message: "The sign-in to linear was declined." })}
      />,
      // The sign-in dialog does not read or navigate routes.
      { router: false },
    );

    await userEvent.click(screen.getByRole("button", { name: "Start sign-in" }));
    await expect.element(page.getByRole("dialog")).toBeVisible();

    callback.resolve({
      status: "received",
      callbackUrl: "http://127.0.0.1:41234/callback?error=access_denied&state=state-123",
    });
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("The sign-in to linear was declined.");
    await expect.element(page.getByRole("button", { name: "Try again" })).toBeVisible();
  });

  it("does not start a listener when the dialog unmounts before sign-in starts", async ({
    onTestFinished,
  }) => {
    const receiveMcpAuthCallback = vi.fn(() => new Promise<McpAuthCallbackResult>(() => {}));
    installDesktopBridge(
      { receiveMcpAuthCallback, cancelMcpAuthCallback: vi.fn(async () => undefined) },
      onTestFinished,
    );
    const started = Promise.withResolvers<McpSignInStep<string | null>>();
    const start = vi.fn(() => started.promise);

    await using screen = await render(
      <Harness start={start} complete={async () => ({ ok: true, value: {} })} />,
      // The sign-in dialog does not read or navigate routes.
      { router: false },
    );

    await userEvent.click(screen.getByRole("button", { name: "Start sign-in" }));
    await vi.waitFor(() => expect(start).toHaveBeenCalled());
    await screen.unmount();
    await act(async () => {
      started.resolve({ ok: true, value: AUTH_URL });
      await started.promise;
    });
    expect(receiveMcpAuthCallback).not.toHaveBeenCalled();
  });

  it("ignores a manual submit while automatic completion is already in flight", async ({
    onTestFinished,
  }) => {
    const callback = Promise.withResolvers<McpAuthCallbackResult>();
    installDesktopBridge(
      {
        receiveMcpAuthCallback: vi.fn(() => callback.promise),
        cancelMcpAuthCallback: vi.fn(async () => undefined),
      },
      onTestFinished,
    );
    const exchange = Promise.withResolvers<McpSignInStep<unknown>>();
    const complete = vi.fn(() => exchange.promise);

    await using screen = await render(
      <Harness start={async () => ({ ok: true, value: AUTH_URL })} complete={complete} />,
      // The sign-in dialog does not read or navigate routes.
      { router: false },
    );

    await userEvent.click(screen.getByRole("button", { name: "Start sign-in" }));
    await userEvent.fill(
      page.getByRole("textbox", { name: "Address of the page your browser opened" }),
      CALLBACK_URL,
    );
    const submit = page
      .getByRole("button", { name: "Finish sign-in" })
      .element() as HTMLButtonElement;

    callback.resolve({ status: "received", callbackUrl: CALLBACK_URL });
    await callback.promise;
    // Submit before React commits the `finishing` phase from the automatic callback.
    submit.click();

    await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(1));
    await act(async () => {
      exchange.resolve({ ok: true, value: {} });
      await exchange.promise;
    });
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    expect(complete).toHaveBeenCalledTimes(1);
  });
});
