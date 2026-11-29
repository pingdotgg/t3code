import { BotMcpConnectionId, BotSignInCardId, type BotSignInCard } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { BotSignInCardView, type BotSignInCardActions } from "./BotSignInCard";

const NOW = Date.parse("2026-11-28T10:00:00.000Z");

const card = (overrides: Partial<BotSignInCard> = {}): BotSignInCard => ({
  id: BotSignInCardId.make("card-1"),
  connectionId: BotMcpConnectionId.make("connection-1"),
  botId: null,
  threadId: null,
  serviceName: "Linear",
  providerDomain: "linear.app",
  state: "waiting",
  createdAt: "2026-11-28T09:59:00.000Z",
  expiresAt: "2026-11-28T10:02:05.000Z",
  completedAt: null,
  error: null,
  ...overrides,
});

const makeActions = () => ({
  onSignIn: vi.fn<BotSignInCardActions["onSignIn"]>(),
  onCancel: vi.fn<BotSignInCardActions["onCancel"]>(),
  onRetry: vi.fn<BotSignInCardActions["onRetry"]>(),
  onFinish: vi.fn<BotSignInCardActions["onFinish"]>(),
});

describe("BotSignInCardView", () => {
  it("offers sign-in and cancel while waiting, with the time left", async () => {
    const actions = makeActions();
    await using screen = await render(
      <BotSignInCardView card={card()} nowMs={NOW} busy={false} actions={actions} />,
    );

    await expect.element(screen.getByText("Sign in to Linear")).toBeVisible();
    await expect.element(screen.getByText("Opens linear.app. Expires in 2:05.")).toBeVisible();
    await screen.getByRole("button", { name: "Sign in" }).click();
    await screen.getByRole("button", { name: "Cancel" }).click();
    expect(actions.onSignIn).toHaveBeenCalledOnce();
    expect(actions.onCancel).toHaveBeenCalledOnce();
  });

  it("links the sign-in page it opened, in case a popup blocker stopped it", async () => {
    const actions = makeActions();
    const url = "https://linear.app/oauth/authorize?state=abc";
    await using screen = await render(
      <BotSignInCardView
        card={card()}
        nowMs={NOW}
        busy={false}
        actions={actions}
        signInUrl={url}
      />,
    );

    const link = screen.getByRole("link", { name: "Open sign-in page" });
    await expect.element(link).toHaveAttribute("href", url);
    await expect.element(link).toHaveAttribute("target", "_blank");
    await expect.element(link).toHaveAttribute("rel", "noopener noreferrer");
  });

  it("shows no sign-in link before the page is opened", async () => {
    await using screen = await render(
      <BotSignInCardView card={card()} nowMs={NOW} busy={false} actions={makeActions()} />,
    );

    await expect.element(screen.getByText("Sign in to Linear")).toBeVisible();
    await expect.element(screen.getByRole("link")).not.toBeInTheDocument();
  });

  it("finishes with a pasted callback URL", async () => {
    const actions = makeActions();
    await using screen = await render(
      <BotSignInCardView card={card()} nowMs={NOW} busy={false} actions={actions} />,
    );

    await screen.getByRole("button", { name: "Paste callback URL instead" }).click();
    await screen
      .getByRole("textbox", { name: "Callback URL" })
      .fill(" http://localhost/cb?code=1 ");
    await screen.getByRole("button", { name: "Finish" }).click();
    expect(actions.onFinish).toHaveBeenCalledWith("http://localhost/cb?code=1");
  });

  it("treats a waiting card past its deadline as expired", async () => {
    const actions = makeActions();
    await using screen = await render(
      <BotSignInCardView
        card={card()}
        nowMs={Date.parse("2026-11-28T10:05:00.000Z")}
        busy={false}
        actions={actions}
      />,
    );

    await expect.element(screen.getByText("Sign-in to Linear expired")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Sign in" })).not.toBeInTheDocument();
    await screen.getByRole("button", { name: "Try again" }).click();
    expect(actions.onRetry).toHaveBeenCalledOnce();
  });

  it.each([
    ["failed", "Sign-in to Linear failed"],
    ["cancelled", "Sign-in to Linear was cancelled"],
    ["expired", "Sign-in to Linear expired"],
  ] as const)("lets a %s card try again", async (state, title) => {
    const actions = makeActions();
    await using screen = await render(
      <BotSignInCardView
        card={card({ state, error: state === "failed" ? "The provider refused the code." : null })}
        nowMs={NOW}
        busy={false}
        actions={actions}
      />,
    );

    await expect.element(screen.getByText(title)).toBeVisible();
    if (state === "failed") {
      await expect.element(screen.getByText("The provider refused the code.")).toBeVisible();
    }
    await screen.getByRole("button", { name: "Try again" }).click();
    expect(actions.onRetry).toHaveBeenCalledOnce();
  });

  it("shows a connected card without actions", async () => {
    await using screen = await render(
      <BotSignInCardView
        card={card({ state: "connected", completedAt: "2026-11-28T10:01:00.000Z" })}
        nowMs={NOW}
        busy={false}
        actions={makeActions()}
      />,
    );

    await expect.element(screen.getByText("Connected to Linear")).toBeVisible();
    await expect.element(screen.getByRole("button")).not.toBeInTheDocument();
  });

  it("disables its actions while busy", async () => {
    await using screen = await render(
      <BotSignInCardView card={card()} nowMs={NOW} busy actions={makeActions()} />,
    );

    await expect.element(screen.getByRole("button", { name: "Sign in" })).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
  });
});
