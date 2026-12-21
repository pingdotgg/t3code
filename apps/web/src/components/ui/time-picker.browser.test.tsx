import { DEFAULT_CLIENT_SETTINGS, type ClientSettings } from "@t3tools/contracts/settings";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { render } from "../../../test/render";
import { Dialog, DialogPopup, DialogTitle } from "./dialog";
import { TimePicker } from "./time-picker";

/** Replaces all client settings, so no test depends on the one before it. */
function setup(settings: Pick<ClientSettings, "timestampFormat"> & Partial<ClientSettings>) {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, ...settings });
  return vi.fn<(time: string) => void>();
}

function Example({ initial, onChange }: { initial: string; onChange: (time: string) => void }) {
  const [time, setTime] = useState(initial);
  return (
    <TimePicker
      aria-label="Start"
      value={time}
      onChange={(next) => {
        onChange(next);
        setTime(next);
      }}
    />
  );
}

const field = () => page.getByRole("textbox", { name: "Start" });
const clock = () => page.getByRole("button", { name: "Choose time" });
const dial = (name: string) => page.getByRole("slider", { name });

it("commits a typed time once, and unsets it for nonsense and for a cleared field", async () => {
  const onChange = setup({ timestampFormat: "12-hour" });
  await using _screen = await render(<Example initial="20:45" onChange={onChange} />);
  await expect.element(field()).toHaveValue("08:45 PM");

  await userEvent.fill(field(), "0915");
  expect(onChange).not.toHaveBeenCalled();
  await userEvent.keyboard("{Enter}");
  await expect.element(field()).toHaveValue("09:15 AM");

  await userEvent.fill(field(), "soon");
  await userEvent.tab();
  await expect.element(field()).toHaveValue("soon");
  await expect.element(field()).toHaveAttribute("aria-invalid", "true");

  await userEvent.clear(field());
  await userEvent.tab();
  await expect.element(field()).toHaveValue("");
  expect(onChange.mock.calls).toEqual([["09:15"], [""]]);
});

it("picks an hour and then a minute on the 24-hour dial, by pointer and by key", async () => {
  const onChange = setup({ timestampFormat: "24-hour" });
  await using _screen = await render(<Example initial="09:30" onChange={onChange} />);
  await clock().click();

  await expect.element(dial("Hour")).toHaveFocus();
  await expect.element(dial("Hour")).toHaveAttribute("aria-valuenow", "9");
  const { width } = dial("Hour").element().getBoundingClientRect();
  // Three o'clock on the inner ring is 15.
  await dial("Hour").click({ position: { x: width * 0.79, y: width * 0.5 } });
  await expect.element(field()).toHaveValue("15:30");

  await userEvent.keyboard("{ArrowRight}");
  await expect.element(dial("Minute")).toHaveAttribute("aria-valuenow", "31");
  await expect.element(field()).toHaveValue("15:31");
  // One commit for the click, on release, so a drag is not a write per minute passed.
  expect(onChange.mock.calls).toEqual([["15:30"], ["15:31"]]);

  await userEvent.keyboard("{Escape}");
  await clock().click();
  await expect.element(dial("Hour")).toHaveAttribute("aria-valuenow", "15");
});

it("moves through the digital lists with the arrow keys", async () => {
  const onChange = setup({ timestampFormat: "12-hour", timePickerStyle: "digital" });
  await using _screen = await render(<Example initial="12:59" onChange={onChange} />);
  await clock().click();
  const hours = page.getByRole("listbox", { name: "Hour" });
  await expect.element(hours.getByRole("option").first()).toHaveTextContent("12");
  await expect.element(hours.getByRole("option", { selected: true })).toHaveFocus();

  await userEvent.keyboard("{ArrowDown}");
  await expect.element(field()).toHaveValue("01:59 PM");
  await userEvent.keyboard("{ArrowRight}{ArrowUp}");
  await expect.element(field()).toHaveValue("01:58 PM");
  await userEvent.keyboard("{ArrowRight}{ArrowUp}");
  await expect.element(field()).toHaveValue("01:58 AM");
});

it("closes only the picker on Escape inside a dialog", async () => {
  const onChange = setup({ timestampFormat: "24-hour" });
  await using _screen = await render(
    <Dialog defaultOpen>
      <DialogPopup>
        <DialogTitle>Snooze</DialogTitle>
        <Example initial="09:30" onChange={onChange} />
      </DialogPopup>
    </Dialog>,
  );
  await clock().click();
  await dial("Hour").click();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("slider")).not.toBeInTheDocument();
  await expect.element(page.getByRole("dialog", { name: "Snooze" })).toBeVisible();
  await expect.element(clock()).toHaveFocus();
});

it("sets an unset time and closes the picker", async () => {
  const onChange = setup({ timestampFormat: "24-hour" });
  await using _screen = await render(<Example initial="" onChange={onChange} />);
  await clock().click();
  await page.getByRole("button", { name: "Set", exact: true }).click();
  await expect.element(field()).toHaveValue("00:00");
  await expect.element(dial("Hour")).not.toBeInTheDocument();
  await expect.element(clock()).toHaveFocus();
});

it("Now updates digital selections and clears unreadable text", async () => {
  setup({ timestampFormat: "24-hour", timePickerStyle: "digital" });
  vi.setSystemTime(new Date(2026, 10, 15, 16, 43));
  try {
    function Picker() {
      const [value, setValue] = useState("09:00");
      return <TimePicker aria-label="Start" value={value} onChange={setValue} onNow={() => {}} />;
    }
    await using _screen = await render(<Picker />);
    await userEvent.fill(field(), "nonsense");
    await clock().click();
    await page.getByRole("button", { name: "Now", exact: true }).click();
    await expect.element(field()).toHaveValue("16:43");
    await expect
      .element(page.getByRole("listbox", { name: "Hour" }).getByRole("option", { selected: true }))
      .toHaveTextContent("16");
    await expect
      .element(
        page.getByRole("listbox", { name: "Minute" }).getByRole("option", { selected: true }),
      )
      .toHaveTextContent("43");
  } finally {
    vi.useRealTimers();
  }
});
