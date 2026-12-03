import { useState } from "react";
import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { AppearancePercentageSlider } from "./AppearancePercentageSlider";

it.each([
  { label: "Contrast", min: 50, max: 200, defaultValue: 100 },
  { label: "Glass opacity", min: 40, max: 100, defaultValue: 80 },
])("shows and announces the $label range and current value", async (props) => {
  function Fixture() {
    const [value, setValue] = useState(props.defaultValue);
    return (
      <AppearancePercentageSlider
        {...props}
        id="appearance-test"
        onValueChange={setValue}
        value={value}
      />
    );
  }

  await using screen = await render(<Fixture />);
  const slider = screen.getByRole("slider", { name: props.label });
  await expect.element(slider).toHaveAccessibleDescription(`Default: ${props.defaultValue}%`);
  await expect.element(slider).toHaveAttribute("aria-valuetext", `${props.defaultValue} percent`);
  await expect.element(slider).toHaveAttribute("min", String(props.min));
  await expect.element(slider).toHaveAttribute("max", String(props.max));
  await expect.element(screen.getByText(`${props.min}%`, { exact: true })).toBeVisible();
  await expect.element(screen.getByText(`${props.max}%`, { exact: true })).toBeVisible();

  await userEvent.tab();
  await expect.element(slider).toHaveFocus();
  await userEvent.keyboard("{End}");
  await expect.element(slider).toHaveAttribute("aria-valuetext", `${props.max} percent`);
  expect(screen.container.querySelector("output")?.textContent).toBe(`${props.max}%`);

  await userEvent.keyboard("{Home}");
  await expect.element(slider).toHaveAttribute("aria-valuetext", `${props.min} percent`);
  expect(screen.container.querySelector("output")?.textContent).toBe(`${props.min}%`);
});
