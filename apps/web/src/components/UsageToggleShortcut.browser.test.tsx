import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";
import { formatDayShort } from "@t3tools/shared/usageFormat";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../test/render";

const state = vi.hoisted(() => ({ navigate: vi.fn() }));

// One key toggles Usage: it opens Usage elsewhere and goes back from it.
const keybindings = compileResolvedKeybindingsConfig([
  { key: "mod+u", command: "navigation.back", when: "usagePageOpen" },
  { key: "mod+u", command: "usage.open", when: "!usagePageOpen" },
  { key: "ctrl+a", command: "navigation.back", when: "!terminalFocus" },
  { key: "ctrl+d", command: "navigation.forward", when: "!terminalFocus" },
]);

vi.mock(import("@effect/atom-react"), async (original) => ({
  ...(await original()),
  useAtomValue: (() => keybindings) as never,
}));
vi.mock(import("../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig: compile } = await import("@t3tools/shared/keybindings");
  // Factories are hoisted above the module's own constants.
  const compiled = compile([
    { key: "mod+u", command: "navigation.back", when: "usagePageOpen" },
    { key: "mod+u", command: "usage.open", when: "!usagePageOpen" },
    { key: "ctrl+a", command: "navigation.back", when: "!terminalFocus" },
    { key: "ctrl+d", command: "navigation.forward", when: "!terminalFocus" },
  ]);
  return { ...actual, primaryServerKeybindingsAtom: Atom.make(compiled) };
});
vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useNavigate: (() => state.navigate) as never,
}));

import { useCommandPaletteMount } from "../commandPaletteStore";
import { installCommandPaletteCommands } from "../shortcuts/commandPaletteCommands";
import { registerNavigationHistoryCommands } from "./AppSidebarLayout";
import { UsageProviderChart } from "./usage/UsageProviderChart";

function MountedPalette() {
  useCommandPaletteMount();
  return null;
}

it.each([
  { from: 90, to: 7, before: 67, after: 5, marker: 800 },
  { from: 7, to: 90, before: 5, after: 67, marker: 722.7 },
])("keeps a stationary Usage hover switching from $from to $to days", async (range) => {
  const daily = Array.from({ length: 90 }, (_, index) => ({
    day: new Date(Date.UTC(2026, 7, index + 1)).toISOString().slice(0, 10),
    costUsd: index + 1,
    totalTokens: 0,
    byProvider: new Map([["codex" as const, { costUsd: index + 1, totalTokens: 0 }]]),
  }));
  const chart = (length: number) => (
    <div style={{ width: 960 }}>
      <UsageProviderChart
        providers={["codex"]}
        days={daily.slice(-length).map(({ day }) => day)}
        daily={daily.slice(-length)}
        hours={[]}
        hourly={[]}
        metric="cost"
        referenceTime={undefined}
        resolution="day"
        timeZone="UTC"
        hour12={false}
      />
    </div>
  );
  await using screen = await render(chart(range.from));
  const svg = screen.container.querySelector('svg[viewBox="0 0 960 260"]')!;
  const plot = svg.parentElement!;
  const tooltipLabel = () => plot.querySelector(":scope > div > div")?.textContent;
  const labelAt = (length: number, index: number) =>
    formatDayShort(daily.slice(-length)[index]!.day);

  await page.elementLocator(svg).hover({
    position: { x: Math.ceil(plot.getBoundingClientRect().width * 0.75), y: 100 },
  });
  expect(tooltipLabel()).toBe(labelAt(range.from, range.before));

  await screen.rerender(chart(range.to));

  expect({
    label: tooltipLabel(),
    marker: Number(plot.querySelector('line[y1="8"][y2="260"]')?.getAttribute("x1")),
  }).toEqual({ label: labelAt(range.to, range.after), marker: expect.closeTo(range.marker, 1) });
});

// regression: #21357
describe("usage toggle shortcut on Usage", () => {
  it("goes back", async () => {
    vi.clearAllMocks();
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    await using screen = await render(null, { router: "/usage" });
    using _commands = { [Symbol.dispose]: registerNavigationHistoryCommands(screen.router!) };

    using back = vi.spyOn(window.history, "back").mockImplementation(() => undefined);
    await userEvent.keyboard("{Control>}u{/Control}");

    expect(back).toHaveBeenCalledOnce();
  });

  it("handles custom history shortcuts before a focused editor consumes them", async () => {
    vi.clearAllMocks();
    await using screen = await render(
      <textarea
        aria-label="Editor"
        onKeyDown={(event) => {
          event.preventDefault();
          event.stopPropagation();
        }}
      />,
      { router: "/usage" },
    );
    using _commands = { [Symbol.dispose]: registerNavigationHistoryCommands(screen.router!) };
    using back = vi.spyOn(window.history, "back").mockImplementation(() => undefined);
    using forward = vi.spyOn(window.history, "forward").mockImplementation(() => undefined);
    await userEvent.click(screen.getByRole("textbox", { name: "Editor" }));
    await userEvent.keyboard("{Control>}a{/Control}{Control>}d{/Control}");
    expect(back).toHaveBeenCalledOnce();
    expect(forward).toHaveBeenCalledOnce();
  });

  // Both listeners sit on window, so the palette must not claim the key whatever their order.
  it("does not reopen Usage from the command palette", async () => {
    vi.clearAllMocks();
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    await using screen = await render(<MountedPalette />, { router: "/usage" });
    using navigate = vi.spyOn(screen.router!, "navigate");
    using commands = new DisposableStack();
    commands.defer(
      installCommandPaletteCommands(screen.router!, { keybindings: () => keybindings }),
    );

    await userEvent.keyboard("{Control>}u{/Control}");

    expect(navigate).not.toHaveBeenCalled();
  });
});
