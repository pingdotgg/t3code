import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

const state = vi.hoisted(() => ({
  allowed: true,
  getPolicy: vi.fn(),
  setLevel: vi.fn(),
  setConsent: vi.fn(),
  stopAll: vi.fn(),
}));

vi.mock(import("@effect/atom-react"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomValue: (() => state.allowed) as never,
}));

vi.mock(import("../../state/server"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      getDesktopPolicy: {
        ...actual.serverEnvironment.getDesktopPolicy,
        __mockName: "getDesktopPolicy",
      },
      setDesktopPolicyLevel: {
        ...actual.serverEnvironment.setDesktopPolicyLevel,
        __mockName: "setDesktopPolicyLevel",
      },
      setDesktopConsent: {
        ...actual.serverEnvironment.setDesktopConsent,
        __mockName: "setDesktopConsent",
      },
      stopDesktopAll: {
        ...actual.serverEnvironment.stopDesktopAll,
        __mockName: "stopDesktopAll",
      },
    },
  };
});

vi.mock(import("../../state/use-atom-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomCommand: ((command: { readonly __mockName?: string }) => {
    if (command.__mockName === "getDesktopPolicy") return state.getPolicy;
    if (command.__mockName === "setDesktopPolicyLevel") return state.setLevel;
    if (command.__mockName === "setDesktopConsent") return state.setConsent;
    if (command.__mockName === "stopDesktopAll") return state.stopAll;
    return vi.fn();
  }) as never,
}));

import { render } from "../../../test/render";
import { ComposerDesktopControlChip } from "./ComposerDesktopControlChip";

const ENV_ID = EnvironmentId.make("env-desktop-chip");
const THREAD_ID = ThreadId.make("thread-desktop-chip");

function setup() {
  state.allowed = true;
  let currentLevel = "read";
  let currentConsent = false;
  state.getPolicy.mockReset().mockImplementation(async () => ({
    _tag: "Success",
    value: {
      level: currentLevel,
      allowlist: ["notepad"],
      sensitiveApps: [],
      sensitiveOrigins: [],
      screenshotConsent: currentConsent,
      runtime: { state: "stopped" },
    },
  }));
  state.setLevel.mockReset().mockImplementation(async ({ input }: { input: { level: string } }) => {
    currentLevel = input.level;
    return { _tag: "Success" };
  });
  state.setConsent
    .mockReset()
    .mockImplementation(async ({ input }: { input: { granted: boolean } }) => {
      currentConsent = input.granted;
      return { _tag: "Success" };
    });
  state.stopAll.mockReset().mockResolvedValue({
    _tag: "Success",
    value: { stoppedThreads: 1 },
  });
}

it("switches levels, requires confirmation before enabling Full, and toggles screenshot consent", async () => {
  setup();

  await using screen = await render(
    <ComposerDesktopControlChip environmentId={ENV_ID} threadId={THREAD_ID} />,
  );

  const chip = screen.getByRole("button", { name: "Desktop control: Read" });
  await expect.element(chip).toBeVisible();

  await userEvent.click(chip);
  await userEvent.click(page.getByRole("menuitemradio", { name: "Write" }));

  expect(state.setLevel).toHaveBeenCalledTimes(1);
  expect(state.setLevel).toHaveBeenCalledWith({
    environmentId: ENV_ID,
    input: { threadId: THREAD_ID, level: "write" },
  });

  // Choosing Full must open a confirmation dialog instead of applying immediately.
  await userEvent.click(screen.getByRole("button", { name: "Desktop control: Write" }));
  await userEvent.click(page.getByRole("menuitemradio", { name: "Full" }));

  expect(state.setLevel).toHaveBeenCalledTimes(1);
  await expect.element(page.getByText("Enable Full desktop control?")).toBeVisible();

  await userEvent.click(page.getByRole("button", { name: "Cancel" }));
  expect(state.setLevel).toHaveBeenCalledTimes(1);

  // Confirming Full applies the level.
  await userEvent.click(screen.getByRole("button", { name: "Desktop control: Write" }));
  await userEvent.click(page.getByRole("menuitemradio", { name: "Full" }));
  await userEvent.click(page.getByRole("button", { name: "Enable Full" }));

  expect(state.setLevel).toHaveBeenCalledTimes(2);
  expect(state.setLevel).toHaveBeenLastCalledWith({
    environmentId: ENV_ID,
    input: { threadId: THREAD_ID, level: "full" },
  });

  // Toggling screenshot consent calls setDesktopConsent.
  await userEvent.click(screen.getByRole("button", { name: "Desktop control: Full" }));
  await userEvent.click(page.getByRole("switch", { name: "Allow screenshots" }));

  expect(state.setConsent).toHaveBeenCalledTimes(1);
  expect(state.setConsent).toHaveBeenCalledWith({
    environmentId: ENV_ID,
    input: { threadId: THREAD_ID, scope: "screenshots", granted: true },
  });

  // Clicking Stop desktop control calls stopDesktopAll.
  await userEvent.click(page.getByRole("menuitem", { name: "Stop desktop control" }));
  expect(state.stopAll).toHaveBeenCalledTimes(1);
  expect(state.stopAll).toHaveBeenCalledWith({
    environmentId: ENV_ID,
    input: {},
  });
});
