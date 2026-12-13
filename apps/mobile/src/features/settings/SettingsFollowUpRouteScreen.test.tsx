import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { AsyncResult } from "effect/reactivity";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  savePreferences: vi.fn(),
  savedQuickPrompt: "",
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: () =>
    AsyncResult.success({
      followUpBehavior: "steer",
      quickPrompt: mocks.savedQuickPrompt,
    }),
}));
vi.mock("../../state/preferences", () => ({
  mobilePreferencesAtom: {},
  resizeImageAttachmentsFromPreferences: () => true,
  saveMobilePreferences: {},
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => mocks.savePreferences,
}));
vi.mock("../../components/ui/ScreenScrollView", () => ({
  ScreenScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  AppTextInput: (props: {
    accessibilityLabel?: string;
    value?: string;
    onChangeText?: (text: string) => void;
    onBlur?: () => void;
    onSubmitEditing?: () => void;
  }) => (
    <input
      aria-label={props.accessibilityLabel}
      value={props.value ?? ""}
      onChange={(event) => props.onChangeText?.(event.target.value)}
      onBlur={props.onBlur}
      onKeyDown={(event) => {
        if (event.key === "Enter") props.onSubmitEditing?.();
      }}
    />
  ),
}));
vi.mock("../../components/ui/ListChoiceRow", () => ({
  ListChoiceRow: () => null,
}));
vi.mock("./components/SettingsSection", () => ({
  SettingsSection: ({ children }: { children?: ReactNode }) => <section>{children}</section>,
}));
vi.mock("./components/SettingsSwitchRow", () => ({
  SettingsSwitchRow: () => null,
}));
vi.mock("./components/SettingsScreen", () => ({
  SettingsScreen: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

import { SettingsFollowUpRouteScreen } from "./SettingsFollowUpRouteScreen";

function renderScreen() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(<SettingsFollowUpRouteScreen />));
  const input = container.querySelector<HTMLInputElement>('input[aria-label="Quick prompt"]')!;
  const change = (value: string) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    act(() => {
      setter.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  return {
    input,
    change,
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

describe("SettingsFollowUpRouteScreen quick prompt", () => {
  beforeEach(() => {
    mocks.savePreferences.mockReset();
    mocks.savedQuickPrompt = "";
  });

  it("saves an edited quick prompt when leaving the screen without blurring first", () => {
    const screen = renderScreen();
    screen.change("  $bro where we at  ");
    expect(mocks.savePreferences).not.toHaveBeenCalled();

    screen.unmount();
    expect(mocks.savePreferences).toHaveBeenCalledTimes(1);
    expect(mocks.savePreferences).toHaveBeenCalledWith({ quickPrompt: "$bro where we at" });
  });

  it("saves once when blurred before leaving", () => {
    const screen = renderScreen();
    screen.change("status check");
    act(() => {
      screen.input.focus();
      screen.input.blur();
    });
    expect(mocks.savePreferences).toHaveBeenCalledTimes(1);
    expect(mocks.savePreferences).toHaveBeenCalledWith({ quickPrompt: "status check" });

    screen.unmount();
    expect(mocks.savePreferences).toHaveBeenCalledTimes(1);
  });
});
