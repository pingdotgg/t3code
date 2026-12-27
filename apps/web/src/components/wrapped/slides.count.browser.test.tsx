import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import * as format from "./format";
import { Count } from "./slides";

it("keeps surrounding text stationary while counting up", async () => {
  await using screen = await render(
    <p style={{ fontSize: 48, fontWeight: 700, whiteSpace: "nowrap" }}>
      You spent{" "}
      <span data-testid="counter">
        <Count to={12345} ms={0} dur={120} fmt={(n) => format.dollars(n, "en-US")} />
      </span>{" "}
      <span data-testid="after">worth of agents.</span>
    </p>,
  );

  const counter = screen.getByTestId("counter").element();
  const visible = counter.querySelector(":scope > span > span:not([aria-hidden])")!;
  const after = screen.getByTestId("after").element();

  const initialCounterWidth = counter.getBoundingClientRect().width;
  const initialAfterLeft = after.getBoundingClientRect().left;

  await expect.poll(() => visible.textContent).toBe("$12,345");

  const finalCounterWidth = counter.getBoundingClientRect().width;
  const finalAfterLeft = after.getBoundingClientRect().left;

  expect(Math.abs(finalCounterWidth - initialCounterWidth)).toBeLessThan(0.5);
  expect(Math.abs(finalAfterLeft - initialAfterLeft)).toBeLessThan(0.5);
});

it("keeps surrounding text stationary while counting down", async () => {
  await using screen = await render(
    <p style={{ fontSize: 32, fontWeight: 600, whiteSpace: "nowrap" }}>
      Top{" "}
      <span data-testid="counter">
        <Count to={97} ms={0} dur={120} fmt={(out) => format.topPercent(100 - out, "en-US")} />
      </span>
      <span data-testid="after">. You outspent everyone.</span>
    </p>,
  );

  const counter = screen.getByTestId("counter").element();
  const visible = counter.querySelector(":scope > span > span:not([aria-hidden])")!;
  const after = screen.getByTestId("after").element();

  const initialCounterWidth = counter.getBoundingClientRect().width;
  const initialAfterLeft = after.getBoundingClientRect().left;

  await expect.poll(() => visible.textContent).toBe("3%");

  const finalCounterWidth = counter.getBoundingClientRect().width;
  const finalAfterLeft = after.getBoundingClientRect().left;

  expect(Math.abs(finalCounterWidth - initialCounterWidth)).toBeLessThan(0.5);
  expect(Math.abs(finalAfterLeft - initialAfterLeft)).toBeLessThan(0.5);
});
