import { GTProvider } from "gt-react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

// The jsdom test environment cannot load this repo's test setup (it imports
// `node:sea`), so the DOM is installed by hand before React and Base UI load.
await vi.hoisted(async () => {
  // @ts-expect-error jsdom ships no type declarations and this repo has no @types/jsdom.
  const { JSDOM } = await import("jsdom");
  const { window } = new JSDOM("<!doctype html><html><body></body></html>", {
    url: "http://localhost/",
    pretendToBeVisual: true,
  });
  const source = window as unknown as Record<string, unknown>;
  // Node's own event classes cannot be dispatched on jsdom nodes.
  const replaced = new Set(["navigator", "Event", "CustomEvent", "EventTarget"]);
  for (const key of Object.getOwnPropertyNames(window)) {
    if (replaced.has(key) || !(key in globalThis)) {
      Object.defineProperty(globalThis, key, { configurable: true, value: source[key] });
    }
  }
  Object.defineProperty(globalThis, "window", { configurable: true, value: window });
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  })) as unknown as typeof window.matchMedia;
});

const { act, cloneElement } = await import("react");
const { createRoot } = await import("react-dom/client");
type Root = import("react-dom/client").Root;
type ReactNode = import("react").ReactNode;
type ReactElement = import("react").ReactElement;

const surface = vi.hoisted(() => ({ composerFooter: "cue" as "upstream" | "cue" }));
vi.mock("../product/productFlags", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../product/productFlags")>()),
  productSurface: () => surface.composerFooter,
}));
// Tooltips render their text next to the trigger, so a test can read it.
vi.mock("../components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ render, children }: { render: ReactElement; children: ReactNode }) =>
    cloneElement(render, undefined, children),
  TooltipPopup: ({ children }: { children: ReactNode }) => (
    <span data-testid="tooltip">{children}</span>
  ),
  useTooltipScrollTracker: () => null,
  useTooltipHoldPositionOnExit: () => false,
}));

import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";

import { resolveRuntimeModeOption, runtimeModeOptions } from "../components/chat/runtimeModeConfig";
import type { CueComposerFooterProps } from "./CueComposerFooter";
import {
  COMPOSER_CONTROL_ICON_TRIGGER_CLASS,
  COMPOSER_CONTROL_TEXT_TRIGGER_CLASS,
} from "./composerLookStyles";

const { deriveProviderInstanceEntries } = await import("../providerInstances");
const { ComposerFooterModelPicker } = await import("./ComposerFooterModelPicker");
const { CueComposerFooter } = await import("./CueComposerFooter");
const {
  composerIdlePlaceholder,
  FOLLOW_UP_COMPOSER_PLACEHOLDER,
  NEW_THREAD_COMPOSER_PLACEHOLDER,
  showsCueComposerFooter,
} = await import("./composerFooterSurface");

const CLAUDE = ProviderInstanceId.make("claudeAgent");
const OPUS = "claude-opus-5-5";

const claudeEntry = (() => {
  const provider: ServerProvider = {
    instanceId: CLAUDE,
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "Claude",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-10-06T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
  };
  return deriveProviderInstanceEntries([provider])[0]!;
})();

const spies = {
  onRuntimeModeChange: vi.fn(),
  onModelChange: vi.fn(),
  onAttach: vi.fn(),
};

function modelPicker(
  selectedModels?: ReadonlyArray<{ instanceId: ProviderInstanceId; model: string }>,
) {
  return (
    <ComposerFooterModelPicker
      environmentId={null}
      activeInstanceId={CLAUDE}
      model={OPUS}
      lockedProvider={null}
      instanceEntries={[claudeEntry]}
      modelOptionsByInstance={new Map([[CLAUDE, [{ slug: OPUS, name: "Claude Opus 5.5" }]]])}
      onInstanceModelChange={spies.onModelChange}
      {...(selectedModels ? { selectedModels } : {})}
    />
  );
}

function footerProps(overrides: Partial<CueComposerFooterProps> = {}): CueComposerFooterProps {
  return {
    attach: { input: <input type="file" className="hidden" />, open: spies.onAttach },
    modelPicker: modelPicker(),
    providerUnavailableControl: null,
    runtimeMode: "full-access",
    runtimeModeOptions: runtimeModeOptions.map((mode) => resolveRuntimeModeOption(mode)),
    onRuntimeModeChange: spies.onRuntimeModeChange,
    primaryActions: <button type="submit" aria-label="Send message" />,
    ...overrides,
  };
}

