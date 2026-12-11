import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useState, type ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { readComposerDraftPrompt, useComposerDraftStore } from "../../composerDraftStore";
import { environmentThreadShells } from "../../state/threads";
import { ComposerBannerStack } from "../chat/ComposerBannerStack";
import { ComposerControlsBar } from "../chat/ComposerControlsBar";
import { ComposerFooterModeControls } from "../chat/ComposerFooterControls";
import { resolveRuntimeModeOption, runtimeModeOptions } from "../chat/runtimeModeConfig";
import { jarvisTellPrompt } from "./jarvisTell";
import { useJarvisTellBannerItem } from "./jarvisTellBanner";

const runtimeOptions = runtimeModeOptions.map((mode) => resolveRuntimeModeOption(mode));
const threadRef = {
  environmentId: EnvironmentId.make("jarvis-composer"),
  threadId: ThreadId.make("today"),
};
const otherThreadRef = { ...threadRef, environmentId: EnvironmentId.make("other-environment") };

it.each(["sm", "xs"] as const)("shows a static Jarvis mode label at size %s", async (size) => {
  const changeMode = vi.fn();
  await using screen = await render(
    <ComposerFooterModeControls
      isJarvis
      runtimeMode="full-access"
      runtimeModeOptions={runtimeOptions}
      onRuntimeModeChange={changeMode}
      accessDisplay="hidden"
      size={size}
    />,
    { router: false },
  );
  const label = screen.getByText("Read and propose", { exact: true });
  await expect.element(label).toBeVisible();
  await expect.element(screen.getByRole("button")).not.toBeInTheDocument();
  expect(screen.container.querySelector("svg.lucide-lock")).not.toBeNull();
  expect(screen.container.querySelector("[aria-haspopup], [data-composer-shortcut]")).toBeNull();
  await userEvent.tab();
  const trigger = label.element().parentElement!;
  await expect.element(trigger).toHaveFocus();
  await expect
    .element(page.getByRole("tooltip"))
    .toHaveTextContent("Jarvis can read and propose here. You confirm every action.");
  await expect
    .element(trigger)
    .toHaveAccessibleDescription("Jarvis can read and propose here. You confirm every action.");
  await userEvent.keyboard("{Enter} ");
  await expect.element(page.getByRole("menu")).not.toBeInTheDocument();
  expect(changeMode).not.toHaveBeenCalled();
});

it("opens the existing permission menu and selects a mode on an ordinary thread", async () => {
  const changeMode = vi.fn();
  await using screen = await render(
    <ComposerFooterModeControls
      isJarvis={false}
      runtimeMode="approval-required"
      runtimeModeOptions={runtimeOptions}
      onRuntimeModeChange={changeMode}
    />,
    { router: false },
  );
  const trigger = screen.getByRole("button", { name: "Permissions: Supervised" });
  await expect.element(trigger).toHaveAttribute("aria-haspopup", "menu");
  await userEvent.click(trigger);
  await userEvent.click(page.getByRole("menuitemradio", { name: "Full access" }));
  expect(changeMode).toHaveBeenCalledExactlyOnceWith("full-access");
});

const driver = ProviderDriverKind.make("claudeAgent");
const instanceId = ProviderInstanceId.make("claudeAgent");
const model = "sonnet";
type ControlsProps = Omit<
  ComponentProps<typeof ComposerControlsBar>,
  "modelPickerOpen" | "onModelPickerOpenChange"
>;
const controlsProps: ControlsProps = {
  environmentId: threadRef.environmentId,
  onAddProvider: undefined,
  workspaceCwd: null,
  routeKind: "server",
  routeThreadRef: threadRef,
  draftId: null,
  selectedProvider: driver,
  selectedInstanceId: instanceId,
  selectedModel: model,
  selectedProviderModels: [],
  composerModelOptions: null,
  reportedModelSelection: null,
  promptUltrathink: "none",
  onPromptEdit: () => {},
  effortDisplay: "label",
  permissionsShownInStrip: false,
  compatibleRuntimeMode: "approval-required",
  defaultRuntimeMode: "full-access",
  compatibleRuntimeModeOptions: runtimeOptions,
  handleRuntimeModeChange: () => {},
  composerControlsCollapsed: false,
  composerControlsHidden: false,
  restingHiddenBlockCount: 0,
  iconOnlyBlockCount: 0,
  showProviderUnavailable: false,
  providerSetupInstanceId: undefined,
  onOpenProviderSetup: () => {},
  providerCatalogPending: false,
  isSendBusy: false,
  multipleModelsEnabled: false,
  multipleModelSelections: null,
  onMultipleModelSelectionsChange: () => {},
  selectedModelSelection: { instanceId, model },
  onProviderModelSelect: () => {},
  activeThreadModelSelection: null,
  selectedModelForPickerWithCustomFallback: model,
  lockedProvider: driver,
  lockedContinuationGroupKey: null,
  providerInstanceEntries: [],
  keybindings: [],
  modelOptionsByInstance: new Map(),
  terminalOpen: false,
  modelPickerIconClassName: undefined,
  getModelDisabledReason: () => null,
};

