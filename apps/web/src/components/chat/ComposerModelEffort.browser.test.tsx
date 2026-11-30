import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderOptionSelection,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { createModelCapabilities } from "@t3tools/shared/model";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { fakeTimers, render, stubGlobal } from "../../../test/render";
import {
  ComposerEffortColumn,
  ComposerPickerFooter,
  describeComposerEffort,
} from "./ComposerModelEffort";
import type { TraitsSelectionInput } from "./TraitsPicker";
import { NeuralNebulaEffortSlider } from "./NeuralNebulaEffortSlider";

// Shaped like Devin over ACP: its session mode comes first, and its reasoning id is its own.
const models: ReadonlyArray<ServerProviderModel> = [
  {
    slug: "fusion",
    name: "Fusion (Claude Opus 5.5 Medium + SWE-2 High)",
    isCustom: false,
    capabilities: createModelCapabilities({
      optionDescriptors: [
        {
          id: "mode",
          label: "Session Mode",
          type: "select",
          currentValue: "bypass",
          options: [
            { id: "code", label: "Code" },
            { id: "plan", label: "Plan" },
            { id: "bypass", label: "Bypass Permissions" },
          ],
        },
        {
          id: "thought_level",
          label: "Thinking",
          type: "select",
          role: "reasoning",
          currentValue: "medium",
          options: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
          ],
        },
        {
          id: "speed",
          label: "Speed",
          type: "select",
          currentValue: "standard",
          options: [
            { id: "standard", label: "Standard" },
            { id: "fast", label: "Fast" },
          ],
        },
        { id: "auto_approve", label: "Auto-approve tools", type: "boolean", currentValue: false },
      ],
    }),
  },
];

function traitsInput(
  modelOptions: ReadonlyArray<ProviderOptionSelection>,
  onModelOptionsChange: (next: ReadonlyArray<ProviderOptionSelection> | undefined) => void,
): TraitsSelectionInput {
  return {
    provider: ProviderDriverKind.make("acpRegistry"),
    instanceId: ProviderInstanceId.make("devin"),
    models,
    model: "fusion",
    modelOptions,
    onModelOptionsChange,
  };
}

function Column() {
  const [options, setOptions] = useState<ReadonlyArray<ProviderOptionSelection>>([]);
  const traits = traitsInput(options, (next) => setOptions(next ?? []));
  return (
    <>
      <div data-model-picker-effort>
        <ComposerEffortColumn traits={traits} />
      </div>
      <p role="status">{describeComposerEffort(traits, "bars", "sm").suffix}</p>
    </>
  );
}

it("draws an agent's reasoning as bars and keeps its mode out of the levels", async () => {
  await using screen = await render(<Column />, { router: false }); // no routes involved
  const status = screen.getByRole("status");
  expect(status.element().querySelector("[data-composer-effort-glyph]")).not.toBeNull();
  await expect.element(status).toHaveTextContent("");

  const levels = screen.getByRole("radiogroup", { name: "Thinking" });
  await expect.element(levels.getByRole("radio")).toHaveLength(3);
  await expect.element(screen.getByRole("radio", { name: "Plan" })).not.toBeInTheDocument();

  // Up and Down walk from the levels through the option rows without opening their menus.
  await userEvent.tab();
  await expect.element(screen.getByRole("radio", { name: "Medium" })).toHaveFocus();
  await userEvent.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}");
  const speed = screen.getByRole("button", { name: "Speed: Standard" });
  await expect.element(speed).toHaveFocus();
  await expect.element(page.getByRole("menuitemradio")).not.toBeInTheDocument();
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(page.getByRole("menuitemradio", { name: "Standard" })).toHaveFocus();
  await userEvent.keyboard("{ArrowLeft}");
  await expect.element(page.getByRole("menuitemradio")).not.toBeInTheDocument();
  await expect.element(speed).toHaveFocus();

  await userEvent.click(screen.getByText("Auto-approve tools"));
  await expect
    .element(screen.getByRole("switch", { name: "Auto-approve tools" }))
    .toHaveAttribute("aria-checked", "true");

  await userEvent.click(screen.getByRole("button", { name: "Session Mode: Bypass Permissions" }));
  await userEvent.click(page.getByRole("menuitemradio", { name: "Plan" }));
  await expect
    .element(screen.getByRole("button", { name: "Session Mode: Plan" }))
    .toBeInTheDocument();
  await expect.element(page.getByRole("menuitemradio")).not.toBeInTheDocument();
});

