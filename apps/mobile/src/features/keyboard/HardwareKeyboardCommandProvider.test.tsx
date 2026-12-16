import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import {
  useHardwareKeyboardCommand,
  useRegisteredHardwareKeyboardCommands,
} from "./hardwareKeyboardCommands";

const focusSearch = () => {};

function SearchScreen() {
  useHardwareKeyboardCommand("focusSearch", focusSearch);
  return null;
}

function CommandList() {
  const commands = useRegisteredHardwareKeyboardCommands();
  return <div>{Array.from(commands).join(",")}</div>;
}

it("updates enabled commands when a screen registers after the first render", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  using _globals = { [Symbol.dispose]: () => vi.unstubAllGlobals() };
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <>
          <CommandList />
        </>,
      ),
    );
    expect(container.textContent).not.toContain("focusSearch");
    await act(async () =>
      root.render(
        <>
          <CommandList />
          <SearchScreen />
        </>,
      ),
    );
    expect(container.textContent).toContain("focusSearch");
  } finally {
    await act(async () => root.unmount());
  }
});
