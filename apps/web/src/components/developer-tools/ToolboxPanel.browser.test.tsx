import "~/index.css";
import { page, userEvent } from "vite-plus/test/browser";
import { expect, it, vi } from "vite-plus/test";
import { act, fakeTimers, render } from "../../../test/render";
import { ToolboxButton } from "./ToolboxButton";
import { ToolboxPanel } from "./ToolboxPanel";
import { useToolbox } from "./toolboxStore";

const uuidV7Pattern = /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

it("retains drafts across closes and discards passwords when leaving the tool", async () => {
  useToolbox.setState(useToolbox.getInitialState());
  await using screen = await render(
    <>
      <ToolboxButton />
      <ToolboxPanel overlay={false} />
    </>,
  );
  const toggle = screen.getByRole("button", { name: "Tools", exact: true });
  const choose = (name: string) => screen.getByRole("button", { name, exact: true }).click();
  const copyButton = screen.getByRole("button", { name: "Copy", exact: true });
  await toggle.click();
  await screen.getByRole("textbox", { name: "Input" }).fill("工具");
  await screen.getByRole("button", { name: "Encode" }).click();
  await expect.element(screen.getByText("5bel5YW3")).toBeVisible();
  await screen.getByRole("button", { name: "Close tools" }).click();
  await toggle.click();
  await expect.element(screen.getByRole("textbox", { name: "Input" })).toHaveValue("工具");
  await choose("Password generator");
  const generate = screen.getByRole("button", { name: "Generate password" });
  await generate.click();
  using copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  await copyButton.click();
  await expect.element(screen.getByRole("button", { name: "Copied" })).toBeVisible();
  expect(copy).toHaveBeenCalledTimes(1);
  await generate.click();
  await expect.element(copyButton).toBeVisible();
  await choose("UUID v7");
  await screen.getByRole("button", { name: "Generate UUID v7" }).click();
  await vi.waitFor(() =>
    expect(screen.container.querySelector("pre")?.textContent).toMatch(uuidV7Pattern),
  );
  await choose("Password generator");
  await expect.element(copyButton).not.toBeInTheDocument();
  await generate.click();
  await choose("Text diff");
  await page
    .getByRole("dialog", { name: "Text diff" })
    .getByRole("button", { name: "Close", exact: true })
    .click();
  await expect.element(copyButton).not.toBeInTheDocument();
  await generate.click();
  await choose("Close tools");
  await toggle.click();
  await expect.element(copyButton).not.toBeInTheDocument();
});

it("renders whitespace-only edits and clears the diff when either input changes", async () => {
  useToolbox.setState({ ...useToolbox.getInitialState(), open: true });
  await using screen = await render(<ToolboxPanel overlay={false} />);
  const launch = screen.getByRole("button", { name: "Text diff" });
  await screen.getByRole("textbox", { name: "Input" }).fill("test");
  await screen.getByRole("button", { name: "Encode" }).click();
  await launch.click();
  const dialog = page.getByRole("dialog", { name: "Text diff" });
  const before = dialog.getByRole("textbox", { name: "Original text" });
  const after = dialog.getByRole("textbox", { name: "Revised text" });
  const compare = dialog.getByRole("button", { name: "Compare", exact: true });
  await before.fill("  config: true\n");
  await after.fill("    config: true\n");
  await compare.click();
  const viewer = dialog.getByRole("region", { name: "Text diff" });
  await expect.element(viewer.getByText("config: true", { exact: true }).last()).toBeVisible();
  await vi.waitFor(() => {
    const diff = viewer.element().querySelector("diffs-container")?.shadowRoot;
    expect(
      diff?.querySelector('[data-line][data-line-type="change-deletion"]')?.textContent,
    ).toContain("  config: true");
    expect(
      diff?.querySelector('[data-line][data-line-type="change-addition"]')?.textContent,
    ).toContain("    config: true");
  });
  await after.fill("  config: true\n");
  await expect.element(viewer).not.toBeInTheDocument();
  await compare.click();
  await expect.element(dialog.getByRole("status")).toHaveTextContent("The texts are identical.");
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(launch).toHaveFocus();
  await expect.element(screen.getByText("dGVzdA==")).toBeVisible();
  await launch.click();
  await expect.element(before).toHaveValue("  config: true\n");
  await expect.element(after).toHaveValue("  config: true\n");
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect.element(launch).toHaveFocus();
});

