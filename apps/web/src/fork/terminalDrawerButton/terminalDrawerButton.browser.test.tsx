import "~/index.css";

import * as Schema from "effect/Schema";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { PanelLayoutControls } from "../../components/chat/PanelLayoutControls";
import { removeLocalStorageItem, writeLocalStorageValue } from "../../hooks/useLocalStorage";
import { TERMINAL_DRAWER_BUTTON_COPY } from "../forkCopy";
import {
  TERMINAL_DRAWER_BUTTON_SHOWN_DEFAULT,
  TERMINAL_DRAWER_BUTTON_SHOWN_STORAGE_KEY,
  TerminalDrawerButtonSetting,
} from "./terminalDrawerButton";

const host = vi.hoisted(() => ({ role: "off" as "off" | "unknown" | { readonly menu: object } }));

vi.mock("../whiteboard/role", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../whiteboard/role")>()),
  useBoardHostRole: () => host.role,
  useIsBoardHost: () => typeof host.role === "object",
}));

const TERMINAL = "Toggle terminal drawer";
const OTHER_BUTTONS = ["Toggle thread details panel", "Toggle right panel"];

function setup(role: typeof host.role, saved?: boolean) {
  host.role = role;
  removeLocalStorageItem(TERMINAL_DRAWER_BUTTON_SHOWN_STORAGE_KEY);
  if (saved !== undefined) {
    writeLocalStorageValue(
      TERMINAL_DRAWER_BUTTON_SHOWN_STORAGE_KEY,
      saved,
      TERMINAL_DRAWER_BUTTON_SHOWN_DEFAULT,
      Schema.Boolean,
    );
  }
  return {
    [Symbol.dispose]: () => removeLocalStorageItem(TERMINAL_DRAWER_BUTTON_SHOWN_STORAGE_KEY),
  };
}

const renderControlsAndSetting = (showTerminalControl = true) =>
  render(
    <>
      <PanelLayoutControls
        showTerminalControl={showTerminalControl}
        terminalAvailable
        terminalOpen={false}
        terminalShortcutLabel={null}
        threadPanelOpen={false}
        threadPanelPresentation="inline"
        threadPanelShortcutLabel={null}
        rightPanelAvailable
        rightPanelOpen={false}
        rightPanelShortcutLabel={null}
        onToggleTerminal={() => undefined}
        onToggleThreadPanel={() => undefined}
        onToggleRightPanel={() => undefined}
      />
      <TerminalDrawerButtonSetting />
    </>,
  );

describe("top bar terminal drawer button", () => {
  it("is hidden on a board host until this browser turns it on", async () => {
    using _storage = setup({ menu: {} });
    await using screen = await renderControlsAndSetting();

    for (const name of OTHER_BUTTONS) {
      await expect.element(screen.getByRole("button", { name })).toBeVisible();
    }
    await expect.element(screen.getByRole("button", { name: TERMINAL })).not.toBeInTheDocument();

    await userEvent.click(
      screen.getByRole("switch", { name: TERMINAL_DRAWER_BUTTON_COPY.switchLabel }),
    );

    await expect.element(screen.getByRole("button", { name: TERMINAL })).toBeVisible();
    expect(localStorage.getItem(TERMINAL_DRAWER_BUTTON_SHOWN_STORAGE_KEY)).toBe("true");

    await userEvent.click(screen.getByRole("button", { name: TERMINAL_DRAWER_BUTTON_COPY.reset }));

    await expect.element(screen.getByRole("button", { name: TERMINAL })).not.toBeInTheDocument();
  });

  it.each([
    { saved: false, shown: false },
    { saved: true, shown: true },
  ])(
    "follows this browser's saved choice ($saved) while the board-host role is unknown",
    async ({ saved, shown }) => {
      using _storage = setup("unknown", saved);
      await using screen = await renderControlsAndSetting();

      for (const name of OTHER_BUTTONS) {
        await expect.element(screen.getByRole("button", { name })).toBeVisible();
      }
      const button = expect.element(screen.getByRole("button", { name: TERMINAL }));
      await (shown ? button.toBeVisible() : button.not.toBeInTheDocument());
    },
  );

  it("shows off a board host, which has no setting for it", async () => {
    using _storage = setup("off");
    await using screen = await renderControlsAndSetting();

    await expect.element(screen.getByRole("button", { name: TERMINAL })).toBeVisible();
    await expect
      .element(screen.getByRole("switch", { name: TERMINAL_DRAWER_BUTTON_COPY.switchLabel }))
      .not.toBeInTheDocument();
  });

  it.each([
    { role: "off" as const, saved: undefined },
    { role: { menu: {} }, saved: true },
  ])(
    "stays hidden when the caller turns off the terminal control (role $role)",
    async ({ role, saved }) => {
      using _storage = setup(role, saved);
      await using screen = await renderControlsAndSetting(false);

      for (const name of OTHER_BUTTONS) {
        await expect.element(screen.getByRole("button", { name })).toBeVisible();
      }
      await expect.element(screen.getByRole("button", { name: TERMINAL })).not.toBeInTheDocument();
    },
  );
});
