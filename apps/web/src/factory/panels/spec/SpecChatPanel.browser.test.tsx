import { page } from "vite-plus/test/browser";
import { expect, it, vi } from "vite-plus/test";

import syntheticStatus from "../../fixtures/factory-status.synthetic.json";
import { render } from "../../../../test/render";
import type { FactoryAction } from "../../actions";
import type { FactoryStatus } from "../../types";
import { SEND_PREFIX, SpecChatPanel, SpecChatView } from "../SpecChatPanel";
import { specDraftStorageKey } from "./specDraft";

const status = syntheticStatus as unknown as FactoryStatus;
const projectKey = status.projects[0]!.key;

const fakeAction = () => {
  const run = vi.fn(async (_input: { project: string; text: string }) => ({ ok: true }) as const);
  const action: FactoryAction<{ project: string; text: string }> = {
    available: true,
    pending: false,
    run,
  };
  return { action, run };
};

it("checklist 33: renders the house format and keeps a project draft", async () => {
  const key = specDraftStorageKey(projectKey);
  localStorage.removeItem(key);

  await using screen = await render(<SpecChatPanel status={status} now={1765814400000} />);

  for (const name of [
    "Goal",
    "Who it's for",
    "In scope",
    "Out of scope",
    "Acceptance checks",
    "Risks",
  ]) {
    expect(screen.getByRole("textbox", { name })).toBeTruthy();
  }
  await screen.getByRole("textbox", { name: "Goal" }).fill("Deliver the almanac");
  await screen.getByRole("button", { name: "Save draft locally" }).click();

  expect(JSON.parse(localStorage.getItem(key) ?? "{}")).toMatchObject({
    goal: "Deliver the almanac",
  });
  expect(screen.getByRole("heading", { name: "Spec chat" })).toBeTruthy();
});

it("checklist 34: keeps saving and sending disabled until the actions are available", async () => {
  await using screen = await render(<SpecChatPanel status={status} now={1765814400000} />);

  await expect.element(screen.getByRole("button", { name: "Send to Foreman" })).toBeDisabled();
  await expect.element(screen.getByRole("button", { name: "Save spec" })).toBeDisabled();
  expect(screen.getByText("Project saving unavailable")).toBeTruthy();
});

it("checklist 34: saves the spec per project and sends it with the plan-only line", async () => {
  localStorage.removeItem(specDraftStorageKey(projectKey));
  const save = fakeAction();
  const send = fakeAction();

  await using screen = await render(
    <SpecChatView status={status} saveAction={save.action} sendAction={send.action} />,
  );

  await screen.getByRole("textbox", { name: "Goal" }).fill("Ship it");
  await screen.getByRole("button", { name: "Save spec" }).click();
  expect(save.run).toHaveBeenCalledWith({
    project: projectKey,
    text: expect.stringContaining("Goal\nShip it"),
  });

  await screen.getByRole("button", { name: "Send to Foreman" }).click();
  expect(send.run).not.toHaveBeenCalled();
  const confirm = await page.getByRole("button", { name: "Confirm send" }).findElement();
  (confirm as HTMLElement).click();
  expect(send.run).toHaveBeenCalledTimes(1);
  const sent = send.run.mock.calls[0]![0];
  expect(sent.project).toBe(projectKey);
  expect(sent.text.startsWith(SEND_PREFIX)).toBe(true);
  expect(SEND_PREFIX).toBe("Plan it, don't build until I say build.");
  expect(sent.text).toContain("Goal\nShip it");
});