it("keeps timestamp conversions independent across unit changes and reopening", async () => {
  useToolbox.setState({ ...useToolbox.getInitialState(), open: true });
  await using screen = await render(
    <>
      <ToolboxButton />
      <ToolboxPanel overlay={false} />
    </>,
  );
  await screen.getByRole("button", { name: "Unix timestamp" }).click();
  const forward = screen.getByRole("form", { name: "Unix timestamp", exact: true });
  const reverse = screen.getByRole("form", { name: "Local date and time" });
  const parts = screen.getByRole("form", { name: "Date and time fields" });
  const stamp = forward.getByRole("textbox");
  await expect.element(stamp).not.toHaveValue("");
  await stamp.fill("0");
  await forward.getByRole("button", { name: "Convert", exact: true }).click();
  await expect
    .element(forward.getByText("1970-01-01T00:00:00.000Z", { exact: false }))
    .toBeVisible();
  await reverse.getByRole("textbox").fill("2024/2/29 13:14:15");
  const convert = reverse.getByRole("button", { name: "Convert to Unix timestamp" });
  await convert.click();
  const ms = new Date(2024, 1, 29, 13, 14, 15).getTime();
  await expect.element(reverse.getByLabelText("Result")).toHaveTextContent(String(ms / 1000));
  await reverse.getByRole("combobox").click();
  await screen.getByRole("option", { name: "Milliseconds" }).click();
  await convert.click();
  await expect.element(reverse.getByLabelText("Result")).toHaveTextContent(String(ms));
  await parts.getByRole("button", { name: "Convert to Unix timestamp" }).click();
  await expect.element(parts.getByRole("alert")).toBeVisible();
  const fields = { Year: "2024", Month: "2", Day: "29", Hour: "13", Minute: "14", Second: "15" };
  for (const [name, value] of Object.entries(fields)) {
    await parts.getByRole("textbox", { name, exact: true }).fill(value);
  }
  await parts.getByRole("button", { name: "Convert to Unix timestamp" }).click();
  await expect.element(parts.getByLabelText("Result")).toHaveTextContent(String(ms / 1000));
  await expect.element(stamp).toHaveValue("0");
  await screen.getByRole("button", { name: "Close tools" }).click();
  await screen.getByRole("button", { name: "Tools", exact: true }).click();
  await expect.element(reverse.getByRole("combobox")).toHaveTextContent("Milliseconds");
  await expect.element(reverse.getByRole("textbox")).toHaveValue("2024/2/29 13:14:15");
});

it("ticks only while running and refreshes once while stopped", async () => {
  useToolbox.setState({ ...useToolbox.getInitialState(), open: true });
  await using screen = await render(<ToolboxPanel overlay={false} />);
  using _clock = fakeTimers();
  // Each retried click moves the fake clock a little, which adds up to seconds on a slow machine.
  const at = (seconds: number) => vi.setSystemTime(seconds * 1000);
  at(2000000000);
  await screen.getByRole("button", { name: "Unix timestamp" }).click();
  const clock = (value: string) => screen.getByText(value, { exact: true });
  const tick = () => act(() => vi.advanceTimersByTimeAsync(1000));
  await tick();
  await expect.element(clock("2000000001")).toBeVisible();
  await screen.getByRole("button", { name: "Stop", exact: true }).click();
  await tick();
  await expect.element(clock("2000000001")).toBeVisible();
  at(2000000002);
  await screen.getByRole("button", { name: "Refresh", exact: true }).click();
  await tick();
  await expect.element(clock("2000000002")).toBeVisible();
  at(2000000003);
  await screen.getByRole("button", { name: "Start", exact: true }).click();
  await tick();
  await expect.element(clock("2000000004")).toBeVisible();
  await expect
    .element(screen.getByRole("textbox", { name: "Unix timestamp" }))
    .toHaveValue("2000000000");
});

it("generates and copies a bounded batch of UUID v7 identifiers", async () => {
  useToolbox.setState({ ...useToolbox.getInitialState(), open: true, tool: "uuid" });
  await using screen = await render(<ToolboxPanel overlay={false} />);
  const generate = screen.getByRole("button", { name: "Generate UUID v7" });
  await expect.element(generate).toBeVisible();
  const quantity = screen.getByRole("spinbutton");
  await expect.element(quantity).toHaveValue(1);
  await quantity.fill("1000");
  await generate.click();
  const output = screen.getByLabelText("Result").element().textContent ?? "";
  const ids = output.split("\n");
  expect(ids).toHaveLength(1000);
  expect(new Set(ids).size).toBe(1000);
  for (const id of ids) expect(id).toMatch(uuidV7Pattern);
  using copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  await screen.getByRole("button", { name: "Copy", exact: true }).click();
  expect(copy).toHaveBeenCalledWith(output);
  for (const invalid of ["", "0", "-1", "1.5", "1001"]) {
    await quantity.fill(invalid);
    await expect.element(generate).toBeDisabled();
    await expect.element(screen.getByLabelText("Result")).not.toBeInTheDocument();
  }
  await quantity.fill("3");
  await expect.element(generate).toBeEnabled();
});

