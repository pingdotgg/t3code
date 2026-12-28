import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type TeamRelayStatus } from "@t3tools/contracts/teamRelay";
import { useState } from "react";
import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { MessagingSignInCard, useMessagingSignInDismissed } from "./MessagingSignInCard";
import { messagingSignInPrompt } from "./messagingSignInPrompt.logic";

const environmentId = EnvironmentId.make("laptop");

const statusOf = (state: TeamRelayStatus["state"]): TeamRelayStatus => ({
  url: "wss://r.test/",
  pubkey: "a".repeat(64),
  state,
  identity: null,
  detail: null,
  permissions: null,
  googleNonces: null,
  complianceSession: null,
});

/** The prompt as the shell shows it, with buttons standing in for the server changing state. */
function Harness({ relay = true }: { readonly relay?: boolean }) {
  const [status, setStatus] = useState<TeamRelayStatus | null>(relay ? statusOf("unbound") : null);
  const prompt = messagingSignInPrompt({
    anyEnvironmentConnected: true,
    environmentId: relay ? environmentId : null,
    status,
    truSphereConfigured: true,
  });
  const dismissed = useMessagingSignInDismissed(status?.state === "connected");
  return (
    <>
      <button type="button" onClick={() => setStatus(statusOf("connected"))}>
        Server connects
      </button>
      <button type="button" onClick={() => setStatus(statusOf("unbound"))}>
        Server unbinds
      </button>
      <MessagingSignInCard
        prompt={prompt}
        variant="panel"
        dismissible
        dismissed={dismissed}
        signIn={<button type="button">Start TruSphere sign-in</button>}
      />
    </>
  );
}

const prompt = () => page.getByRole("region", { name: "Messaging sign-in" });

describe("Messaging sign-in prompt", () => {
  it("shows while unbound, goes once connected, and returns when unbound again", async () => {
    window.sessionStorage.clear();
    await using _screen = await render(<Harness />, { router: "/" });

    await expect.element(prompt()).toBeVisible();
    await expect.element(page.getByText("Sign in to Messaging")).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Start TruSphere sign-in" }))
      .toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "Server connects" }));
    await expect.element(prompt()).not.toBeInTheDocument();

    await userEvent.click(page.getByRole("button", { name: "Server unbinds" }));
    await expect.element(prompt()).toBeVisible();
  });

  it("hides for the session when dismissed, and asks again after signing in and out", async () => {
    window.sessionStorage.clear();
    await using _screen = await render(<Harness />, { router: "/" });

    await userEvent.click(page.getByRole("button", { name: "Hide until next time" }));
    await expect.element(prompt()).not.toBeInTheDocument();
    expect(window.localStorage.getItem("trucode:messaging-sign-in-dismissed:v1")).toBeNull();

    await userEvent.click(page.getByRole("button", { name: "Server connects" }));
    await userEvent.click(page.getByRole("button", { name: "Server unbinds" }));
    await expect.element(prompt()).toBeVisible();
  });

  it("says plainly when the server has no Messaging address, and links to Settings", async () => {
    await using _screen = await render(<Harness relay={false} />, { router: "/" });

    await expect.element(page.getByText(/no Messaging address set up/)).toBeVisible();
    await expect
      .element(page.getByRole("link", { name: "Open Settings → Messaging" }))
      .toHaveAttribute("href", "/settings/messaging");
  });
});