it("renders the canvas and lets the track and horizontal keys choose the same levels", async () => {
  await using screen = await render(<Column />, { router: false }); // no routes involved
  const track = screen.container.querySelector<HTMLElement>("[data-nebula-track]")!;
  const lens = track.querySelectorAll("canvas")[1]!;
  await vi.waitFor(() => {
    const pixels = lens.getContext("2d")!.getImageData(0, 0, lens.width, lens.height).data;
    expect(pixels.some((channel, index) => index % 4 !== 3 && channel > 80)).toBe(true);
  });

  await userEvent.click(track, { position: { x: 5, y: 30 } });
  const levels = screen.getByRole("radiogroup", { name: "Thinking" });
  const low = levels.getByRole("radio", { name: "Low" });
  const medium = levels.getByRole("radio", { name: "Medium" });
  const high = levels.getByRole("radio", { name: "High" });
  await expect.element(low).toHaveFocus();
  await expect.element(low).toHaveAttribute("aria-checked", "true");
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(medium).toHaveFocus();
  await userEvent.keyboard("{End}");
  await expect.element(high).toHaveFocus();
  await userEvent.keyboard("{Home}");
  await expect.element(low).toHaveFocus();
  await userEvent.keyboard("{End}{Enter}");
  await expect.element(high).toHaveAttribute("aria-checked", "true");
});

