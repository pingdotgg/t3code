import "~/index.css";

import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";

vi.mock(import("./slackSend"), () => ({ sendSlackMessage: {} as never }));

import { SlackComposer } from "./SlackComposer";
import type { SlackOutboxItem, SlackSendFailure } from "./slackOutbox.logic";

const failed = (id: string, reason: SlackSendFailure): SlackOutboxItem => ({
  id,
  text: "Ship it",
  sentAt: 1,
  state: "failed",
  reason,
});

function composer(props: Partial<Parameters<typeof SlackComposer>[0]> = {}) {
  const handlers = { onSend: vi.fn(), onRetry: vi.fn(), onDiscard: vi.fn() };
  return {
    handlers,
    ui: (
      <SlackComposer
        placement="page"
        isThread={false}
        recipient="Amara"
        items={[]}
        {...handlers}
        {...props}
      />
    ),
  };
}

it.each([
  [{ recipient: "Amara" }, "Message Amara", "Send"],
  [{ recipient: "#deploys" }, "Message #deploys", "Send"],
  [{ recipient: "" }, "Write a message", "Send"],
  [{ recipient: "#deploys", isThread: true }, "Reply in thread", "Reply"],
])("names the conversation in the placeholder for %o", async (props, placeholder, action) => {
  const { ui } = composer(props);
  await using screen = await render(ui);
  const textbox = screen.getByRole("textbox", { name: placeholder });
  await expect.element(textbox).toHaveAttribute("placeholder", placeholder);
  await expect.element(screen.getByRole("button", { name: action })).toBeDisabled();
});

it("sends the draft on Enter, clears it and stays ready for the next one", async () => {
  const { ui, handlers } = composer();
  await using screen = await render(ui);
  const textbox = screen.getByRole("textbox", { name: "Message Amara" });
  await userEvent.fill(textbox, "Ship it");
  await expect.element(screen.getByRole("button", { name: "Send" })).toBeEnabled();
  await userEvent.keyboard("{Enter}");
  expect(handlers.onSend).toHaveBeenCalledTimes(1);
  expect(handlers.onSend).toHaveBeenCalledWith("Ship it");
  await expect.element(textbox).toHaveValue("");
  await expect.element(textbox).toHaveFocus();
  await userEvent.keyboard("Next");
  await userEvent.keyboard("{Enter}");
  expect(handlers.onSend).toHaveBeenCalledTimes(2);
  expect(handlers.onSend).toHaveBeenLastCalledWith("Next");
});

it("adds a line on Shift+Enter, and sends nothing for blank text", async () => {
  const { ui, handlers } = composer();
  await using screen = await render(ui);
  const textbox = screen.getByRole("textbox", { name: "Message Amara" });
  await userEvent.fill(textbox, " ");
  await userEvent.keyboard("{Enter}");
  await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
  await expect.element(textbox).toHaveValue(" \n");
  await expect.element(screen.getByRole("button", { name: "Send" })).toBeDisabled();
  expect(handlers.onSend).not.toHaveBeenCalled();
});

it.each<[SlackSendFailure, string]>([
  [{ reason: "rate-limited", retryAfterSeconds: 1 }, "Slack is busy. Try again in 1 second."],
  [{ reason: "rate-limited", retryAfterSeconds: 30 }, "Slack is busy. Try again in 30 seconds."],
  [
    { reason: "rate-limited", retryAfterSeconds: undefined },
    "Slack is busy. Try again in a moment.",
  ],
  [{ reason: "unauthenticated", retryAfterSeconds: undefined }, "RuCode is signed out of Slack."],
  [
    { reason: "missing-tool", retryAfterSeconds: undefined },
    "RuCode can't find the Slack command on this machine.",
  ],
  [
    { reason: "missing-scope", retryAfterSeconds: undefined },
    "Slack hasn't given RuCode access to post here.",
  ],
  [{ reason: "not-found", retryAfterSeconds: undefined }, "Slack couldn't find this conversation."],
  [{ reason: "unavailable", retryAfterSeconds: undefined }, "Slack can't be reached right now."],
  [{ reason: "forbidden", retryAfterSeconds: undefined }, "This connection can only read Slack."],
  [{ reason: "failed", retryAfterSeconds: undefined }, "Slack refused the message."],
])("explains a message refused for %o", async (reason, text) => {
  const { ui } = composer({ items: [failed("a", reason)] });
  await using screen = await render(ui);
  const alert = screen.getByRole("alert");
  await expect.element(alert.getByText("Your reply to Amara wasn't sent")).toBeVisible();
  await expect.element(alert.getByText(text, { exact: true })).toBeInTheDocument();
});

it("says the message wasn't sent without a name while the conversation is unknown", async () => {
  const { ui } = composer({
    recipient: "",
    items: [failed("a", { reason: "failed", retryAfterSeconds: undefined })],
  });
  await using screen = await render(ui);
  await expect
    .element(screen.getByRole("alert").getByText("Your message wasn't sent"))
    .toBeVisible();
});

it("asks to check the conversation when Slack didn't confirm a message", async () => {
  const { ui } = composer({
    items: [{ id: "u", text: "Ship it", sentAt: 1, state: "unconfirmed", reason: null }],
  });
  await using screen = await render(ui);
  const alert = screen.getByRole("alert");
  await expect.element(alert.getByText("Slack didn't confirm this message")).toBeVisible();
  await expect
    .element(alert.getByText("Check the conversation before you retry.", { exact: true }))
    .toBeInTheDocument();
  expect(screen.getByText("Your reply to Amara wasn't sent").elements()).toHaveLength(0);
});

it("gives each message that wasn't sent its own Retry and Discard", async () => {
  const { ui, handlers } = composer({
    items: [
      failed("a", { reason: "failed", retryAfterSeconds: undefined }),
      { id: "u", text: "Later", sentAt: 2, state: "unconfirmed", reason: null },
    ],
  });
  await using screen = await render(ui);
  const alerts = screen.getByRole("alert");
  await expect.element(alerts.nth(1)).toBeVisible();
  await userEvent.click(alerts.nth(0).getByRole("button", { name: "Retry" }));
  await userEvent.click(alerts.nth(1).getByRole("button", { name: "Discard" }));
  expect(handlers.onRetry.mock.calls).toEqual([["a"]]);
  expect(handlers.onDiscard.mock.calls).toEqual([["u"]]);
});

it("shows no banner for messages that are sending or sent", async () => {
  const { ui } = composer({
    items: [
      { id: "s", text: "One", sentAt: 1, state: "sending", reason: null },
      {
        id: "t",
        text: "Two",
        sentAt: 2,
        state: "sent",
        reason: null,
        message: { ts: "1700000000.000100" as never, author: null, text: "Two", files: [] },
        confirmedAt: 3,
      },
    ],
  });
  await using screen = await render(ui);
  await expect.element(screen.getByRole("textbox", { name: "Message Amara" })).toBeVisible();
  expect(screen.getByRole("alert").elements()).toHaveLength(0);
});