/** ChatComposer's hook line: the footer row follows the surface. */
function FooterRow(props: { footer: CueComposerFooterProps }) {
  return showsCueComposerFooter() ? (
    <CueComposerFooter {...props.footer} />
  ) : (
    <div data-testid="upstream-footer" />
  );
}

let root: Root;
let container: HTMLDivElement;

function render(footer: CueComposerFooterProps) {
  return act(async () => {
    root.render(
      <GTProvider locale="en" translations={{}}>
        <FooterRow footer={footer} />
      </GTProvider>,
    );
  });
}

function leftRow() {
  return container.querySelector<HTMLElement>('[data-chat-composer-controls="left"]')!;
}

function block(id: string) {
  return container.querySelector<HTMLElement>(`[data-composer-footer-block="${id}"]`);
}

function buttonByText(text: string) {
  return Array.from(document.querySelectorAll<HTMLElement>("button, [role=menuitemradio]")).find(
    (element) => element.textContent?.trim() === text,
  );
}

function click(element: Element) {
  return act(async () => {
    element.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    element.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    element.dispatchEvent(new MouseEvent("pointerup", { bubbles: true }));
    element.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

/**
 * Lay the row out at a fixed width: blocks 80px, the picker 160px, other
 * controls 30px. Control labels are 50px and the icons standing in for them
 * 16px, so a labelled block is 46px as an icon.
 */
function stubLayout(rowWidth: number) {
  const widthOf = (element: HTMLElement) => {
    if (element.dataset.testid === "tooltip" || element.matches("input")) return 0;
    if (element.dataset.composerControlLabel !== undefined) return 50;
    if (element.dataset.composerControlCompactIcon !== undefined) return 16;
    if (element.dataset.composerFooterBlock !== undefined) return 80;
    if (element.matches("[data-chat-provider-model-picker]")) return 160;
    if (element.parentElement?.dataset.chatComposerControls === "left") return 30;
    return 0;
  };
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    return { width: widthOf(this), height: 0, top: 0, left: 0, right: 0, bottom: 0 } as DOMRect;
  });
  vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.dataset.composerControlLabel !== undefined ? 50 : 0;
  });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.dataset.chatComposerControls === "left" ? rowWidth : 0;
  });
}

beforeEach(() => {
  surface.composerFooter = "cue";
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  for (const spy of Object.values(spies)) spy.mockClear();
});

describe("composer footer surface", () => {
  it("renders the Cue footer with its surface and upstream's otherwise", async () => {
    await render(footerProps());
    expect(container.querySelector('[data-composer-footer-surface="cue"]')).not.toBeNull();

    surface.composerFooter = "upstream";
    await render(footerProps());
    expect(container.querySelector("[data-composer-footer-surface]")).toBeNull();
    expect(container.querySelector('[data-testid="upstream-footer"]')).not.toBeNull();
  });

  it("uses V1's placeholders with its surface and upstream's text otherwise", () => {
    expect(composerIdlePlaceholder(false)).toBe(
      "Ask anything, @tag files/folders, $use skills, or / for commands",
    );
    expect(composerIdlePlaceholder(true)).toBe("Ask for follow-up changes or attach images");

    surface.composerFooter = "upstream";
    expect(composerIdlePlaceholder(true)).toBe(NEW_THREAD_COMPOSER_PLACEHOLDER);
    expect(composerIdlePlaceholder(false)).toBe(NEW_THREAD_COMPOSER_PLACEHOLDER);
    expect(FOLLOW_UP_COMPOSER_PLACEHOLDER).not.toBe(NEW_THREAD_COMPOSER_PLACEHOLDER);
  });
});

