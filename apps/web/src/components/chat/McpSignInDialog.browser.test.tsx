import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { type McpSignInStep, useMcpSignInDialog } from "./McpSignInDialog";

vi.mock(import("../ui/toast"), async (importOriginal) => ({
  ...(await importOriginal()),
  toastManager: { add: vi.fn() } as never,
}));

function Harness(props: {
  readonly complete: (callbackUrl: string) => Promise<McpSignInStep<unknown>>;
  readonly completeFinishedInBrowser?: () => Promise<McpSignInStep<unknown>>;
}) {
  const { begin, dialog } = useMcpSignInDialog({
    server: "linear",
    start: async () => ({ ok: true, value: "https://linear.example/authorize" }),
    complete: props.complete,
    ...(props.completeFinishedInBrowser === undefined
      ? {}
      : { completeFinishedInBrowser: props.completeFinishedInBrowser }),
  });
  return (
    <>
      <button type="button" onClick={() => void begin()}>
        Begin
      </button>
      {dialog}
    </>
  );
}

const finish = () => page.getByRole("button", { name: "Finish sign-in" });

describe("useMcpSignInDialog", () => {
  it("finishes with no address when the browser already finished the sign-in", async () => {
    const complete = vi.fn(async () => ({ ok: true as const, value: null }));
    const finishedInBrowser = vi
      .fn<() => Promise<McpSignInStep<unknown>>>()
      .mockResolvedValueOnce({ ok: false, message: "linear isn't signed in yet." })
      .mockResolvedValueOnce({ ok: true, value: null });
    await using _ = await render(
      <Harness complete={complete} completeFinishedInBrowser={finishedInBrowser} />,
    );
    await page.getByRole("button", { name: "Begin" }).click();
    await expect.element(finish()).toBeEnabled();

    // Too early: the dialog says so and keeps the sign-in open.
    await finish().click();
    await expect.element(page.getByText("linear isn't signed in yet.")).toBeInTheDocument();
    await expect.element(finish()).toBeEnabled();

    await finish().click();
    expect(finishedInBrowser).toHaveBeenCalledTimes(2);
    expect(complete).not.toHaveBeenCalled();
    await expect.element(finish()).not.toBeInTheDocument();
  });

  it("still takes a pasted address after finishing with none failed", async () => {
    const complete = vi.fn(async (_url: string) => ({ ok: true as const, value: null }));
    const finishedInBrowser = vi.fn(async () => ({
      ok: false as const,
      message: "linear isn't signed in yet.",
    }));
    await using _ = await render(
      <Harness complete={complete} completeFinishedInBrowser={finishedInBrowser} />,
    );
    await page.getByRole("button", { name: "Begin" }).click();
    await finish().click();
    await expect.element(page.getByRole("alert")).toBeInTheDocument();

    await userEvent.fill(page.getByRole("textbox"), "http://127.0.0.1:4000/callback?code=c");
    await finish().click();
    expect(complete).toHaveBeenCalledWith("http://127.0.0.1:4000/callback?code=c");
    await expect.element(finish()).not.toBeInTheDocument();
  });

  it("needs the address when the caller can't finish without one", async () => {
    const complete = vi.fn(async (_url: string) => ({ ok: true as const, value: null }));
    await using _ = await render(<Harness complete={complete} />);
    await page.getByRole("button", { name: "Begin" }).click();
    await expect.element(finish()).toBeDisabled();
    await expect
      .element(page.getByText("leave this empty and finish", { exact: false }))
      .not.toBeInTheDocument();
  });
});
