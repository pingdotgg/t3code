import { expect, it } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { fakeTimers, render } from "../../test/render";
import { CustomSnoozeDialog } from "./CustomSnoozeDialog";
import { requestCustomSnooze } from "./customSnoozeDialogStore";

// userEvent inserts non-US characters as text, which skips the key events a real layout sends.
async function pressDigits(digits: string) {
  for (const key of digits) {
    await cdp().send("Input.dispatchKeyEvent", { type: "keyDown", key, text: key });
    await cdp().send("Input.dispatchKeyEvent", { type: "keyUp", key });
  }
}

it.each([
  ["ASCII", "0930"],
  ["Persian", "۰۹۳۰"],
  ["Arabic-Indic", "٠٩٣٠"],
])("custom snooze takes a time typed with %s digits", async (_name, digits) => {
  // The field opens an hour from now, so a morning clock keeps a 12-hour field on AM.
  using _clock = fakeTimers({ now: new Date(2027, 0, 15, 8) });
  const choice = requestCustomSnooze();
  await using _screen = await render(<CustomSnoozeDialog />, { router: "/" });

  const time = page.getByLabelText("Time", { exact: true });
  await expect.element(time).toBeVisible();
  (time.element() as HTMLElement).focus();
  await pressDigits(digits);
  await userEvent.keyboard("{Enter}");

  const wake = new Date((await choice)!.snoozedUntil);
  expect([wake.getHours(), wake.getMinutes()]).toEqual([9, 30]);
});
