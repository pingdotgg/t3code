import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { ScopedSwitch } from "./ScopedSwitch";
import { SettingsScopeProvider } from "./SettingsScopeContext";

it("turns a mixed setting on, then off when an older environment drops it", async () => {
  const saves: boolean[] = [];
  // Whether the selected environments disagree, as they report it after each save.
  const row = (mixed: boolean) => (
    <SettingsScopeProvider search={{}} onChange={() => {}}>
      <ScopedSwitch
        mixed={mixed}
        checked={false}
        onCheckedChange={(next) => saves.push(next)}
        aria-label="Default automatic pull"
      />
    </SettingsScopeProvider>
  );
  await using screen = await render(row(true));
  const toggle = screen.getByRole("switch");

  await userEvent.click(toggle);
  expect(saves).toEqual([true]);
  // The older environment dropped the unknown key, so the row is still mixed.
  await screen.rerender(row(true));
  await expect.element(toggle).toHaveAttribute("aria-checked", "mixed");
  await expect.element(toggle).toHaveAttribute("data-unchecked");

  await userEvent.click(toggle);
  await screen.rerender(row(false));

  expect(saves).toEqual([true, false]);
  await expect.element(toggle).toHaveAttribute("aria-checked", "false");
});