it.each(["default", "tv"] as const)(
  "settles the %s nebula canvases without repainting at rest",
  async (size) => {
    const choices = [
      { id: "low", label: "Low" },
      { id: "high", label: "High" },
    ];
    const pick = vi.fn();
    const slider = (open: boolean, visible = true, value = "high") => (
      <div className={visible ? "w-[480px]" : "fixed -left-[1000px] w-[480px]"}>
        <NeuralNebulaEffortSlider
          label="Thinking"
          choices={choices}
          linear={choices}
          value={value}
          open={open}
          size={size}
          onPick={pick}
        />
      </div>
    );
    const NativeIntersectionObserver = window.IntersectionObserver;
    let intersecting: boolean | undefined;
    using _observer = stubGlobal(
      "IntersectionObserver",
      class extends NativeIntersectionObserver {
        constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
          super((entries, observer) => {
            callback(entries, observer);
            for (const entry of entries) {
              if (entry.target.hasAttribute("data-nebula-track"))
                intersecting = entry.isIntersecting;
            }
          }, options);
        }
      },
    );
    const query = "(prefers-reduced-motion: reduce)";
    const matchMedia = window.matchMedia.bind(window);
    const motion = Object.assign(new EventTarget(), { matches: false, media: query });
    using _motion = stubGlobal("matchMedia", (media: string) =>
      media === query ? motion : matchMedia(media),
    );
    using _timers = fakeTimers();
    await using screen = await render(slider(true), { router: false }); // no routes involved
    const track = screen.container.querySelector<HTMLElement>("[data-nebula-track]")!;
    const [scene, lens] = track.querySelectorAll("canvas");
    await vi.waitFor(() => {
      expect(lens!.width).toBe(Math.ceil(lens!.clientWidth * Math.min(devicePixelRatio, 2)));
      expect(intersecting).toBe(true);
    });
    vi.advanceTimersByTime(1_000);

    using sceneDraw = vi.spyOn(scene!.getContext("2d")!, "fillRect");
    using draw = vi.spyOn(lens!.getContext("2d")!, "resetTransform");
    vi.advanceTimersByTime(200);
    expect(draw).not.toHaveBeenCalled();
    expect(sceneDraw).not.toHaveBeenCalled();

    await screen.rerender(slider(true, true, "low"));
    vi.advanceTimersByTime(1_000);
    expect(draw.mock.calls.length).toBeGreaterThan(2);
    expect(sceneDraw).toHaveBeenCalled();
    draw.mockClear();
    sceneDraw.mockClear();
    vi.advanceTimersByTime(1_000);
    expect(draw).not.toHaveBeenCalled();
    expect(sceneDraw).not.toHaveBeenCalled();

    await screen.rerender(slider(true, false));
    await vi.waitFor(() => expect(intersecting).toBe(false));
    draw.mockClear();
    vi.advanceTimersByTime(200);
    expect(draw.mock.calls).toHaveLength(0);

    await screen.rerender(slider(true));
    await vi.waitFor(() => expect(intersecting).toBe(true));
    vi.advanceTimersByTime(200);
    expect(draw.mock.calls.length).toBeGreaterThan(0);

    using documentHidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
    draw.mockClear();
    vi.advanceTimersByTime(200);
    expect(draw.mock.calls).toHaveLength(0);
    documentHidden.mockReturnValue(false);
    document.dispatchEvent(new Event("visibilitychange"));
    vi.advanceTimersByTime(200);
    expect(draw.mock.calls.length).toBeGreaterThan(0);

    motion.matches = true;
    motion.dispatchEvent(new Event("change"));
    vi.advanceTimersByTime(200);
    draw.mockClear();
    vi.advanceTimersByTime(200);
    expect(draw.mock.calls).toHaveLength(0);

    motion.matches = false;
    motion.dispatchEvent(new Event("change"));
    vi.advanceTimersByTime(200);
    expect(draw.mock.calls.length).toBeGreaterThan(0);

    await screen.rerender(slider(false));
    draw.mockClear();
    vi.advanceTimersByTime(200);
    expect(draw.mock.calls).toHaveLength(0);
  },
);

it("focuses a reasoning level by its first letter without selecting it", async () => {
  await using screen = await render(<Column />, { router: false }); // no routes involved
  await userEvent.tab();
  await expect.element(screen.getByRole("radio", { name: "Medium" })).toHaveFocus();
  await userEvent.keyboard("l");
  await expect.element(screen.getByRole("radio", { name: "Low" })).toHaveFocus();
  await expect
    .element(screen.getByRole("radio", { name: "Medium" }))
    .toHaveAttribute("aria-checked", "true");
  for (const key of ["{Control>}h{/Control}", "{Meta>}h{/Meta}", "{Alt>}h{/Alt}", "{Delete}"]) {
    await userEvent.keyboard(key);
    await expect.element(screen.getByRole("radio", { name: "Low" })).toHaveFocus();
  }
  await userEvent.keyboard("H");
  await expect.element(screen.getByRole("radio", { name: "High" })).toHaveFocus();
  // Wraps past the last level back to the first match.
  await userEvent.keyboard("m");
  await expect.element(screen.getByRole("radio", { name: "Medium" })).toHaveFocus();
  await userEvent.keyboard("h{Enter}");
  await expect
    .element(screen.getByRole("radio", { name: "High" }))
    .toHaveAttribute("aria-checked", "true");
});

const speedModel: ServerProviderModel = {
  slug: "openai-codex/gpt-6.2-sol",
  name: "GPT-6.2 Sol",
  isCustom: false,
  capabilities: createModelCapabilities({
    optionDescriptors: [
      {
        id: "thinking",
        label: "Thinking",
        type: "select",
        options: [
          { id: "low", label: "Low", isDefault: true },
          { id: "high", label: "High" },
        ],
      },
      {
        id: "serviceTier",
        label: "Service Tier",
        type: "select",
        currentValue: "default",
        options: [
          { id: "default", label: "Standard", isDefault: true },
          { id: "priority", label: "Fast", description: "Account eligibility is unverified." },
          {
            id: "ultrafast",
            label: "Ultrafast",
            description: "Account eligibility is unverified.",
          },
        ],
      },
    ],
  }),
};