function Controls(overrides: Partial<ControlsProps>) {
  const [open, setOpen] = useState(false);
  return (
    <ComposerControlsBar
      {...controlsProps}
      {...overrides}
      modelPickerOpen={open}
      onModelPickerOpenChange={setOpen}
    />
  );
}

function stubShell(tags?: ReadonlyArray<string>) {
  const shell = Atom.make<EnvironmentThreadShell | null>(
    tags === undefined ? null : ({ source: { tags } } as EnvironmentThreadShell),
  );
  const missing = Atom.make<EnvironmentThreadShell | null>(null);
  return vi
    .spyOn(environmentThreadShells, "threadShellAtom")
    .mockImplementation((ref) =>
      ref.threadId === threadRef.threadId && ref.environmentId === threadRef.environmentId
        ? shell
        : missing,
    );
}

it("shows Jarvis at the default mode and removes Permissions from the model picker", async () => {
  using _shell = stubShell(["daily", "jarvis"]);
  await using screen = await render(<Controls defaultRuntimeMode="approval-required" />);
  await expect.element(screen.getByText("Read and propose")).toBeVisible();
  const modelPicker = screen.getByRole("button", { name: model, exact: true });
  await expect.element(modelPicker).toHaveAttribute("data-composer-shortcut", "composer.effort");
  await userEvent.click(modelPicker);
  await expect.element(page.getByRole("dialog")).toBeVisible();
  await expect.element(page.getByRole("button", { name: /^Permissions:/ })).not.toBeInTheDocument();
});

it("keeps the Jarvis label visible when compact controls would move Permissions to overflow", async () => {
  using _shell = stubShell(["jarvis"]);
  await using screen = await render(
    <Controls composerControlsCollapsed restingHiddenBlockCount={1} iconOnlyBlockCount={1} />,
  );
  await expect.element(screen.getByText("Read and propose")).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "More composer controls" }))
    .not.toBeInTheDocument();
});

it("keeps the Jarvis label visible when the provider is unavailable", async () => {
  using _shell = stubShell(["jarvis"]);
  await using screen = await render(<Controls showProviderUnavailable />);
  await expect.element(screen.getByRole("button", { name: "No provider available" })).toBeVisible();
  await expect.element(screen.getByText("Read and propose")).toBeVisible();
});

it.each([
  ["missing shell", undefined],
  ["empty tags", []],
  ["a similar tag", ["jarvis-day:2026-11-30"]],
] as const)("keeps the usual footer for %s", async (_name, tags) => {
  using _shell = stubShell(tags);
  await using screen = await render(<Controls />);
  await expect
    .element(screen.getByRole("button", { name: "Permissions: Supervised" }))
    .toBeVisible();
  await expect.element(screen.getByText("Read and propose")).not.toBeInTheDocument();
});

function Banner({ thread }: { thread: ScopedThreadRef }) {
  const item = useJarvisTellBannerItem(thread);
  return item ? <ComposerBannerStack items={[item]} /> : null;
}

function draft(thread: ScopedThreadRef, prompt: string) {
  const { setPrompt } = useComposerDraftStore.getState();
  setPrompt(thread, prompt);
  return { [Symbol.dispose]: () => setPrompt(thread, "") };
}

const card = { title: 'Reply "please"', source: "owner/repo!42" };
const bannerTitle = 'About Reply "please"';
const tellPrompt = jarvisTellPrompt(card);

it("shows the Tell Jarvis banner with the title and source from its first line", async () => {
  using _draft = draft(threadRef, tellPrompt + "hello");
  await using screen = await render(<Banner thread={threadRef} />, { router: false });
  await expect.element(screen.getByText(bannerTitle, { exact: true })).toBeVisible();
  await expect.element(screen.getByText("owner/repo!42", { exact: true })).toBeInTheDocument();
  expect(readComposerDraftPrompt(threadRef)).toBe('About "Reply "please"" (owner/repo!42):\nhello');
});

