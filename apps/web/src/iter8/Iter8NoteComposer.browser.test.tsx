import type { Iter8Intent } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../test/render";
import { Iter8NoteComposer } from "./Iter8NoteComposer";

type Submit = (note: { intent: Iter8Intent; body: string }) => Promise<boolean>;

function setup(overrides: { disabled?: boolean; onSubmit?: Submit } = {}) {
  const onSubmit = vi.fn<Submit>(overrides.onSubmit ?? (() => Promise.resolve(true)));
  const onCancel = vi.fn<() => void>();
  const ui = (
    <Iter8NoteComposer
      pathLabel="/plans"
      disabled={overrides.disabled ?? false}
      onSubmit={onSubmit}
      onCancel={onCancel}
    />
  );
  return { ui, onSubmit, onCancel };
}

const submitKeys = "{Control>}{Enter}{/Control}";

it("submits the chosen intent and the trimmed text, then clears the form once saved", async () => {
  const { ui, onSubmit } = setup();
  await using screen = await render(ui);
  await screen.getByRole("button", { name: "Question", exact: true }).click();
  const textbox = screen.getByRole("textbox", { name: "Note" });
  await textbox.fill("  Why two totals?  ");

  await screen.getByRole("button", { name: "Save note" }).click();

  expect(onSubmit).toHaveBeenCalledExactlyOnceWith({ intent: "question", body: "Why two totals?" });
  await expect.element(textbox).toHaveValue("");
  await expect.element(screen.getByRole("button", { name: "Save note" })).toBeDisabled();
  await expect
    .element(screen.getByRole("button", { name: "Fix", exact: true }))
    .toHaveAttribute("aria-pressed", "true");
});

it("names the path the note is about", async () => {
  const { ui } = setup();
  await using screen = await render(ui);
  await expect.element(screen.getByText("Note on /plans")).toBeVisible();
});

it("keeps the text and intent when the save did not go through, and submits again", async () => {
  const { ui, onSubmit } = setup({ onSubmit: () => Promise.resolve(false) });
  await using screen = await render(ui);
  await screen.getByRole("button", { name: "Change", exact: true }).click();
  const textbox = screen.getByRole("textbox", { name: "Note" });
  await textbox.fill("Align the totals");

  await screen.getByRole("button", { name: "Save note" }).click();
  await expect.element(textbox).toHaveValue("Align the totals");
  await expect
    .element(screen.getByRole("button", { name: "Change", exact: true }))
    .toHaveAttribute("aria-pressed", "true");
  await expect.element(screen.getByRole("button", { name: "Save note" })).toBeEnabled();

  onSubmit.mockResolvedValueOnce(true);
  await screen.getByRole("button", { name: "Save note" }).click();
  expect(onSubmit).toHaveBeenCalledTimes(2);
  expect(onSubmit).toHaveBeenLastCalledWith({ intent: "change", body: "Align the totals" });
  await expect.element(textbox).toHaveValue("");
});

it("keeps the text when the save outcome is unknown because it threw, and lets the reviewer retry", async () => {
  const { ui, onSubmit } = setup({ onSubmit: () => Promise.reject(new Error("connection lost")) });
  await using screen = await render(ui);
  const textbox = screen.getByRole("textbox", { name: "Note" });
  await textbox.fill("Shorten the heading");

  await screen.getByRole("button", { name: "Save note" }).click();
  await expect.element(textbox).toHaveValue("Shorten the heading");
  await expect.element(screen.getByRole("button", { name: "Save note" })).toBeEnabled();

  onSubmit.mockResolvedValueOnce(true);
  await screen.getByRole("button", { name: "Save note" }).click();
  expect(onSubmit).toHaveBeenCalledTimes(2);
  expect(onSubmit).toHaveBeenLastCalledWith({ intent: "fix", body: "Shorten the heading" });
  await expect.element(textbox).toHaveValue("");
});

it.each([
  { case: "empty", text: "" },
  { case: "only spaces", text: "   \n " },
])("cannot submit a note that is $case", async ({ text }) => {
  const { ui, onSubmit } = setup();
  await using screen = await render(ui);
  const textbox = screen.getByRole("textbox", { name: "Note" });
  if (text !== "") await textbox.fill(text);
  await expect.element(screen.getByRole("button", { name: "Save note" })).toBeDisabled();

  await textbox.click();
  await userEvent.keyboard(submitKeys);
  expect(onSubmit).not.toHaveBeenCalled();
});