it("edits cron fields and previews the copied expression in the chosen time zone", async () => {
  useToolbox.setState({ ...useToolbox.getInitialState(), open: true, tool: "cron" });
  await using screen = await render(<ToolboxPanel overlay={false} />);
  const input = screen.getByRole("textbox", { name: "Cron expression" });
  const parse = screen.getByRole("button", { name: "Parse expression" });
  await expect.element(input).toHaveValue("* * * * * ?");
  await screen.getByRole("radio", { name: "Specific values" }).click();
  await screen.getByRole("button", { name: "12", exact: true }).click();
  await screen.getByRole("button", { name: "24", exact: true }).click();
  await expect.element(input).toHaveValue("12,24 * * * * ?");
  await screen.getByRole("radio", { name: "Range" }).click();
  await screen.getByRole("spinbutton", { name: "To", exact: true }).fill("20");
  await expect.element(input).toHaveValue("0-20 * * * * ?");
  await screen.getByRole("spinbutton", { name: "Start value", exact: true }).fill("30");
  await expect.element(screen.getByRole("button", { name: "Copy", exact: true })).toBeDisabled();
  await input.fill("0 0 0 1 JAN ? 2099");
  await parse.click();
  await screen.getByRole("combobox", { name: "Time zone" }).fill("Asia/Shanghai");
  await expect.element(screen.getByRole("listitem")).toBeVisible();
  expect(screen.container.querySelector("time")?.dateTime).toBe("2098-12-31T16:00:00.000Z");
  using copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  await screen.getByRole("button", { name: "Copy", exact: true }).click();
  expect(copy).toHaveBeenCalledWith("0 0 0 1 JAN ? 2099");
  await screen.getByRole("button", { name: "Copy times" }).click();
  expect(copy).toHaveBeenLastCalledWith("2099-01-01T00:00:00.000+08:00");
  await input.fill("0 9 * * MON-FRI");
  await parse.click();
  await expect.element(screen.getByRole("button", { name: /^Second / })).not.toBeInTheDocument();
  await input.fill("0 0 0 ? * ?");
  await parse.click();
  await expect.element(screen.getByRole("alert")).toBeVisible();
  await screen.getByText("Common schedules").click();
  await screen.getByRole("button", { name: "Every 5 minutes" }).click();
  await expect.element(input).toHaveValue("0 */5 * * * ?");
  await screen.getByRole("button", { name: "Reset", exact: true }).click();
  await expect.element(input).toHaveValue("* * * * * ?");
});

it("fits long text in the comparison dialog at desktop and narrow window widths", async () => {
  const originalSize = { width: window.innerWidth, height: window.innerHeight };
  try {
    await page.viewport(1280, 850);
    useToolbox.setState({ ...useToolbox.getInitialState(), open: true });
    await using screen = await render(<ToolboxPanel overlay={false} />);
    await screen.getByRole("button", { name: "Text diff" }).click();
    const dialog = page.getByRole("dialog", { name: "Text diff" });
    const before = dialog.getByRole("textbox", { name: "Original text" });
    const after = dialog.getByRole("textbox", { name: "Revised text" });
    const files = Array.from({ length: 1000 }, (_, i) => `src/module-${i}/index.ts`);
    await before.fill(files.join("\n"));
    await after.fill(
      files.map((f, i) => (i % 7 === 2 ? f.replace("index", "main") : f)).join("\n"),
    );
    const rect = (element: Element) => element.getBoundingClientRect();
    expect(rect(after.element()).left).toBeGreaterThanOrEqual(rect(before.element()).right);
    expect(rect(dialog.element()).width).toBeGreaterThan(
      rect(screen.getByRole("complementary", { includeHidden: true }).element()).width,
    );
    await dialog.getByRole("button", { name: "Compare" }).click();
    const result = dialog.getByRole("region", { name: "Text diff" });
    await expect
      .element(result.getByText("src/module-2/main.ts", { exact: true }).first())
      .toBeVisible();
    expect(rect(result.element()).height).toBeGreaterThan(rect(before.element()).height);
    await page.viewport(390, 700);
    await vi.waitFor(() =>
      expect(rect(after.element()).top).toBeGreaterThanOrEqual(rect(before.element()).bottom),
    );
    expect(rect(dialog.element()).width).toBeLessThanOrEqual(390);
    await expect
      .element(result.getByText("src/module-2/main.ts", { exact: true }).first())
      .toBeVisible();
  } finally {
    await page.viewport(originalSize.width, originalSize.height);
  }
});
