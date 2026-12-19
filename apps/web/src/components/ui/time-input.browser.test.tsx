import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { TimeInput } from "./time-input";

function TimeForm(props: { onSubmit: (time: string) => void }) {
  const [time, setTime] = useState("09:00");
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (time) props.onSubmit(time);
      }}
    >
      <TimeInput aria-label="Time" value={time} onValueChange={setTime} />
      <button type="submit">Save</button>
    </form>
  );
}

it("submits an edited time with one Enter", async () => {
  const onSubmit = vi.fn();
  await using screen = await render(<TimeForm onSubmit={onSubmit} />);
  const field = screen.getByRole("textbox", { name: "Time" });

  await userEvent.fill(field, "1430");
  await userEvent.keyboard("{Enter}");
  expect(onSubmit).toHaveBeenCalledExactlyOnceWith("14:30");

  onSubmit.mockClear();
  await userEvent.fill(field, "25:75");
  await userEvent.keyboard("{Enter}");
  expect(onSubmit).not.toHaveBeenCalled();
});
