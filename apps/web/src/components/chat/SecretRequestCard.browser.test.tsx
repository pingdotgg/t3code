import type { SecretRequestItem } from "@t3tools/client-runtime/secret-request";
import { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { render, stubGlobal } from "../../../test/render";

const state = vi.hoisted(() => ({ answer: vi.fn() }));
vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: () => false,
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.answer }));
vi.mock(import("../../state/server"), async (importOriginal) => {
  const actual = await importOriginal();
  const config = Atom.make(null);
  return {
    ...actual,
    serverEnvironment: { ...actual.serverEnvironment, configValueAtom: () => config },
  };
});

import { SecretRequestCard } from "./SecretRequestCard";

const environmentId = EnvironmentId.make("local");
const item: SecretRequestItem = {
  type: "secret_request",
  id: TurnItemId.make("request"),
  threadId: ThreadId.make("thread"),
  runId: null,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 0,
  status: "running",
  title: null,
  startedAt: null,
  completedAt: null,
  updatedAt: DateTime.makeUnsafe("2026-12-03T00:00:00Z"),
  label: "Example sign-in",
  reason: "Sign in to the test account",
  secretStatus: "pending",
  fields: [
    { name: "email", label: "Email", secret: false },
    { name: "password", label: "Password" },
  ],
};

it("fills only the masked field and waits for Save securely before sending", async () => {
  state.answer.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  const openMenu = vi.fn(async () => {
    const target = document.activeElement;
    expect(target).toBeInstanceOf(HTMLInputElement);
    expect(target).toHaveAttribute("type", "password");
    expect(target).toHaveAccessibleName("Password");
    document.execCommand("insertText", false, "fixture-password");
  });
  using _bridge = stubGlobal("desktopBridge", { showPasswordAutofillMenu: openMenu });
  await using screen = await render(
    <SecretRequestCard environmentId={environmentId} item={item} visibility="local" />,
  );

  await screen.getByRole("textbox", { name: "Email" }).fill("tester@example.test");
  await screen.getByRole("button", { name: "Show Password" }).click();
  await screen.getByRole("textbox", { name: "Password" }).fill("old-password");
  await screen.getByRole("button", { name: "Fill from Passwords" }).click();
  expect(openMenu).toHaveBeenCalledTimes(1);
  expect(state.answer).not.toHaveBeenCalled();
  await expect
    .element(screen.getByLabelText("Password", { exact: true }))
    .toHaveValue("fixture-password");
  await screen.getByRole("button", { name: "Save securely" }).click();
  expect(state.answer).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: {
      threadId: item.threadId,
      turnItemId: item.id,
      answer: {
        type: "save",
        values: { email: "tester@example.test", password: "fixture-password" },
      },
    },
  });
});

it("keeps manual entry available without the macOS bridge", async () => {
  using _bridge = stubGlobal("desktopBridge", undefined);
  await using screen = await render(
    <SecretRequestCard environmentId={environmentId} item={item} visibility="local" />,
  );
  await expect
    .element(screen.getByRole("button", { name: "Fill from Passwords" }))
    .not.toBeInTheDocument();
  await expect
    .element(screen.getByLabelText("Password", { exact: true }))
    .toHaveAttribute("type", "password");
});