describe("CueComposerFooter", () => {
  it("orders the controls as V1 did, with the ring and send on the right", async () => {
    await render(footerProps());
    const left = Array.from(
      leftRow().querySelectorAll<HTMLElement>("button:not([aria-hidden]), [role=combobox]"),
    )
      .filter((element) => !element.closest("[data-composer-footer-overflow]"))
      .map(
        (element) =>
          element.getAttribute("aria-label") ??
          element.querySelector('[data-chat-provider-model-picker-label="true"]')?.textContent ??
          element.textContent,
      );
    expect(left).toEqual(["Attach files", "Claude Opus 5.5", "Access: Full access"]);
    const right = container.querySelector('[data-chat-composer-actions="right"]')!;
    expect(
      Array.from(right.querySelectorAll("button")).map((button) =>
        button.getAttribute("aria-label"),
      ),
    ).toEqual(["Send message"]);
  });

  it("shows the model without repeating the provider name, and keeps upstream's trigger for several models", async () => {
    await render(footerProps());
    const label = container.querySelector('[data-chat-provider-model-picker-label="true"]');
    expect(label?.textContent).toBe("Opus 5.5");

    await render(
      footerProps({
        modelPicker: modelPicker([
          { instanceId: CLAUDE, model: OPUS },
          { instanceId: CLAUDE, model: "claude-sonnet-5-5" },
        ]),
      }),
    );
    expect(
      container.querySelector('[data-chat-provider-model-picker-label="true"]')?.textContent,
    ).not.toContain("Claude ·");

    surface.composerFooter = "upstream";
    await act(async () =>
      root.render(
        <GTProvider locale="en" translations={{}}>
          {modelPicker()}
        </GTProvider>,
      ),
    );
    expect(
      container.querySelector('[data-chat-provider-model-picker-label="true"]')?.textContent,
    ).toBe("Opus 5.5");
  });

  it("shows access as its text label, with upstream's access menu", async () => {
    await render(footerProps());
    const access = container.querySelector<HTMLElement>("[data-composer-footer-access]")!;
    expect(access.querySelector("[data-composer-control-label]")?.textContent).toBe("Full access");
    // The open lock waits, out of sight, for the row to run out of room.
    const lock = access.querySelector<HTMLElement>("[data-composer-control-compact-icon]")!;
    expect(lock.querySelector("svg")?.classList.contains("lucide-lock-open")).toBe(true);
    expect(lock.className).toContain("invisible");
    expect(block("access")?.getAttribute("data-composer-block-icon-only")).toBe("false");
    // V1's tooltip: what the mode allows.
    expect(block("access")?.querySelector('[data-testid="tooltip"]')?.textContent).toBe(
      "Allow commands and edits without prompts.",
    );

    await render(footerProps({ runtimeMode: "approval-required" }));
    const supervised = container.querySelector<HTMLElement>("[data-composer-footer-access]")!;
    expect(supervised.querySelector("[data-composer-control-label]")?.textContent).toBe(
      "Supervised",
    );
    expect(
      supervised
        .querySelector("[data-composer-control-compact-icon] svg")
        ?.classList.contains("lucide-lock"),
    ).toBe(true);

    await click(supervised);
    const options = Array.from(document.querySelectorAll("[role=option]")).map((option) =>
      option.textContent?.trim(),
    );
    expect(options).toHaveLength(runtimeModeOptions.length);
    expect(options[0]).toContain("Supervised");
    expect(options.at(-1)).toContain("Full access");
  });

  it("shows upstream's provider setup control instead of the controls when no provider is available", async () => {
    await render(
      footerProps({
        providerUnavailableControl: <button type="button">Open provider settings</button>,
      }),
    );
    expect(buttonByText("Open provider settings")).toBeDefined();
    expect(block("access")).toBeNull();
    expect(container.querySelector('[aria-label="Send message"]')).not.toBeNull();
  });

  it("keeps every control in the row when it fits", async () => {
    stubLayout(600);
    await render(footerProps());
    expect(block("access")?.getAttribute("aria-hidden")).toBeNull();
    expect(
      container.querySelector("[data-composer-footer-overflow]")?.getAttribute("aria-hidden"),
    ).toBe("true");
  });

  it("folds access to its lock first when the row runs short, as V1 did", async () => {
    // 220px of fixed controls and the 80px access block need 300px. Access as
    // a lock saves 34px.
    stubLayout(600);
    await render(footerProps());
    expect(block("access")?.getAttribute("data-composer-block-icon-only")).toBe("false");

    // A fresh row: the stubs change no size a ResizeObserver would see.
    await act(async () => root.unmount());
    root = createRoot(container);
    stubLayout(280);
    await render(footerProps({ runtimeMode: "approval-required" }));
    expect(block("access")?.getAttribute("data-composer-block-icon-only")).toBe("true");
    expect(block("access")?.getAttribute("aria-hidden")).toBeNull();
    // The icon-only class swaps the label for the lock; the label stays mounted to be measured.
    expect(block("access")?.className).toContain("[&_[data-composer-control-label]]:invisible");
    expect(block("access")?.className).toContain(
      "[&_[data-composer-control-compact-icon]]:[visibility:inherit]",
    );
  });

  /**
   * What the row shows, left to right: a control's name, or `|` for a
   * separator. Folded blocks and the unused overflow trigger are left out.
   */
  function visibleSequence() {
    const sequence: string[] = [];
    const visit = (element: Element) => {
      if (
        element.getAttribute("aria-hidden") === "true" &&
        !element.matches("[data-composer-footer-separator]")
      )
        return;
      if (element.matches("[data-testid=tooltip], input")) return;
      if (element.matches("[data-composer-footer-separator]")) {
        sequence.push("|");
        return;
      }
      if (element.matches("button, [role=combobox]")) {
        sequence.push(
          element.getAttribute("aria-label") ??
            element.querySelector('[data-chat-provider-model-picker-label="true"]')?.textContent ??
            element.textContent ??
            "",
        );
        return;
      }
      for (const child of Array.from(element.children)) visit(child);
    };
    for (const child of Array.from(leftRow().children)) visit(child);
    return sequence;
  }

  function hasOneSeparatorBetweenNeighbours(sequence: ReadonlyArray<string>) {
    return (
      sequence[0] !== "|" &&
      sequence.at(-1) !== "|" &&
      sequence.slice(1).every((item, index) => (item === "|") !== (sequence[index] === "|"))
    );
  }

  it("puts one separator between shown neighbours", async () => {
    await render(footerProps());
    expect(visibleSequence()).toEqual([
      "Attach files",
      "|",
      "Claude Opus 5.5",
      "|",
      "Access: Full access",
    ]);

    await render(footerProps({ attach: null }));
    expect(visibleSequence()).toEqual(["Claude Opus 5.5", "|", "Access: Full access"]);
  });

  it("never doubles, leads or trails a separator while controls fold", async () => {
    for (const attach of [true, false]) {
      for (const width of [600, 300, 280, 250, 200]) {
        await act(async () => root.unmount());
        root = createRoot(container);
        stubLayout(width);
        await render(footerProps(attach ? {} : { attach: null }));
        const sequence = visibleSequence();
        expect(
          hasOneSeparatorBetweenNeighbours(sequence),
          `${sequence.join(" ")} (attach ${attach}, ${width}px)`,
        ).toBe(true);
        vi.restoreAllMocks();
      }
    }
  });

  it("folds trailing controls into upstream's overflow menu at a narrow width", async () => {
    // 220px of fixed controls and the 30px overflow trigger leave no room for access as a lock.
    stubLayout(250);
    await render(footerProps());
    expect(block("access")?.getAttribute("aria-hidden")).toBe("true");

    const overflow = container.querySelector<HTMLElement>("[data-composer-footer-overflow]")!;
    expect(overflow.getAttribute("aria-hidden")).toBeNull();
    await click(overflow.querySelector('[aria-label="More composer controls"]')!);
    expect(buttonByText("Full access")).toBeDefined();
  });

  it("draws every control in V1's text style, with no chevron", async () => {
    await render(footerProps());
    const textTriggers = [
      container.querySelector<HTMLElement>("[data-chat-provider-model-picker]")!,
      container.querySelector<HTMLElement>("[data-composer-footer-access]")!,
    ];
    // tailwind-merge drops the classes V1's trigger replaces, so compare V1's own.
    const v1Text = COMPOSER_CONTROL_TEXT_TRIGGER_CLASS.split(" ").filter(
      (name) => !["shrink-0"].includes(name),
    );
    for (const trigger of textTriggers) {
      expect(Array.from(trigger.classList)).toEqual(expect.arrayContaining(v1Text));
      expect(trigger.classList.contains("font-medium")).toBe(false);
    }
    // Upstream's composer draws no chevrons now; one that comes back is hidden by V1's class.
    const chevrons = Array.from(leftRow().querySelectorAll("[data-composer-control-chevron]"));
    for (const chevron of chevrons) {
      expect(
        textTriggers.some(
          (trigger) =>
            trigger.contains(chevron) &&
            trigger.classList.contains("[&_[data-composer-control-chevron]]:hidden"),
        ),
      ).toBe(true);
    }
  });

  it("draws the paperclip and the overflow menu as V1's icon triggers", async () => {
    await render(footerProps());
    const attach = container.querySelector<HTMLElement>('[aria-label="Attach files"]')!;
    expect(attach.className).toBe(COMPOSER_CONTROL_ICON_TRIGGER_CLASS);
    await click(attach);
    expect(spies.onAttach).toHaveBeenCalledTimes(1);

    const overflow = container.querySelector<HTMLElement>('[aria-label="More composer controls"]')!;
    expect(Array.from(overflow.classList)).toEqual(
      expect.arrayContaining(COMPOSER_CONTROL_ICON_TRIGGER_CLASS.split(" ")),
    );
  });

  it("leaves out the paperclip and its separator without attachments", async () => {
    await render(footerProps({ attach: null }));
    expect(container.querySelector('[aria-label="Attach files"]')).toBeNull();
    expect(visibleSequence()[0]).toBe("Claude Opus 5.5");
  });
});