it("disables submit and keeps the text while a save is in flight, then settles as saved", async () => {
  const pending = Promise.withResolvers<boolean>();
  const { ui, onSubmit } = setup({ onSubmit: () => pending.promise });
  await using screen = await render(ui);
  const textbox = screen.getByRole("textbox", { name: "Note" });
  await textbox.fill("Match the totals");

  await screen.getByRole("button", { name: "Save note" }).click();
  await expect.element(screen.getByRole("button", { name: "Saving…" })).toBeDisabled();
  await expect.element(textbox).toHaveValue("Match the totals");
  await expect.element(textbox).toHaveAttribute("readonly");
  await expect.element(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
  await textbox.click();
  await userEvent.keyboard(submitKeys);
  expect(onSubmit).toHaveBeenCalledOnce();

  await act(async () => {
    pending.resolve(true);
  });
  await expect.element(textbox).toHaveValue("");
  await expect.element(textbox).not.toHaveAttribute("readonly");
});

it("settles as not saved after an in-flight save fails, with the text intact", async () => {
  const pending = Promise.withResolvers<boolean>();
  const { ui } = setup({ onSubmit: () => pending.promise });
  await using screen = await render(ui);
  const textbox = screen.getByRole("textbox", { name: "Note" });
  await textbox.fill("Match the totals");
  await screen.getByRole("button", { name: "Save note" }).click();

  await act(async () => {
    pending.resolve(false);
  });
  await expect.element(textbox).toHaveValue("Match the totals");
  await expect.element(screen.getByRole("button", { name: "Save note" })).toBeEnabled();
});

it("submits with Ctrl+Enter without letting the dock send the round", async () => {
  const { ui, onSubmit } = setup();
  const outer = vi.fn<(event: { key: string; defaultPrevented: boolean }) => void>();
  await using screen = await render(
    <div onKeyDown={(event) => outer({ key: event.key, defaultPrevented: event.defaultPrevented })}>
      {ui}
    </div>,
  );
  const textbox = screen.getByRole("textbox", { name: "Note" });
  await textbox.fill("Match the totals");
  await textbox.click();

  await userEvent.keyboard(submitKeys);

  expect(onSubmit).toHaveBeenCalledExactlyOnceWith({ intent: "fix", body: "Match the totals" });
  const enterKeydowns = outer.mock.calls.filter(([event]) => event.key === "Enter");
  expect(enterKeydowns.length).toBeGreaterThan(0);
  expect(enterKeydowns.every(([event]) => event.defaultPrevented)).toBe(true);
});

it("cancels with Escape and keeps the key from reaching the dock", async () => {
  const { ui, onCancel, onSubmit } = setup();
  const outer = vi.fn<() => void>();
  await using screen = await render(<div onKeyDown={outer}>{ui}</div>);
  const textbox = screen.getByRole("textbox", { name: "Note" });
  await textbox.fill("Match the totals");
  await textbox.click();
  outer.mockClear();

  await userEvent.keyboard("{Escape}");

  expect(onCancel).toHaveBeenCalledOnce();
  expect(onSubmit).not.toHaveBeenCalled();
  expect(outer).not.toHaveBeenCalled();
});

it("cancels with the Cancel button", async () => {
  const { ui, onCancel } = setup();
  await using screen = await render(ui);
  await screen.getByRole("button", { name: "Cancel" }).click();
  expect(onCancel).toHaveBeenCalledOnce();
});

it("lets the reviewer keep writing while disabled but not submit", async () => {
  const { ui, onSubmit } = setup({ disabled: true });
  await using screen = await render(ui);
  const textbox = screen.getByRole("textbox", { name: "Note" });
  await textbox.fill("Match the totals");
  await expect.element(textbox).toHaveValue("Match the totals");
  await expect.element(screen.getByRole("button", { name: "Save note" })).toBeDisabled();

  await textbox.click();
  await userEvent.keyboard(submitKeys);
  expect(onSubmit).not.toHaveBeenCalled();
});