it("recognizes a Tell Jarvis about-line with an empty title and source", async () => {
  using _draft = draft(threadRef, 'About "" ():\nhello');
  await using screen = await render(<Banner thread={threadRef} />, { router: false });
  await expect.element(screen.getByText("About", { exact: true })).toBeVisible();
});

it.each([
  ["an empty draft", ""],
  ["an ordinary message", "hello"],
  ["a missing newline", 'About "Reply" (GitLab):'],
  ["a malformed about-line", 'About "Reply" (GitLab)\nhello'],
  ["an indented about-line", ` ${tellPrompt}hello`],
  ["an about-line after other text", `hello\n${tellPrompt}`],
])("omits the banner for %s", async (_name, prompt) => {
  using _draft = draft(threadRef, prompt);
  await using screen = await render(<Banner thread={threadRef} />, { router: false });
  expect(screen.container.querySelector("[data-slot=composer-banner]")).toBeNull();
});

it("updates the banner for the current draft and leaves the previous draft alone", async () => {
  const otherPrompt = 'About "Deploy" (CI):\nShip it';
  using _first = draft(threadRef, tellPrompt + "hello");
  using _second = draft(otherThreadRef, "ordinary draft");
  await using screen = await render(<Banner thread={threadRef} />, { router: false });
  await expect.element(screen.getByText(bannerTitle)).toBeVisible();
  await screen.rerender(<Banner thread={otherThreadRef} />);
  await expect.element(screen.getByText(bannerTitle)).not.toBeInTheDocument();
  await act(() => useComposerDraftStore.getState().setPrompt(otherThreadRef, otherPrompt));
  await expect.element(screen.getByText("About Deploy")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Remove card context" }));
  expect(readComposerDraftPrompt(otherThreadRef)).toBe("Ship it");
  expect(readComposerDraftPrompt(threadRef)).toBe('About "Reply "please"" (owner/repo!42):\nhello');
});

it.each([
  ["plain text", "hello"],
  ["an empty remainder", ""],
  ["whitespace and newlines", "\n  hello\nagain\n  "],
])("dismisses only the about-line and preserves %s", async (_name, rest) => {
  using _draft = draft(threadRef, tellPrompt + rest);
  await using screen = await render(<Banner thread={threadRef} />, { router: false });
  const dismiss = screen.getByRole("button", { name: "Remove card context" });
  await userEvent.click(dismiss);
  await expect.element(dismiss).not.toBeInTheDocument();
  expect(readComposerDraftPrompt(threadRef)).toBe(rest);
});

it("dismisses successive about-lines one at a time", async () => {
  const secondLine = 'About "Deploy" (CI):\nhello';
  using _draft = draft(threadRef, tellPrompt + secondLine);
  await using screen = await render(<Banner thread={threadRef} />, { router: false });
  const dismiss = screen.getByRole("button", { name: "Remove card context" });
  await userEvent.click(dismiss);
  await expect.element(screen.getByText("About Deploy")).toBeVisible();
  expect(readComposerDraftPrompt(threadRef)).toBe(secondLine);
  await userEvent.click(dismiss);
  await expect.element(dismiss).not.toBeInTheDocument();
  expect(readComposerDraftPrompt(threadRef)).toBe("hello");
});

it("preserves edits to the prompt made while the banner is visible", async () => {
  using _draft = draft(threadRef, tellPrompt + "hello");
  await using screen = await render(<Banner thread={threadRef} />, { router: false });
  await expect.element(screen.getByText(bannerTitle)).toBeVisible();
  const dismiss = screen
    .getByRole("button", { name: "Remove card context" })
    .element() as HTMLButtonElement;
  await act(() => {
    useComposerDraftStore.getState().setPrompt(threadRef, tellPrompt + "updated");
    dismiss.click();
  });
  expect(readComposerDraftPrompt(threadRef)).toBe("updated");
});

it.each([
  ["the context is gone", "plain text"],
  ["the card title changed", 'About "Deploy" (owner/repo!42):\nhello'],
  ["the card source changed", 'About "Reply "please"" (owner/repo!43):\nhello'],
])("ignores a dismissal when %s before it commits", async (_name, prompt) => {
  using _draft = draft(threadRef, tellPrompt + "hello");
  await using screen = await render(<Banner thread={threadRef} />, { router: false });
  const dismiss = screen
    .getByRole("button", { name: "Remove card context" })
    .element() as HTMLButtonElement;
  await act(() => {
    useComposerDraftStore.getState().setPrompt(threadRef, prompt);
    dismiss.click();
  });
  expect(readComposerDraftPrompt(threadRef)).toBe(prompt);
});