function CodeySpeedPicker() {
  const [options, setOptions] = useState<ReadonlyArray<ProviderOptionSelection>>([]);
  const traits: TraitsSelectionInput = {
    ...traitsInput(options, (next) => setOptions(next ?? [])),
    provider: ProviderDriverKind.make("codey"),
    instanceId: ProviderInstanceId.make("codey"),
    model: speedModel.slug,
    models: [speedModel],
  };
  return (
    <>
      <div data-model-picker-effort>
        <ComposerEffortColumn traits={traits} />
      </div>
      <ComposerPickerFooter
        traits={traits}
        runtimeMode="auto"
        runtimeModeOptions={[]}
        onRuntimeModeChange={() => {}}
      />
      <p role="status">{options.map(({ id, value }) => `${id}=${value}`).join(",")}</p>
    </>
  );
}

it("sets Codey ChatGPT speed separately from thinking and restores Standard", async () => {
  // Renders just the model picker controls, with no routes involved.
  await using screen = await render(<CodeySpeedPicker />, { router: false });
  const tiers = screen.getByRole("radiogroup", { name: "Service Tier" });
  const standard = tiers.getByRole("radio", { name: "Standard", exact: true });
  const fast = tiers.getByRole("radio", { name: "Fast", exact: true });
  const ultra = tiers.getByRole("radio", { name: "Ultrafast", exact: true });
  const high = screen.getByRole("radio", { name: "High", exact: true });
  await expect.element(standard).toHaveAttribute("aria-checked", "true");
  await userEvent.click(high);
  await userEvent.click(fast);
  await expect
    .element(screen.getByRole("status"))
    .toHaveTextContent("thinking=high,serviceTier=priority");
  await userEvent.click(ultra);
  await expect.element(ultra).toHaveAttribute("aria-checked", "true");
  await expect
    .element(screen.getByRole("status"))
    .toHaveTextContent("thinking=high,serviceTier=ultrafast");
  await userEvent.click(standard);
  await expect.element(high).toHaveAttribute("aria-checked", "true");
  await expect.element(standard).toHaveAttribute("aria-checked", "true");
});

it("uses an expanded touch track and lens in TV without resizing the composer track", async () => {
  const choices = [
    { id: "low", label: "Low" },
    { id: "high", label: "High" },
  ];
  const pick = vi.fn();
  await using screen = await render(
    <div className="w-[480px]">
      <NeuralNebulaEffortSlider
        label="Standard effort"
        choices={choices}
        linear={choices}
        value="low"
        open={false}
        onPick={pick}
      />
      <NeuralNebulaEffortSlider
        label="TV effort"
        choices={choices}
        linear={choices}
        value="low"
        open
        size="tv"
        onPick={pick}
      />
    </div>,
  );
  const standard = screen.getByRole("radiogroup", { name: "Standard effort" });
  const tv = screen.getByRole("radiogroup", { name: "TV effort" });
  expect(
    standard.element().querySelector("[data-nebula-track]")?.getBoundingClientRect().height,
  ).toBe(60);
  expect(tv.element().querySelector("[data-nebula-track]")?.getBoundingClientRect()).toMatchObject({
    width: 480,
    height: 74,
  });
  expect(tv.element().querySelector(".nebula-effort-lens")?.getBoundingClientRect().width).toBe(84);
  expect(
    tv.getByRole("radio", { name: "High" }).element().getBoundingClientRect().height,
  ).toBeGreaterThanOrEqual(48);
  await userEvent.click(tv.getByRole("radio", { name: "High" }));
  expect(pick).toHaveBeenCalledWith("high");
});
